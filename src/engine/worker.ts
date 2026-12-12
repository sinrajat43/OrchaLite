import { Logger } from '@nestjs/common';
import { hostname } from 'os';
import { randomBytes } from 'crypto';
import { formatSchemaErrors, validatorFor } from '../orchestrator/schema-validator';
import { TaskLookup } from '../orchestrator/task-registry.service';
import { RetryPolicy } from '../orchestrator/workflow-definition';
import { appendRunEvent } from '../runs/run-recorder';
import { RunStore } from '../runs/run-store';
import { RunSummary } from '../runs/run.types';
import { ConnectionLookup, FailurePolicy, HttpConnection, InterruptPolicy, OutcomeUnknownError, SuspendTask, TaskLogger, TerminalTaskError } from '../tasks/task.interface';
import { CompiledRuns } from './compiled-runs';
import { EngineOptions } from './engine-options';
import { EngineSignals } from './engine-signals';
import { RateLimited, RateLimiter } from './rate-limiter';
import { noTelemetry, StepOutcome, Telemetry } from '../telemetry/telemetry';
import { Claim, StepQueue } from './step-queue';
import { resolveStepParams } from './step-params';
import { idempotencyKeyOf, isFinished, StepRun } from './step-run';

export interface WorkerDeps {
  store: RunStore;
  queue: StepQueue;
  tasks: TaskLookup;
  connections: ConnectionLookup;
  limiter: RateLimiter;
  signals: EngineSignals;
  options: Pick<EngineOptions, 'leaseMs' | 'workerSlots' | 'workerPollMs' | 'defaultStepTimeoutMs' | 'maxLostDeliveries'> & Partial<Pick<EngineOptions, 'shutdownGraceMs'>>;
  telemetry?: Telemetry;
  /** Builds the logger handed to a step; defaults to a Nest Logger */
  createLogger?: (context: string) => TaskLogger;
}

/** Well under MongoDB's 16 MB document limit, so a large output fails the step and not the write */
export const MAX_ROW_OUTPUT_BYTES = 8 * 1024 * 1024;

const COMPENSATION_RETRY: RetryPolicy = { maxAttempts: 5 };

const DEFAULT_BACKOFF_MS = 1000;
const DEFAULT_MULTIPLIER = 2;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;

/**
 * The wait before the next try: exponential, with half of it random ("equal
 * jitter"), so steps that failed together do not all come back together
 */
