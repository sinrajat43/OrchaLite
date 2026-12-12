import { Logger } from '@nestjs/common';
import { isTruthy, resolveTemplate, Template } from '../expressions/template';
import { TaskLookup } from '../orchestrator/task-registry.service';
import { CompiledStep } from '../orchestrator/workflow-definition';
import { capOutput, appendRunEvent, readRun } from '../runs/run-recorder';
import { DuplicateEventError, RunStore } from '../runs/run-store';
import { IllegalTransitionError } from '../runs/run-projection';
import { isTerminal } from '../runs/run-result';
import { RunEventType, RunSummary } from '../runs/run.types';
import { noTelemetry, Telemetry } from '../telemetry/telemetry';
import { CompiledRuns } from './compiled-runs';
import { EngineOptions } from './engine-options';
import { EngineSignals } from './engine-signals';
import { StepQueue } from './step-queue';
import { compensationId, isFailure, isFinished, newStepRun, StepRun } from './step-run';
import { MAX_ROW_OUTPUT_BYTES } from './worker';

/** forEach items are stored one row each, so keep fan-out bounded */
export const MAX_FOR_EACH_ITEMS = 1000;

export interface SchedulerDeps {
  store: RunStore;
  queue: StepQueue;
  tasks: TaskLookup;
  signals: EngineSignals;
  options: Pick<EngineOptions, 'schedulerIntervalMs' | 'runWindow' | 'taskLimits'> & Partial<Pick<EngineOptions, 'queueRestoreMs'>>;
  /** With several schedulers, only the leader acts; alone, it always does */
  isLeader?: () => boolean;
  telemetry?: Telemetry;
}

const SKIP_AFTER_FAILURE = 'an earlier step failed';
const SKIP_AFTER_CANCEL = 'the run was cancelled';

/**
 * Decides what happens next in each active run. It works level-triggered: every
 * pass compares what the step rows say with what the run's timeline says and
 * closes the gap, so it does not matter how many passes a crash or a missed
 * nudge costs, or how many schedulers are running. Every write it makes is
 * idempotent or conditional, and the next pass finishes whatever a crash left.
 *
 * It is also the one author of a run's lifecycle events, which it derives from
 * the rows the workers write.
 */
export class Scheduler {
  private readonly logger = new Logger(Scheduler.name);
  private readonly compiled: CompiledRuns;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  /** Runs being advanced in this process; a nudge during a pass asks for another pass */
  private readonly advancing = new Map<string, { promise: Promise<void>; again: boolean }>();
  private unsubscribe?: () => void;
  /** At most one admission at a time in this process, or two could spend the same free slot */
  private admitting?: { promise: Promise<void>; again: boolean };
  private lastRestore = Date.now();
  /** Which run admission starts with, moved on each time so no run is always first */
  private rotation = 0;

  constructor(private readonly deps: SchedulerDeps) {
    this.compiled = new CompiledRuns(deps.tasks);
  }

  start(): void {
    this.unsubscribe = this.deps.signals.onRunChanged(runId => void this.advance(runId));
    this.timer = setInterval(() => this.tick(), this.deps.options.schedulerIntervalMs);
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    clearInterval(this.timer);
    await this.ticking;
    await Promise.all([...this.advancing.values()].map(entry => entry.promise));
    await this.admitting?.promise;
  }

  private get leading(): boolean {
    return this.deps.isLeader?.() ?? true;
  }

  private tick(): void {
    if (this.ticking || !this.leading) return;
    this.ticking = this.visitActiveRuns().finally(() => (this.ticking = undefined));
  }

  private async visitActiveRuns(): Promise<void> {
    try {
      for (const run of await this.deps.store.findRunning()) {
        await this.advance(run.id);
      }
      // Slots may have freed up for runs that had no reason to be advanced
      await this.admit();
      await this.restoreJobs();
    } catch (error) {
      this.logger.error(`Scheduler: ${(error as Error).message}`);
    }
  }

