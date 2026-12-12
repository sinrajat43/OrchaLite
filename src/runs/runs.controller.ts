import { Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { Admission } from '../engine/admission';
import { ENGINE_OPTIONS, EngineOptions } from '../engine/engine-options';
import { StepRun } from '../engine/step-run';
import { explainWaiting, EXPLAINED_RUN_STATUSES, Waiting } from '../engine/waiting';
import { ListRunsQueryDto } from './dto/list-runs-query.dto';
import { RunResult, toRunResult } from './run-result';
import { RUN_STORE, RunStore } from './run-store';
import { RunEvent, RunSummary, StepSummary } from './run.types';

/** A run as the API shows it: each step that is not running says what it is waiting for */
export type ExplainedRun = Omit<RunSummary, 'steps'> & { steps: (StepSummary & { waiting?: Waiting })[] };

@Controller('runs')
export class RunsController {
  constructor(
    @Inject(RUN_STORE) private readonly store: RunStore,
    @Inject(ENGINE_OPTIONS) private readonly options: EngineOptions
  ) {}

  @Get()
  listRuns(@Query() query: ListRunsQueryDto): Promise<RunSummary[]> {
    return this.store.listRuns({ ...query, limit: query.limit ?? 20 });
  }

  /**
   * One run. While it is unfinished, each step that is not running carries
   * `waiting`: what it is waiting for, worked out now from the step rows and
   * the limits, by the check the scheduler itself admits work with.
   */
  @Get(':id')
  async getRun(@Param('id') id: string): Promise<ExplainedRun> {
    const run = await this.find(id);
    if (!run.execution || !EXPLAINED_RUN_STATUSES.includes(run.status)) return run;
    // A queued run has no rows yet, and the reason is the same for every step
    const started = run.status !== 'QUEUED';
    const admission = new Admission(started ? await this.store.countInFlight() : [], this.options);
    const waiting = explainWaiting(run, started ? await this.store.listStepRuns(id) : [], admission);
    return { ...run, steps: run.steps.map(step => (waiting[step.id] ? { ...step, waiting: waiting[step.id] } : step)) };
  }

  private async find(id: string): Promise<RunSummary> {
    const run = await this.store.getRun(id);
    if (!run) throw new NotFoundException(`Run ${id} not found`);
    return run;
  }

  /**
   * The run's status with each step's output
   */
  @Get(':id/result')
  async getResult(@Param('id') id: string): Promise<RunResult> {
    return toRunResult(await this.find(id), await this.store.getEvents(id), await this.store.getStepOutputs(id));
  }

  @Get(':id/events')
  async getEvents(@Param('id') id: string): Promise<RunEvent[]> {
    const events = await this.store.getEvents(id);
    if (!events.length && !(await this.store.getRun(id))) {
      throw new NotFoundException(`Run ${id} not found`);
    }
    return events;
  }
}

/**
 * Steps the engine gave up on, for an operator to look at
 */
@Controller('dead-letters')
export class DeadLettersController {
  constructor(@Inject(RUN_STORE) private readonly store: RunStore) {}

  @Get()
  list(@Query() { limit }: ListRunsQueryDto): Promise<StepRun[]> {
    return this.store.listDeadLetters(limit ?? 20);
  }
}
