import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CompiledRuns } from '../engine/compiled-runs';
import { EngineSignals } from '../engine/engine-signals';
import { resolveStepParams } from '../engine/step-params';
import { idempotencyKeyOf, PauseReason, StepRun, stepRunId } from '../engine/step-run';
import { MAX_ROW_OUTPUT_BYTES } from '../engine/worker';
import { formatSchemaErrors, validatorFor } from '../orchestrator/schema-validator';
import { TaskRegistry } from '../orchestrator/task-registry.service';
import { appendRunEvent, capOutput } from '../runs/run-recorder';
import { RUN_STORE, RunStore } from '../runs/run-store';
import { RunSummary } from '../runs/run.types';
import { Task } from '../tasks/task.interface';

/** A step waiting for a person, with what they need to decide */
export interface PausedStep {
  runId: string;
  workflow?: string;
  stepId: string;
  /** Set on one item of a forEach step */
  index?: number;
  task: string;
  reason: PauseReason;
  error: string;
  pausedAt: Date;
  /** What a rerun would send as it stands; absent if it cannot be worked out */
  params?: Record<string, unknown>;
  paramsError?: string;
  /** The key a rerun with the same params would carry */
  idempotencyKey: string;
}

export type StepAction = 'rerun' | 'mark_succeeded' | 'mark_failed';

export interface StepActionResult {
  runId: string;
  stepId: string;
  index?: number;
  action: StepAction;
  /** rerun: whether the params differ from the paused attempt's */
  edited?: boolean;
  /** rerun: the key the next attempt carries */
  idempotencyKey?: string;
  warning?: string;
}

const EDITED_WARNING =
  'The params changed, so this attempt carries a new idempotency key. If the paused request did reach its target, this one can repeat its effect.';

/** JSON with keys in order, so two values can be compared whatever order their keys were written in */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner
  );

/**
 * What a person can do with a paused step: run it again, with the same params
 * or changed ones, or say how it ended. Each action is one conditional update
 * of the step row from PAUSED, so two operators cannot both act on it; the
 * scheduler then carries the run on from what the row says.
 */
@Injectable()
export class StepActionsService {
  private readonly compiled: CompiledRuns;

  constructor(
    private readonly tasks: TaskRegistry,
    private readonly signals: EngineSignals,
    @Inject(RUN_STORE) private readonly runs: RunStore
  ) {
    this.compiled = new CompiledRuns(tasks);
  }

  /** Paused steps of one run, or across runs, longest paused first */
  async listPaused(limit: number, runId?: string): Promise<PausedStep[]> {
    if (runId) await this.requireRun(runId);
    const rows = await this.runs.listPausedSteps(limit, runId);
    const byRun = new Map<string, RunSummary | null>();
    const paused: PausedStep[] = [];
    for (const row of rows) {
      if (!byRun.has(row.runId)) byRun.set(row.runId, await this.runs.getRun(row.runId));
      let params: Record<string, unknown> | undefined;
      let paramsError: string | undefined;
      try {
        params = await this.currentParams(byRun.get(row.runId), row);
      } catch (error) {
        paramsError = (error as Error).message;
      }
      paused.push({
        runId: row.runId,
        ...(row.workflow ? { workflow: row.workflow } : {}),
        stepId: row.stepId,
        ...(row.index === undefined || row.index === null ? {} : { index: row.index }),
        task: row.task,
        reason: row.pause?.reason,
        error: row.pause?.error,
        pausedAt: row.pause?.at,
        ...(params ? { params } : {}),
        ...(paramsError ? { paramsError } : {}),
        idempotencyKey: idempotencyKeyOf(row),
      });
    }
    return paused;
  }

  /**
   * Sends a paused step back to be run. With the same params it keeps its
   * idempotency key, so a target that honours the key will not repeat the
   * effect; changed params are a different request and get a new key.
   * @param params - Replaces the step's params for this row only; literal values, checked against the task's schema
   * @throws BadRequestException if the params do not fit the task
   * @throws ConflictException if the step is not paused
   */
  async rerun(runId: string, stepId: string, index?: number, params?: Record<string, unknown>): Promise<StepActionResult> {
    const { run, row, task } = await this.requirePaused(runId, stepId, index);

    let current: Record<string, unknown> | undefined;
    try {
      current = await this.currentParams(run, row);
    } catch {
      // Whatever it was, the new params replace it
    }

    let edited = false;
    if (params !== undefined) {
      const validate = validatorFor(task.paramsSchema);
      if (!validate(params)) {
        throw new BadRequestException({ message: 'Invalid params', errors: formatSchemaErrors(validate.errors, 'params') });
      }
      const problems = task.validate?.(params) ?? [];
      if (problems.length) throw new BadRequestException({ message: 'Invalid params', errors: problems });
      // Validation filled in defaults, so do the same to what it is compared with
      const before = current === undefined ? undefined : structuredClone(current);
      if (before !== undefined) validate(before);
      edited = canonical(before) !== canonical(params);
    } else if (current === undefined) {
      throw new ConflictException(`The params of step "${stepId}" can no longer be worked out from the run; supply params to rerun it`);
    }

    const changes: Partial<StepRun> = {
      status: 'PENDING',
      pause: null,
      // A new go: its tries start over, and the deliveries so far are accounted for
      failures: [],
      yields: row.fence,
      resumed: false,
      ...(edited ? { paramsOverride: params, keyVersion: (row.keyVersion ?? 0) + 1 } : {}),
    };
    const updated = await this.runs.updateStepRun(row.id, { status: ['PAUSED'], fence: row.fence }, changes);
    if (!updated) throw this.notPaused(stepId, index);

    await appendRunEvent(this.runs, runId, 'StepResolved', {
      stepId,
      index,
      action: 'rerun',
      edited,
      ...(edited ? { params: { old: capOutput(current), new: capOutput(params) } } : {}),
    });
    this.signals.runChanged(runId);
    return {
      runId,
      stepId,
      ...(index === undefined ? {} : { index }),
      action: 'rerun',
      edited,
      idempotencyKey: idempotencyKeyOf(updated),
      ...(edited ? { warning: EDITED_WARNING } : {}),
    };
  }