  /**
   * Puts back jobs the queue has lost. Rows are the truth and jobs only point at
   * them, so a queue that loses its data, as Redis can, costs nothing but time.
   * Enqueueing a job that is still there does nothing, so this is safe to repeat,
   * and a worker still holding a step that is requeued is fenced out if replaced.
   */
  private async restoreJobs(): Promise<void> {
    const { store, queue, options } = this.deps;
    if (Date.now() - this.lastRestore < (options.queueRestoreMs ?? 30_000)) return;
    this.lastRestore = Date.now();
    for (const run of await store.findRunning()) {
      for (const row of await store.listStepRuns(run.id)) {
        if (row.fanOut || !['QUEUED', 'RUNNING', 'WAITING'].includes(row.status)) continue;
        await queue.enqueue({ id: row.id, runId: row.runId }, row.notBefore ? new Date(row.notBefore) : undefined);
      }
    }
  }

  /** Brings one run up to date; never throws. Concurrent calls collapse into one more pass. */
  advance(runId: string): Promise<void> {
    if (!this.leading) return Promise.resolve();
    const current = this.advancing.get(runId);
    if (current) {
      current.again = true;
      return current.promise;
    }
    const entry = { again: false, promise: Promise.resolve() };
    entry.promise = (async () => {
      try {
        do {
          entry.again = false;
          // Each pass may unblock more steps, such as a chain of skips
          while (await this.pass(runId));
        } while (entry.again);
      } catch (error) {
        // Lost a race with another writer, or a database error: the next tick tries again.
        // A race is rare and passes, so if this repeats for a run, that run is stuck
        if (error instanceof IllegalTransitionError) this.logger.warn(`Scheduler: run ${runId}: ${error.message}`);
        else if (!(error instanceof DuplicateEventError)) this.logger.error(`Scheduler: run ${runId}: ${(error as Error).message}`);
      } finally {
        this.advancing.delete(runId);
      }
    })();
    this.advancing.set(runId, entry);
    return entry.promise;
  }

  /** @returns true if it changed something that may allow more progress */
  private async pass(runId: string): Promise<boolean> {
    const { store } = this.deps;
    const run = await readRun(store, runId);
    if (!run || !['RUNNING', 'COMPENSATING', 'CANCELLING', 'PAUSED', 'QUEUED'].includes(run.status) || !run.execution) return false;
    if (run.status === 'QUEUED') return this.takeTurn(run);

    let steps: Map<string, CompiledStep>;
    try {
      steps = this.compiled.steps(run);
    } catch (error) {
      await this.endRun(runId, 'RunFailed', { error: (error as Error).message });
      return false;
    }

    const allRows = await store.listStepRuns(runId);
    const rows = allRows.filter(row => !row.compensation);
    const pausedRows = rows.filter(row => row.status === 'PAUSED').map(row => row.id).sort();
    if (run.status === 'PAUSED') {
      // Only an operator's action on a paused step gets a paused run going again
      if (pausedRows.join() === [...(run.pausedOn ?? [])].sort().join()) return false;
      await appendRunEvent(store, runId, 'RunResumed', {});
      return true;
    }
    if (run.status === 'COMPENSATING') {
      return this.compensate(run, steps, rows, allRows.filter(row => row.compensation));
    }

    const mine = new Map(rows.filter(row => row.index === undefined).map(row => [row.stepId, row]));
    const items = rows.filter(row => row.index !== undefined);
    if (run.status === 'CANCELLING') return this.cancel(run, steps, rows, mine, items);

    const changed =
      (await this.finishFanOuts(mine, items)) ||
      (await this.planSteps(run, steps, mine)) ||
      (await this.skipAfterFailure(rows));
    if (changed) return true;

    const reported = await this.report(run, steps, mine, items);
    if (reported) return true;

    await this.admit();
    if (await this.finish(run, steps, rows, mine)) return true;

    // Other branches carried on while a step waited for a person. Once only such steps are left, the run waits too
    const stuck = pausedRows.length > 0 && rows.every(row => row.fanOut || isFinished(row) || row.status === 'PAUSED');
    if (stuck) await appendRunEvent(store, runId, 'RunPaused', { rows: pausedRows });
    return false;
  }