export function backoffMs(policy: RetryPolicy, failedAttempts: number, random: () => number = Math.random): number {
  const { backoffMs: base = DEFAULT_BACKOFF_MS, multiplier = DEFAULT_MULTIPLIER, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS } = policy;
  const ceiling = Math.min(maxBackoffMs, base * multiplier ** (failedAttempts - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Raised for a failure that belongs to the step, as opposed to the database or this process */
class StepFailure extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
  }
}

/** This worker no longer holds the step, so whatever it was doing no longer counts */
class LeaseLost extends Error {}

/** The run was cancelled while this step was running */
class Cancelled extends Error {}

/** This worker is shutting down and ran out of time; the step goes back for another */
class Drained extends Error {}

/** The task stopped without an answer: it ran out of time, or says itself that it cannot tell what happened */
class Interrupted extends Error {
  /**
   * @param why - Completes "Outcome unknown: ..."
   * @param asFailure - The error to report if the step is safe to repeat, so this is only a failed try
   */
  constructor(readonly why: string, readonly asFailure: string) {
    super(why);
  }
}

/** Each is a reason the worker stopped the task; a task's own error after one of these is just its reaction */
const isStopReason = (reason: unknown): boolean => reason instanceof LeaseLost || reason instanceof Cancelled || reason instanceof Drained;

const CANCEL_CHECK_MS = 1000;

/**
 * Takes jobs off the queue and runs them. A worker holds a job under a lease it
 * keeps renewing while the task runs; if the process dies the renewals stop, the
 * lease runs out and another worker gets the job. So a task can start twice, and
 * every commit is fenced so only the latest holder's result counts.
 *
 * A step that was stopped before it could answer (a timeout, a worker that died
 * or shut down) is handled as its onInterrupted setting says, because repeating
 * it is only safe when its author or its task says so.
 *
 * Workers only write step rows. The scheduler reads them and does the rest.
 */
export class Worker {
  readonly id = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  private readonly logger = new Logger(Worker.name);
  private readonly compiled: CompiledRuns;
  private stopping = false;
  private loops: Promise<void>[] = [];
  private wakeSleepers: (() => void)[] = [];
  private unsubscribe?: () => void;
  /** Tasks running now, so a shutdown can hand them back */
  private readonly running = new Set<AbortController>();

  constructor(private readonly deps: WorkerDeps) {
    this.compiled = new CompiledRuns(deps.tasks);
  }

  start(): void {
    this.unsubscribe = this.deps.signals.onJobsAvailable(() => this.wake());
    this.loops = Array.from({ length: this.deps.options.workerSlots }, () => this.loop());
  }

  /**
   * Drains: takes nothing new and lets running steps finish. Any still running
   * after the grace period are aborted and handed straight back, so they need
   * not wait for a lease to run out.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.unsubscribe?.();
    this.wake();
    const grace = setTimeout(() => this.running.forEach(abort => abort.abort(new Drained())), this.deps.options.shutdownGraceMs ?? 20_000);
    await Promise.all(this.loops);
    clearTimeout(grace);
  }

  private get telemetry(): Telemetry {
    return this.deps.telemetry ?? noTelemetry;
  }

  private wake(): void {
    this.wakeSleepers.splice(0).forEach(wake => wake());
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeSleepers.push(done);
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      try {
        const claim = await this.deps.queue.claim(this.id, this.deps.options.leaseMs);
        if (claim) await this.work(claim);
        else await this.sleep(this.deps.options.workerPollMs);
      } catch (error) {
        // Most likely the database. The job's lease will run out, so nothing is lost
        this.logger.error(`Worker ${this.id}: ${(error as Error).message}`);
        await this.sleep(this.deps.options.workerPollMs);
      }
    }
  }

  private async work(claim: Claim): Promise<void> {
    const { store, queue, signals, options } = this.deps;
    const row = await store.getStepRun(claim.job.id);

    // Already done or skipped: a redelivery after a commit, or a queued job of a failed run
    if (!row || isFinished(row)) return queue.ack(claim);

    // A worker died after asking to wait but before releasing the job
    if (row.notBefore && new Date(row.notBefore).getTime() > Date.now()) return queue.release(claim, new Date(row.notBefore));

    // Still RUNNING, so the worker that held it vanished mid-step and its request may have landed
    if (row.status === 'RUNNING') {
      const { onInterrupted } = await this.policies(row);
      this.telemetry.stepInterrupted(row.task, onInterrupted);
      if (onInterrupted !== 'rerun') {
        const changes = this.interrupted(onInterrupted, 'the worker running this step stopped before it finished');
        // Taking the fence shuts out the old worker, should it still be alive and about to commit
        const routed = await store.updateStepRun(row.id, { fence: row.fence, status: ['RUNNING'] }, changes, { takeFence: true });
        if (routed) await queue.ack(claim);
        signals.runChanged(row.runId);
        return;
      }
    }

    // Every take of a row ended in a failure on record, a yield, or a worker that vanished
    const lost = row.fence - (row.failures?.length ?? 0) - (row.yields ?? 0);
    if (lost >= options.maxLostDeliveries) {
      const error = `Gave up after ${lost} deliveries in which the worker disappeared; the step may be crashing its worker`;
      const buried = await store.updateStepRun(row.id, { fence: row.fence }, { status: 'DEAD_LETTERED', error, endedAt: new Date() });
      if (buried) await queue.ack(claim);
      signals.runChanged(row.runId);
      return;
    }

    // Take the row: from here on, only this worker's fence can commit to it
    const taken = await store.updateStepRun(
      row.id,
      { fence: row.fence, status: ['PENDING', 'QUEUED', 'RUNNING', 'WAITING'] },
      { status: 'RUNNING', startedAt: row.startedAt ?? new Date() },
      { takeFence: true }
    );
    if (!taken) return;
    signals.runChanged(row.runId);

    // Aborts the task if the lease goes or the run is cancelled; a timeout aborts it the same way
    const abort = new AbortController();
    this.running.add(abort);
    const stopHeartbeat = this.heartbeat(claim, abort);
    const span = this.telemetry.startStep({
      runId: row.runId,
      stepId: row.stepId,
      task: row.task,
      index: row.index,
      attempt: (taken.failures?.length ?? 0) + 1,
      compensation: row.compensation,
      workerId: this.id,
    });
    const end = (outcome: StepOutcome, error?: string) => span.end(outcome, error);

    let changes: Partial<StepRun>;
    try {
      changes = await this.outcome(taken, abort);
    } catch (error) {
      if (error instanceof LeaseLost) {
        end('lease_lost');
        this.logger.warn(`Worker ${this.id}: stopped working on ${row.id}: lease lost`);
        return;
      }
      if (error instanceof Cancelled) {
        end('cancelled');
        await store.updateStepRun(row.id, { fence: taken.fence }, { status: 'CANCELLED', endedAt: new Date() });
        await queue.ack(claim);
        signals.runChanged(row.runId);
        return;
      }
      if (error instanceof SuspendTask) {
        end('waiting');
        const notBefore = new Date(Date.now() + error.ms);
        const yields = (taken.yields ?? 0) + 1;
        const waiting = await store.updateStepRun(row.id, { fence: taken.fence }, { status: 'WAITING', waitReason: 'task_wait', notBefore, resumed: true, yields });
        if (waiting) await queue.release(claim, notBefore);
        signals.runChanged(row.runId);
        return;
      }
      if (error instanceof RateLimited) {
        end('rate_limited');
        // Not a failure: nothing happened yet, so it comes back when a call is allowed
        const notBefore = new Date(Date.now() + error.waitMs);
        const yields = (taken.yields ?? 0) + 1;
        const waiting = await store.updateStepRun(row.id, { fence: taken.fence }, { status: 'WAITING', waitReason: 'rate_limit', notBefore, yields });
        if (waiting) await queue.release(claim, notBefore);
        return;
      }
      const { onInterrupted, onFailure } = await this.policies(taken);
      if (error instanceof Drained) {
        this.telemetry.stepInterrupted(row.task, onInterrupted);
        if (onInterrupted === 'rerun') {
          end('requeued');
          const handedBack = await store.updateStepRun(row.id, { fence: taken.fence }, { status: 'QUEUED', yields: (taken.yields ?? 0) + 1 });
          if (handedBack) await queue.release(claim);
          return;
        }
        changes = this.interrupted(onInterrupted, 'its worker shut down while the step was running');
      } else if (error instanceof Interrupted) {
        this.telemetry.stepInterrupted(row.task, onInterrupted);
        // Safe to repeat, so this is one more failed try
        if (onInterrupted === 'rerun') error = new StepFailure(error.asFailure, true);
        else changes = this.interrupted(onInterrupted, error.why);
      }
      if (!changes) {
        if (!(error instanceof StepFailure)) {
          end('lease_lost', (error as Error).message);
          throw error;
        }
        changes = await this.afterFailure(taken, claim, error);
        if (!changes) {
          end('retried', error.message);
          return;
        }
        if (onFailure === 'pause') changes = { status: 'PAUSED', pause: { reason: 'failed', error: changes.error, at: new Date() } };
        else if (onFailure === 'final') changes.final = true;
      }
    } finally {
      stopHeartbeat();
      this.running.delete(abort);
    }

    const stepLog = this.telemetry.logger({ runId: row.runId, stepId: row.stepId, task: row.task, index: row.index, workerId: this.id });
    const committed = await store.updateStepRun(row.id, { fence: taken.fence }, changes.status === 'PAUSED' ? changes : { ...changes, endedAt: new Date() });
    if (!committed) {
      end('lease_lost');
      this.logger.warn(`Worker ${this.id}: lost ${row.id} to a newer delivery; dropping this result`);
      return;
    }
    if (changes.status === 'SUCCEEDED') {
      end('succeeded');
      stepLog.log('Step succeeded');
    } else if (changes.status === 'PAUSED') {
      end('paused', changes.pause.error);
      stepLog.warn(`Step paused for a person to look at: ${changes.pause.error}`);
    } else {
      end(changes.status === 'DEAD_LETTERED' ? 'dead_lettered' : 'failed', changes.error);
      stepLog.error(`Step ${changes.status === 'DEAD_LETTERED' ? 'dead-lettered' : 'failed'}: ${changes.error}`);
    }
    await queue.ack(claim);
    signals.runChanged(row.runId);
  }

  /**
   * What the step's definition says to do when it is interrupted or fails. Undoing
   * a step is always tried again, since a rollback left half done helps nobody.
   * A run or definition that cannot be read gets the defaults: the step is about
   * to fail for that reason anyway.
   */
  private async policies(row: StepRun): Promise<{ onInterrupted: InterruptPolicy; onFailure: FailurePolicy }> {
    if (row.compensation) return { onInterrupted: 'rerun', onFailure: 'fail' };
    try {
      const run = await this.deps.store.getRun(row.runId);
      const { onInterrupted, onFailure } = this.compiled.steps(run).get(row.stepId);
      return { onInterrupted, onFailure };
    } catch {
      return { onInterrupted: 'rerun', onFailure: 'fail' };
    }
  }

  /** How a step that was stopped with its outcome unknown ends up, unless it is simply run again */
  private interrupted(policy: Exclude<InterruptPolicy, 'rerun'>, why: string): Partial<StepRun> {
    const error = `Outcome unknown: ${why}`;
    if (policy === 'pause') return { status: 'PAUSED', pause: { reason: 'outcome_unknown', error, at: new Date() } };
    return { status: 'FAILED', error, outcomeUnknown: true, endedAt: new Date(), ...(policy === 'final' ? { final: true } : {}) };
  }

  /**
   * Schedules another try if the failure allows one
   * @returns how to end the step, or null if it will be tried again
   */
  private async afterFailure(row: StepRun, claim: Claim, failure: StepFailure): Promise<Partial<StepRun> | null> {
    // First, because the failure can be that the run is gone or its definition no longer compiles
    if (!failure.retryable) return { status: 'FAILED', error: failure.message };

    const { store, queue, signals } = this.deps;
    const run = await store.getRun(row.runId);
    const step = this.compiled.steps(run).get(row.stepId)?.step;
    const policy = row.compensation ? step?.compensate?.retry ?? COMPENSATION_RETRY : step?.retry;
    const maxAttempts = policy?.maxAttempts ?? 1;
    const attempt = (row.failures?.length ?? 0) + 1;

    if (attempt >= maxAttempts) {
      // Only a step that was meant to be retried ran out of tries; otherwise it simply failed
      return maxAttempts > 1
        ? { status: 'DEAD_LETTERED', error: `Gave up after ${attempt} attempts: ${failure.message}` }
        : { status: 'FAILED', error: failure.message };
    }

    this.telemetry.logger({ runId: row.runId, stepId: row.stepId, task: row.task, index: row.index, attempt, workerId: this.id }).warn(`Attempt ${attempt} of ${maxAttempts} failed: ${failure.message}`);
    const notBefore = new Date(Date.now() + backoffMs(policy, attempt));
    const failures = [...(row.failures ?? []), { attempt, error: failure.message, at: new Date() }];
    const waiting = await store.updateStepRun(row.id, { fence: row.fence }, { status: 'WAITING', waitReason: 'retry_backoff', notBefore, failures, resumed: false });
    if (!waiting) return null;
    // Only informs; the row already holds the truth, so losing this event loses nothing.
    // It goes before the release, or the next attempt could report ahead of this one
    await appendRunEvent(store, row.runId, 'StepRetryScheduled', { stepId: row.stepId, index: row.index, attempt, error: failure.message, retryAt: notBefore }).catch(error =>
      this.logger.warn(`Worker ${this.id}: could not record a retry of ${row.id}: ${error.message}`)
    );
    await queue.release(claim, notBefore);
    signals.runChanged(row.runId);
    return null;
  }

  /**
   * Connections as a task sees them: using one spends a call from its rate
   * limit, once per execution however often the task looks it up
   */
  private limitedConnections(): ConnectionLookup {
    const { connections, limiter } = this.deps;
    const spent = new Map<string, HttpConnection>();
    return {
      get: async name => {
        if (spent.has(name)) return spent.get(name);
        const connection = await connections.get(name);
        if (connection.rateLimit) {
          const { perSecond, burst = 1 } = connection.rateLimit;
          const waitMs = await limiter.acquire(`connection:${name}`, perSecond, burst);
          if (waitMs > 0) throw new RateLimited(waitMs);
        }
        spent.set(name, connection);
        return connection;
      },
    };
  }

  /** Renews the lease while the task runs, and aborts it if the lease is lost or the run cancelled */
  private heartbeat(claim: Claim, abort: AbortController): () => void {
    const { queue, store, options } = this.deps;
    const report = (what: string) => (error: Error) => this.logger.warn(`Worker ${this.id}: could not ${what} ${claim.job.id}: ${error.message}`);

    const renewal = setInterval(() => {
      queue.extend(claim, options.leaseMs).then(held => {
        if (!held) abort.abort(new LeaseLost());
        // Maybe a blip; if it lasts, the lease runs out and the fence still protects the row
      }, report('renew'));
    }, Math.max(1, Math.floor(options.leaseMs / 3)));

    const cancelCheck = setInterval(() => {
      store.getStepRun(claim.job.id).then(row => {
        if (row?.cancelRequested) abort.abort(new Cancelled());
      }, report('check'));
    }, Math.min(CANCEL_CHECK_MS, options.leaseMs));

    return () => {
      clearInterval(renewal);
      clearInterval(cancelCheck);
    };
  }

  /**
   * Resolves the row's params and runs its task
   * @throws StepFailure if the step failed
   * @throws LeaseLost, Cancelled or Drained if the worker stopped the task
   * @throws Interrupted if the task outlasted its limit, or cannot tell whether its effect happened
   * @throws SuspendTask if the task asked to wait
   * @throws RateLimited if a connection it uses is out of calls for now
   */
  private async outcome(row: StepRun, abort: AbortController): Promise<Partial<StepRun>> {
    const { store, tasks, options } = this.deps;
    const label = row.index === undefined ? '' : ` [item ${row.index}]`;

    const run: RunSummary | null = await store.getRun(row.runId);
    if (!run) throw new StepFailure(`Run ${row.runId} no longer exists`);

    let compiled;
    try {
      compiled = this.compiled.steps(run).get(row.stepId);
    } catch (error) {
      throw new StepFailure((error as Error).message);
    }
    const task = tasks.get(row.task);
    if (!compiled || !task) throw new StepFailure(`This worker has no task "${row.task}"`);

    let params: Record<string, unknown>;
    try {
      params = await resolveStepParams(store, run, compiled, row);
    } catch (error) {
      throw new StepFailure((error as Error).message);
    }

    // Expressions can produce anything, so check the resolved params; this also fills in defaults
    const validateParams = validatorFor(task.paramsSchema);
    if (!validateParams(params)) {
      throw new StepFailure(`Invalid params${label}: ${formatSchemaErrors(validateParams.errors, 'params').join('; ')}`);
    }

    const createLogger = this.deps.createLogger ?? (() => this.telemetry.logger({ runId: row.runId, stepId: row.stepId, task: row.task, index: row.index, workerId: this.id }));
    const timeoutMs = (row.compensation ? compiled.step.compensate.timeoutMs : compiled.step.timeoutMs) ?? options.defaultStepTimeoutMs;
    const timedOut = new Error(`Timed out after ${timeoutMs} ms`);
    const timer = setTimeout(() => abort.abort(timedOut), timeoutMs);
    // A task that ignores its signal must still give up its slot, so the abort ends the wait for it
    const aborted = new Promise<never>((_, reject) => {
      if (abort.signal.aborted) reject(abort.signal.reason);
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
    });

    let output: unknown;
    try {
      const running = task.execute({
        params,
        signal: abort.signal,
        attempt: (row.failures?.length ?? 0) + 1,
        idempotencyKey: idempotencyKeyOf(row),
        logger: createLogger(`${row.task} run=${row.runId} step=${row.stepId}${row.compensation ? ' compensate' : ''}${label}`),
        connections: this.limitedConnections(),
        resumed: row.resumed === true,
      });
      output = await Promise.race([running, aborted]);
    } catch (error) {
      // The stop reason wins over whatever the aborted task threw, usually "canceled"
      if (isStopReason(abort.signal.reason)) throw abort.signal.reason;
      if (error instanceof SuspendTask || error instanceof RateLimited) throw error;
      const failure = `Task execution failed${label}: ${(error as Error)?.message ?? error}`;
      if (abort.signal.reason === timedOut) throw new Interrupted(`the step timed out after ${timeoutMs} ms${label}`, failure);
      if (error instanceof OutcomeUnknownError) throw new Interrupted(`${error.message}${label}`, failure);
      throw new StepFailure(failure, !(error instanceof TerminalTaskError));
    } finally {
      clearTimeout(timer);
    }

    if (Buffer.byteLength(JSON.stringify(output) ?? '') > MAX_ROW_OUTPUT_BYTES) {
      throw new StepFailure(`Task execution failed${label}: its output is over the ${MAX_ROW_OUTPUT_BYTES} byte limit`);
    }
    return { status: 'SUCCEEDED', output };
  }
}
