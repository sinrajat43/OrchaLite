import { BadRequestException, ConflictException, Inject, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { Response } from 'express';
import { Types } from 'mongoose';
import { EngineSignals } from '../engine/engine-signals';
import { TaskRegistry } from '../orchestrator/task-registry.service';
import { compileRun, exclusiveSlot, RunInputError, validateWorkflow, WorkflowDefinition, WorkflowDefinitionError } from '../orchestrator/workflow-definition';
import { IllegalTransitionError } from '../runs/run-projection';
import { appendRunEvent } from '../runs/run-recorder';
import { isTerminal, RunResult, toRunResult } from '../runs/run-result';
import { RUN_STORE, RunStore } from '../runs/run-store';
import { RunEventType, RunStatus, RunSummary, WorkflowRef } from '../runs/run.types';

/**
 * Maps engine errors to HTTP errors
 */
export function toHttpError(error: unknown): unknown {
  if (error instanceof WorkflowDefinitionError) {
    return new BadRequestException({ message: 'Invalid workflow definition', errors: error.issues });
  }
  if (error instanceof RunInputError) {
    return new BadRequestException({ message: 'Invalid run input', errors: error.issues });
  }
  return error;
}

/** What accepting a run returns, before any step has run */
export interface AcceptedRun {
  runId: string;
  /** RUNNING, or QUEUED for an exclusive workflow, unless a repeated request found a run that has moved on */
  status: RunStatus;
  workflow?: WorkflowRef;
}

// A definition can arrive as DTO class instances, which should not reach the database
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const WAIT_POLL_MS = 25;
const MAX_WAIT_MS = 60_000;

@Injectable()
export class WorkflowService {
  constructor(
    private readonly tasks: TaskRegistry,
    private readonly signals: EngineSignals,
    @Inject(RUN_STORE) private readonly runs: RunStore
  ) {}

  /**
   * @returns Warnings: things that look wrong but do not stop the definition from being saved
   * @throws BadRequestException listing every problem with the definition
   */
  validate(definition: WorkflowDefinition): string[] {
    try {
      return validateWorkflow(definition, this.tasks).warnings;
    } catch (error) {
      throw toHttpError(error);
    }
  }

  /**
   * Accepts a run: checks it and records that it started. That record is the
   * only thing the scheduler needs, so the run survives this process.
   * @param workflow - The stored version the definition came from, if any
   * @param idempotencyKey - A repeat of the same request with this key returns the first run instead of starting another
   * @throws BadRequestException if the definition or input is invalid; nothing is recorded
   * @throws ConflictException if the key was already used for a different request
   */
  async start(definition: WorkflowDefinition, runInput?: Record<string, unknown>, workflow?: WorkflowRef, idempotencyKey?: string): Promise<AcceptedRun> {
    let input: Record<string, unknown>;
    let slot: string | undefined;
    try {
      const checked = compileRun(definition, this.tasks, runInput);
      input = checked.input;
      slot = await exclusiveSlot(checked.compiled, input);
    } catch (error) {
      throw toHttpError(error);
    }
    // Only recorded here. Taking the slot is the scheduler's job, so it stays the one author of a run's lifecycle
    const exclusive = slot === undefined ? undefined : { slot, onOverlap: definition.exclusive.onOverlap };

    let runId = new Types.ObjectId().toHexString();
    if (idempotencyKey) {
      const fingerprint = createHash('sha256').update(JSON.stringify({ definition, input, workflow })).digest('hex');
      const holder = await this.runs.claimRunRequest({ key: idempotencyKey, fingerprint, runId });
      if (holder.fingerprint !== fingerprint) {
        throw new ConflictException(`Idempotency key "${idempotencyKey}" was already used for a different request`);
      }
      // A repeat falls through in case the first request died between claiming the key and recording the run
      runId = holder.runId;
      const existing = await this.runs.getRun(runId);
      if (existing) return { runId, status: existing.status, ...(workflow ? { workflow } : {}) };
    }

    try {
      await appendRunEvent(this.runs, runId, 'RunStarted', { definition: plain(definition), input, workflow, execution: 'queue', exclusive });
    } catch (error) {
      // A concurrent repeat of this request got there first, which is the same run
      if (!idempotencyKey || !(error instanceof IllegalTransitionError)) throw error;
    }
    this.signals.runChanged(runId);
    return { runId, status: exclusive ? 'QUEUED' : 'RUNNING', ...(workflow ? { workflow } : {}) };
  }

  /**
   * What a run request responds with. By default that is the accepted run (202);
   * with wait=true the request stays open until the run ends, then returns its
   * result (200) or the failed step (500). It only reads the run's state, and a
   * run that outlasts the wait is reported as still accepted.
   */
  async respond(accepted: AcceptedRun, wait: string | undefined, response: Response): Promise<AcceptedRun | RunResult> {
    if (wait !== 'true') return accepted;
    const result = await this.waitForResult(accepted.runId);
    // Still going, or paused for a person: the caller follows it by its id from here
    if (!result) return { ...accepted, status: (await this.runs.getRun(accepted.runId))?.status ?? accepted.status };
    // Not a failure: the run gave way to another that was already going
    if (result.status === 'SKIPPED') {
      response.status(200);
      return result;
    }
    if (result.status !== 'SUCCEEDED') {
      throw new InternalServerErrorException({
        message: result.error,
        status: result.status,
        stepId: result.failedStepId,
        task: (await this.runs.getRun(accepted.runId))?.steps.find(step => step.id === result.failedStepId)?.task,
        runId: result.runId,
      });
    }
    response.status(200);
    return result;
  }

  /**
   * Asks a run to stop. It ends as CANCELLED once running steps have aborted.
   * @throws NotFoundException if there is no such run
   * @throws ConflictException if it has already ended
   */
  async cancel(runId: string): Promise<AcceptedRun> {
    await this.requireRun(runId);
    const summary = await this.transition(runId, 'RunCancelling', 'cancel');
    this.signals.runChanged(runId);
    return { runId, status: summary.status };
  }

  /**
   * Runs a failed or cancelled run again from where it stopped: what succeeded
   * stands, keeping its outputs, and everything else gets a new go.
   * @throws NotFoundException if there is no such run
   * @throws ConflictException unless it ended as FAILED or CANCELLED, or if a step failed as final, or another run holds its slot
   */
  async retry(runId: string): Promise<AcceptedRun> {
    const run = await this.requireRun(runId);
    if (run.status !== 'FAILED' && run.status !== 'CANCELLED') {
      throw new ConflictException(`A ${run.status} run cannot be retried`);
    }
    const final = run.steps.find(step => step.final);
    if (final) throw new ConflictException(`Step "${final.id}" failed as final, so this run cannot be retried; start a new run instead`);
    if (run.exclusive) {
      const holder = await this.runs.getSlotHolder(run.exclusive.slot);
      const other = holder && holder !== runId ? await this.runs.getRun(holder) : null;
      if (other && !isTerminal(other.status)) {
        throw new ConflictException(`Run ${holder} is ${other.status.toLowerCase()} and holds this workflow's slot ("${run.exclusive.slot}"); retry once it has ended`);
      }
    }
    // Rows first: if this dies before the event, the run is still ended, and retrying again works
    await this.runs.deleteUnfinishedWork(runId);
    const summary = await this.transition(runId, 'RunRetried', 'retry');
    this.signals.runChanged(runId);
    return { runId, status: summary.status };
  }

  private async requireRun(runId: string): Promise<RunSummary> {
    const run = await this.runs.getRun(runId);
    if (!run) throw new NotFoundException(`Run ${runId} not found`);
    return run;
  }

  private async transition(runId: string, type: RunEventType, action: string): Promise<RunSummary> {
    try {
      return await appendRunEvent(this.runs, runId, type, {});
    } catch (error) {
      if (!(error instanceof IllegalTransitionError)) throw error;
      const { status } = await this.requireRun(runId);
      throw new ConflictException(`A ${status} run cannot ${action === 'cancel' ? 'be cancelled' : 'be retried'}`);
    }
  }

  private async waitForResult(runId: string): Promise<RunResult | null> {
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      const run = await this.runs.getRun(runId);
      if (run && isTerminal(run.status)) {
        return toRunResult(run, await this.runs.getEvents(runId), await this.runs.getStepOutputs(runId));
      }
      // Nothing will change until a person acts, so there is nothing to wait for
      if (run?.status === 'PAUSED') return null;
      await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
    }
    return null;
  }
}