  /**
   * A run of an exclusive workflow, before it starts: it takes its slot, waits
   * for it, or gives way. The slot is a document with a unique key, so however
   * many schedulers try, one run gets in. Nothing here is trusted to the leader
   * lease, which two schedulers can hold for a moment.
   * @returns true if another pass may get further
   */
  private async takeTurn(run: RunSummary): Promise<boolean> {
    const { store } = this.deps;
    const { slot, onOverlap } = run.exclusive;
    const holder = await store.getSlotHolder(slot);

    // Taken on an earlier pass; a crash between the two writes lands here again
    if (holder === run.id) {
      await appendRunEvent(store, run.id, 'RunAdmitted', {});
      return true;
    }
    // A run that was retried has work to keep, so it waits its turn whatever the policy
    const waits = onOverlap === 'queue' || (run.retries ?? 0) > 0;

    if (holder) {
      const other = await readRun(store, holder);
      if (!other || isTerminal(other.status)) {
        // It ended, and whoever ended it died before letting go
        await store.releaseSlot(slot, holder);
        return true;
      }
      if (!waits) {
        await this.endRun(run.id, 'RunSkipped', { blockedBy: holder });
        return false;
      }
      if (run.blockedBy !== holder) await appendRunEvent(store, run.id, 'RunBlocked', { blockedBy: holder });
      return false;
    }

    // Free: those that wait go oldest first
    if (waits && (await store.oldestQueuedRun(slot)) !== run.id) return false;
    await store.takeSlot(slot, run.id);
    return true;
  }

  /** A forEach step ends when its items have: with their outputs in order, or with the first failure */
  private async finishFanOuts(mine: Map<string, StepRun>, items: StepRun[]): Promise<boolean> {
    const { store } = this.deps;
    let changed = false;
    for (const row of mine.values()) {
      if (!row.fanOut || isFinished(row)) continue;
      const own = items.filter(item => item.stepId === row.stepId).sort((a, b) => a.index - b.index);
      if (!own.every(isFinished)) continue;
      const failed = own.find(isFailure);
      const stopped = own.find(item => item.status === 'CANCELLED' || item.reason === SKIP_AFTER_CANCEL);
      if (stopped && !failed) {
        if (await store.updateStepRun(row.id, { status: ['RUNNING'] }, { status: 'CANCELLED', endedAt: new Date() })) changed = true;
        continue;
      }
      const output = failed ? undefined : await store.getItemOutputs(row.runId, row.stepId);
      let update: Partial<StepRun> = failed
        ? { status: failed.status, error: failed.error, ...(failed.final ? { final: true } : {}), ...(failed.outcomeUnknown ? { outcomeUnknown: true } : {}) }
        : { status: 'SUCCEEDED', output, iterations: own.length };
      if (!failed && Buffer.byteLength(JSON.stringify(output) ?? '') > MAX_ROW_OUTPUT_BYTES) {
        update = { status: 'FAILED', error: `The outputs of the ${own.length} items are too large to store together` };
      }
      if (await store.updateStepRun(row.id, { status: ['RUNNING'] }, { ...update, endedAt: new Date() })) changed = true;
    }
    return changed;
  }

  /** Creates the row of every step whose dependencies have all finished */
  private async planSteps(run: RunSummary, steps: Map<string, CompiledStep>, mine: Map<string, StepRun>): Promise<boolean> {
    const { store } = this.deps;
    const failed = [...mine.values()].some(isFailure);
    const created: StepRun[] = [];

    for (const compiled of steps.values()) {
      const { step } = compiled;
      if (mine.has(step.id)) continue;
      const base = {
        runId: run.id,
        stepId: step.id,
        task: step.task,
        workflow: run.name,
        ...(step.concurrency ? { stepLimit: step.concurrency } : {}),
        ...(run.definition.concurrency ? { workflowLimit: run.definition.concurrency } : {}),
      };

      if (failed) {
        created.push(newStepRun({ ...base, status: 'SKIPPED', reason: SKIP_AFTER_FAILURE }));
        continue;
      }
      const dependencies = step.dependsOn.map(dep => mine.get(dep));
      if (!dependencies.every(dep => dep && isFinished(dep))) continue;
      created.push(...(await this.planStep(run, compiled, dependencies, base)));
    }

    if (!created.length) return false;
    await store.insertStepRuns(created);
    return true;
  }