  /**
   * Ends a paused step as succeeded, for when its effect is known to have
   * happened. Later steps read the output given here.
   * @throws BadRequestException if the output does not fit the task's output schema
   * @throws ConflictException if the step is not paused
   */
  async markSucceeded(runId: string, stepId: string, index: number | undefined, output: unknown): Promise<StepActionResult> {
    const { row, task } = await this.requirePaused(runId, stepId, index);

    // null is an output; leaving it out is not
    if (output === undefined) throw new BadRequestException('output is required: it is what later steps read from this step');
    const validate = validatorFor(task.outputSchema);
    if (!validate(output)) {
      throw new BadRequestException({ message: `Invalid output for task "${row.task}"`, errors: formatSchemaErrors(validate.errors, 'output') });
    }
    if (Buffer.byteLength(JSON.stringify(output) ?? '') > MAX_ROW_OUTPUT_BYTES) {
      throw new BadRequestException(`The output is over the ${MAX_ROW_OUTPUT_BYTES} byte limit`);
    }

    const updated = await this.runs.updateStepRun(row.id, { status: ['PAUSED'], fence: row.fence }, { status: 'SUCCEEDED', output, pause: null, endedAt: new Date() });
    if (!updated) throw this.notPaused(stepId, index);

    await appendRunEvent(this.runs, runId, 'StepResolved', { stepId, index, action: 'mark_succeeded', output: capOutput(output) });
    this.signals.runChanged(runId);
    return { runId, stepId, ...(index === undefined ? {} : { index }), action: 'mark_succeeded' };
  }

  /**
   * Ends a paused step as failed. The run then fails as it would have, undoing
   * the steps before this one that say how; this step itself is not undone.
   * @throws ConflictException if the step is not paused
   */
  async markFailed(runId: string, stepId: string, index?: number, reason?: string): Promise<StepActionResult> {
    const { row } = await this.requirePaused(runId, stepId, index);

    const error = `Marked as failed by an operator: ${reason ?? row.pause?.error}`;
    const updated = await this.runs.updateStepRun(row.id, { status: ['PAUSED'], fence: row.fence }, { status: 'FAILED', error, pause: null, endedAt: new Date() });
    if (!updated) throw this.notPaused(stepId, index);

    await appendRunEvent(this.runs, runId, 'StepResolved', { stepId, index, action: 'mark_failed', reason });
    this.signals.runChanged(runId);
    return { runId, stepId, ...(index === undefined ? {} : { index }), action: 'mark_failed' };
  }

  private async currentParams(run: RunSummary | null, row: StepRun): Promise<Record<string, unknown>> {
    if (!run) throw new Error(`Run ${row.runId} no longer exists`);
    const compiled = this.compiled.steps(run).get(row.stepId);
    if (!compiled) throw new Error(`The run's definition has no step "${row.stepId}"`);
    return resolveStepParams(this.runs, run, compiled, row);
  }

  private async requireRun(runId: string): Promise<RunSummary> {
    const run = await this.runs.getRun(runId);
    if (!run) throw new NotFoundException(`Run ${runId} not found`);
    return run;
  }

  private async requirePaused(runId: string, stepId: string, index?: number): Promise<{ run: RunSummary; row: StepRun; task: Task }> {
    const run = await this.requireRun(runId);
    if (!run.steps.some(step => step.id === stepId)) throw new NotFoundException(`Run ${runId} has no step "${stepId}"`);
    const row = await this.runs.getStepRun(stepRunId(runId, stepId, index));
    if (!row || row.status !== 'PAUSED') throw this.notPaused(stepId, index);
    const task = this.tasks.get(row.task);
    if (!task) throw new ConflictException(`This server has no task "${row.task}"`);
    return { run, row, task };
  }

  private notPaused(stepId: string, index?: number): ConflictException {
    return new ConflictException(`Step "${stepId}"${index === undefined ? '' : ` item ${index}`} is not paused`);
  }
}