  /** What one ready step becomes: skipped, a job, or a fan-out over its items */
  private async planStep(
    run: RunSummary,
    { step, when, forEach, upstream }: CompiledStep,
    dependencies: StepRun[],
    base: Pick<StepRun, 'runId' | 'stepId' | 'task' | 'workflow' | 'stepLimit' | 'workflowLimit'>
  ): Promise<StepRun[]> {
    const now = new Date();
    const skip = (reason: string) => [newStepRun({ ...base, status: 'SKIPPED', reason, startedAt: now, endedAt: now })];
    const fail = (error: string) => [newStepRun({ ...base, status: 'FAILED', error, startedAt: now, endedAt: now })];

    // A skipped dependency produced nothing to work on, so skipping travels downstream
    const skipped = dependencies.find(dep => dep.status === 'SKIPPED');
    if (skipped) return skip(`dependency "${skipped.stepId}" was skipped`);

    const outputs = when || forEach ? await this.deps.store.getStepOutputs(run.id, [...upstream]) : {};
    const scope = {
      input: run.input ?? {},
      steps: Object.fromEntries([...upstream].map(id => [id, { output: outputs[id] }])),
    };
    const evaluate = async (template: Template, path: string) => {
      try {
        return { value: await resolveTemplate(template, scope, path) };
      } catch (error) {
        return { problem: `Could not resolve ${path}: ${(error as Error).message}` };
      }
    };

    if (when) {
      const { value, problem } = await evaluate(when, 'when');
      if (problem) return fail(problem);
      if (!isTruthy(value)) return skip('when was false');
    }
    if (!forEach) return [newStepRun(base)];

    const { value: listed, problem } = await evaluate(forEach, 'forEach');
    if (problem) return fail(problem);
    // JSONata gives a lone match as a value and no match as undefined; both mean a list here
    const list = listed === undefined ? [] : Array.isArray(listed) ? listed : [listed];
    if (list.length > MAX_FOR_EACH_ITEMS) return fail(`forEach produced ${list.length} items; the limit is ${MAX_FOR_EACH_ITEMS}`);

    // Items first: if this dies midway, the parent row is what marks the fan-out as planned
    const itemRows = list.map((item, index) => newStepRun({ ...base, index, item }));
    await this.deps.store.insertStepRuns(itemRows);
    return [newStepRun({ ...base, fanOut: true, status: list.length ? 'RUNNING' : 'SUCCEEDED', startedAt: now, ...(list.length ? {} : { output: [], iterations: 0, endedAt: now }) })];
  }

  /** After a failure nothing new starts; what is already running is left to finish */
  private async skipAfterFailure(rows: StepRun[]): Promise<boolean> {
    if (!rows.some(isFailure)) return false;
    let changed = false;
    for (const row of rows) {
      if (!['PENDING', 'QUEUED', 'WAITING'].includes(row.status)) continue;
      const skipped = await this.deps.store.updateStepRun(
        row.id,
        { status: ['PENDING', 'QUEUED', 'WAITING'] },
        { status: 'SKIPPED', reason: SKIP_AFTER_FAILURE }
      );
      if (skipped) changed = true;
    }
    return changed;
  }

  /** Writes the timeline events the rows have moved past. Times come from the rows, so they stay accurate. */
  private async report(run: RunSummary, steps: Map<string, CompiledStep>, mine: Map<string, StepRun>, items: StepRun[]): Promise<boolean> {
    const { store } = this.deps;
    let summary = run;
    let wrote = false;

    for (const stepId of steps.keys()) {
      const row = mine.get(stepId);
      const shown = () => summary.steps.find(step => step.id === stepId);
      if (!row || !shown()) continue;

      if (shown().status === 'PENDING' && row.startedAt) {
        summary = await appendRunEvent(store, run.id, 'StepStarted', { stepId, task: row.task }, new Date(row.startedAt));
        wrote = true;
      }

      // A step waiting for a person, or back from that. One item of a forEach step is reported by its index
      if (row.fanOut && !isFinished(row)) {
        const paused = items.filter(item => item.stepId === stepId && item.status === 'PAUSED');
        const known = shown().pausedItems ?? [];
        for (const item of paused.filter(item => !known.includes(item.index))) {
          summary = await appendRunEvent(store, run.id, 'StepPaused', { stepId, index: item.index, reason: item.pause?.reason, error: item.pause?.error }, new Date(item.pause?.at ?? Date.now()));
          wrote = true;
        }
        for (const index of known.filter(index => !paused.some(item => item.index === index))) {
          summary = await appendRunEvent(store, run.id, 'StepResumed', { stepId, index });
          wrote = true;
        }
      } else if (row.status === 'PAUSED' && shown().status === 'RUNNING') {
        summary = await appendRunEvent(store, run.id, 'StepPaused', { stepId, reason: row.pause?.reason, error: row.pause?.error }, new Date(row.pause?.at ?? Date.now()));
        wrote = true;
      } else if (row.status !== 'PAUSED' && !isFinished(row) && shown().status === 'PAUSED') {
        summary = await appendRunEvent(store, run.id, 'StepResumed', { stepId });
        wrote = true;
      }
      if (!isFinished(row) || !['PENDING', 'RUNNING', 'PAUSED'].includes(shown().status)) continue;

      const at = new Date(row.endedAt ?? Date.now());
      if (row.status === 'SUCCEEDED') {
        const output = (await store.getStepOutputs(run.id, [stepId]))[stepId];
        summary = await appendRunEvent(store, run.id, 'StepSucceeded', { stepId, output: capOutput(output), iterations: row.iterations }, at);
      } else if (row.status === 'CANCELLED') {
        // A step that never started shows as skipped instead, and is left alone here
        if (shown().status !== 'PENDING') summary = await appendRunEvent(store, run.id, 'StepCancelled', { stepId }, at);
        else summary = await appendRunEvent(store, run.id, 'StepSkipped', { stepId, reason: SKIP_AFTER_CANCEL }, at);
      } else if (isFailure(row)) {
        const deadLettered = row.status === 'DEAD_LETTERED' ? true : undefined;
        const { final, outcomeUnknown } = row;
        summary = await appendRunEvent(store, run.id, 'StepFailed', { stepId, error: row.error, deadLettered, final: final || undefined, outcomeUnknown: outcomeUnknown || undefined }, at);
      } else {
        summary = await appendRunEvent(store, run.id, 'StepSkipped', { stepId, reason: row.reason }, at);
      }
      wrote = true;
    }
    return wrote;
  }

  /** Asks for an admission pass; requests during one collapse into one more */
  private admit(): Promise<void> {
    if (this.admitting) {
      this.admitting.again = true;
      return this.admitting.promise;
    }
    const entry = { again: false, promise: Promise.resolve() };
    entry.promise = (async () => {
      try {
        do {
          entry.again = false;
          await this.admitReady();
        } while (entry.again);
      } finally {
        this.admitting = undefined;
      }
    })();
    this.admitting = entry;
    return entry.promise;
  }

  /**
   * Queues pending work as far as the limits allow, one row per run in turn, so
   * freed slots are shared across runs however many items each one has.
   * Backpressure: what does not fit stays PENDING instead of piling up in the queue.
   */
  private async admitReady(): Promise<void> {
    const { store, queue, signals, options } = this.deps;
    const pending = await store.listPending(options.runWindow);
    if (!pending.length) return;

    const inFlight = await store.countInFlight();
    const byRun = new Map<string, number>();
    const byStep = new Map<string, number>();
    const byTask = new Map<string, number>();
    const byWorkflow = new Map<string, number>();
    const add = (map: Map<string, number>, key: string, count = 1) => map.set(key, (map.get(key) ?? 0) + count);
    const count = (row: { runId: string; stepId: string; task: string; workflow?: string }, n?: number) => {
      add(byRun, row.runId, n);
      add(byStep, `${row.runId}:${row.stepId}`, n);
      add(byTask, row.task, n);
      if (row.workflow) add(byWorkflow, row.workflow, n);
    };
    inFlight.forEach(group => count(group, group.count));

    const fits = (row: StepRun) =>
      (byRun.get(row.runId) ?? 0) < options.runWindow &&
      (row.stepLimit === undefined || (byStep.get(`${row.runId}:${row.stepId}`) ?? 0) < row.stepLimit) &&
      (options.taskLimits[row.task] === undefined || (byTask.get(row.task) ?? 0) < options.taskLimits[row.task]) &&
      (row.workflowLimit === undefined || (byWorkflow.get(row.workflow) ?? 0) < row.workflowLimit);

    const queues = new Map<string, StepRun[]>();
    for (const row of pending) queues.set(row.runId, [...(queues.get(row.runId) ?? []), row]);
    const ids = [...queues.keys()].sort();
    const first = this.rotation++ % ids.length;
    const order = [...ids.slice(first), ...ids.slice(0, first)];

    const admitted: StepRun[] = [];
    for (let progressed = true; progressed; ) {
      progressed = false;
      for (const runId of order) {
        const rows = queues.get(runId);
        const next = rows.findIndex(fits);
        if (next < 0) continue;
        const [row] = rows.splice(next, 1);
        count(row);
        admitted.push(row);
        progressed = true;
      }
    }

    // The job goes first: enqueueing is idempotent, so a crash here only repeats it
    for (const row of admitted) {
      await queue.enqueue({ id: row.id, runId: row.runId });
      await store.updateStepRun(row.id, { status: ['PENDING'] }, { status: 'QUEUED' });
    }
    if (admitted.length) signals.jobsAvailable();
  }

  /** Closes the run once every step has finished */
  private async finish(run: RunSummary, steps: Map<string, CompiledStep>, rows: StepRun[], mine: Map<string, StepRun>): Promise<boolean> {
    const { store } = this.deps;
    const everyStep = [...steps.keys()].every(id => mine.has(id) && isFinished(mine.get(id)));
    if (!everyStep || !rows.every(isFinished)) return false;

    const failed = [...steps.keys()].map(id => mine.get(id)).find(isFailure);
    if (!failed) {
      await this.endRun(run.id, 'RunSucceeded', {});
      return false;
    }
    const ending = { failedStepId: failed.stepId, error: failed.error };
    const anythingToUndo = [...steps.values()].some(({ step, compensate }) => compensate && mine.get(step.id)?.status === 'SUCCEEDED');
    if (anythingToUndo) await appendRunEvent(store, run.id, 'RunCompensating', ending);
    else await this.endRun(run.id, 'RunFailed', ending);
    return anythingToUndo;
  }

  /** Records that a run ended, and reports it */
  private async endRun(runId: string, type: RunEventType, data: Record<string, unknown>): Promise<void> {
    const { store } = this.deps;
    const ended = await appendRunEvent(store, runId, type, data);
    (this.deps.telemetry ?? noTelemetry).runEnded({ ...ended, runId });
    if (!ended.exclusive || type === 'RunSkipped') return;
    // After the event: if this dies in between, the next run to want the slot finds its holder ended and frees it
    await store.releaseSlot(ended.exclusive.slot, runId);
    const next = await store.oldestQueuedRun(ended.exclusive.slot);
    if (next) void this.advance(next);
  }

  /**
   * Winds a cancelled run down: what has not started never will, and workers
   * holding running steps are told to abort. It does not undo finished steps:
   * cancelling says stop, and whether to reverse anything is a separate decision.
   */
  private async cancel(run: RunSummary, steps: Map<string, CompiledStep>, rows: StepRun[], mine: Map<string, StepRun>, items: StepRun[]): Promise<boolean> {
    const { store } = this.deps;
    let changed = false;
    for (const row of rows) {
      if (row.status === 'RUNNING' && !row.fanOut && !row.cancelRequested) {
        await store.updateStepRun(row.id, { status: ['RUNNING'] }, { cancelRequested: true });
      } else if (['PENDING', 'QUEUED', 'WAITING'].includes(row.status)) {
        if (await store.updateStepRun(row.id, { status: ['PENDING', 'QUEUED', 'WAITING'] }, { status: 'SKIPPED', reason: SKIP_AFTER_CANCEL })) changed = true;
      } else if (row.status === 'PAUSED') {
        // It did start, so it ends as cancelled; whether its effect happened stays unknown
        if (await store.updateStepRun(row.id, { status: ['PAUSED'] }, { status: 'CANCELLED', pause: null, endedAt: new Date() })) changed = true;
      }
    }
    if (await this.finishFanOuts(mine, items)) changed = true;
    const missing = [...steps.values()].filter(({ step }) => !mine.has(step.id));
    if (missing.length) {
      await store.insertStepRuns(missing.map(({ step }) => newStepRun({ runId: run.id, stepId: step.id, task: step.task, workflow: run.name, status: 'SKIPPED', reason: SKIP_AFTER_CANCEL })));
      changed = true;
    }
    if (changed || (await this.report(run, steps, mine, items))) return true;
    if (rows.every(isFinished)) await this.endRun(run.id, 'RunCancelled', {});
    return false;
  }

  /**
   * The saga's way back: undoes each finished step that says how, latest first.
   * A step is only undone after everything built on it has been. If an undo
   * fails, nothing further is attempted, because what remains may depend on it,
   * and the run ends needing a person.
   */
  private async compensate(run: RunSummary, steps: Map<string, CompiledStep>, rows: StepRun[], undoRows: StepRun[]): Promise<boolean> {
    const { store } = this.deps;
    const mine = new Map(rows.filter(row => row.index === undefined).map(row => [row.stepId, row]));
    const undos = new Map(undoRows.map(row => [row.stepId, row]));
    const toUndo = [...steps.values()].filter(({ step, compensate }) => compensate && mine.get(step.id)?.status === 'SUCCEEDED');

    let summary = run;
    let wrote = false;
    for (const row of undoRows) {
      const shown = () => summary.steps.find(step => step.id === row.stepId);
      if (!shown().compensation && row.startedAt) {
        summary = await appendRunEvent(store, run.id, 'CompensationStarted', { stepId: row.stepId, task: row.task }, new Date(row.startedAt));
        wrote = true;
      }
      if (shown().compensation === 'RUNNING' && isFinished(row)) {
        const at = new Date(row.endedAt ?? Date.now());
        if (row.status === 'SUCCEEDED') {
          const output = (await store.getStepRun(row.id))?.output;
          summary = await appendRunEvent(store, run.id, 'CompensationSucceeded', { stepId: row.stepId, output: capOutput(output) }, at);
        } else {
          summary = await appendRunEvent(store, run.id, 'CompensationFailed', { stepId: row.stepId, error: row.error }, at);
        }
        wrote = true;
      }
    }
    if (wrote) return true;

    const failedUndo = undoRows.find(isFailure);
    if (undoRows.every(isFinished)) {
      if (failedUndo) {
        await this.endRun(run.id, 'RunCompensationFailed', { compensationError: failedUndo.error });
        return false;
      }
      if (undoRows.length === toUndo.length) {
        await this.endRun(run.id, 'RunCompensated', {});
        return false;
      }
    }

    if (!failedUndo) {
      const created = toUndo
        .filter(({ step }) => !undos.has(step.id))
        .filter(({ step }) =>
          // Everything built on this step that needs undoing must be undone first
          toUndo.every(later => !later.upstream.has(step.id) || undos.get(later.step.id)?.status === 'SUCCEEDED')
        )
        .map(({ step, compensate }) =>
          newStepRun({ id: compensationId(run.id, step.id), runId: run.id, stepId: step.id, task: compensate.task, workflow: run.name, compensation: true })
        );
      if (created.length) {
        await store.insertStepRuns(created);
        await this.admit();
        return true;
      }
    }
    await this.admit();
    return false;
  }
}

