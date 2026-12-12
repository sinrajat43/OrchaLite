/**
 * The state of one unit of work. Unlike run events, these rows are mutable and
 * every change is a conditional update, because workers and the scheduler race
 * on them.
 *
 *   PENDING -> QUEUED -> RUNNING -> SUCCEEDED | FAILED
 *                           ^  |  \\
 *                           |  v   DEAD_LETTERED
 *                         WAITING
 *
 * WAITING is a retry's backoff or a task's stored wait. PENDING, QUEUED and
 * WAITING can also move to SKIPPED when an earlier step fails.
 *
 * RUNNING can also move to PAUSED, where the step waits for a person, with no
 * time limit and holding no slot. From there an operator sends it back to
 * PENDING to run again, or ends it as SUCCEEDED or FAILED.
 */
export type StepRunStatus = 'PENDING' | 'QUEUED' | 'RUNNING' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'DEAD_LETTERED' | 'SKIPPED' | 'CANCELLED' | 'PAUSED';

export const FINISHED_STEP_RUN: StepRunStatus[] = ['SUCCEEDED', 'FAILED', 'DEAD_LETTERED', 'SKIPPED', 'CANCELLED'];

export const isFinished = (row: Pick<StepRun, 'status'>): boolean => FINISHED_STEP_RUN.includes(row.status);

/** Both end the run; a dead letter is work that could have succeeded, kept for an operator to look at */
export const isFailure = (row: Pick<StepRun, 'status'>): boolean => row.status === 'FAILED' || row.status === 'DEAD_LETTERED';

/** outcome_unknown: stopped before it could say how it ended. failed: it reported an error, and the step asked to be held. */
export type PauseReason = 'outcome_unknown' | 'failed';

export interface StepPause {
  reason: PauseReason;
  error: string;
  at: Date;
}

/** One attempt that failed with a retryable error */
export interface StepFailureRecord {
  attempt: number;
  error: string;
  at: Date;
}

export interface StepRun {
  /** runId:stepId, plus :index for one item of a forEach step */
  id: string;
  runId: string;
  stepId: string;
  task: string;
  /** The workflow's name, for limits that span its runs */
  workflow?: string;
  /** Copied from the definition when the row is created, so admission does not need the definition */
  stepLimit?: number;
  workflowLimit?: number;
  /** Set on one item of a forEach step */
  index?: number;
  item?: unknown;
  /** This row undoes step stepId, after a later step failed */
  compensation?: boolean;
  /** A forEach step's own row: it adds up its items and is never executed itself */
  fanOut?: boolean;
  status: StepRunStatus;
  /** Raised by every update */
  version: number;
  /**
   * Fencing token, raised each time a worker takes this row. A worker can only
   * commit under the value it got, so one that lost its lease and comes back
   * later cannot overwrite the worker that replaced it.
   */
  fence: number;
  output?: unknown;
  error?: string;
  /** Why a SKIPPED row did not run */
  reason?: string;
  /** fanOut rows: how many items ran */
  iterations?: number;
  /** Why a WAITING row gave up its worker, so the three kinds of wait can be told apart */
  waitReason?: 'retry_backoff' | 'rate_limit' | 'task_wait';
  /** A WAITING row is not worked on before this time */
  notBefore?: Date;
  /** The task asked to wait and that wait is over or under way */
  resumed?: boolean;
  /** Times this row gave up its worker on purpose, for a stored wait or a rate limit */
  yields?: number;
  /** The run is being cancelled; a worker holding this row aborts its task */
  cancelRequested?: boolean;
  /** Retryable failures so far, oldest first; the next attempt is one more than their number */
  failures?: StepFailureRecord[];
  /** Set while PAUSED: why the step is waiting for a person */
  pause?: StepPause | null;
  /** Params an operator supplied when rerunning a paused step, used as they are in place of the definition's */
  paramsOverride?: Record<string, unknown> | null;
  /** Raised each time a rerun changes the params, so the changed request gets its own idempotency key */
  keyVersion?: number;
  /** A failure the run cannot be retried past */
  final?: boolean;
  /** The step failed without the engine learning whether its effect happened */
  outcomeUnknown?: boolean;
  startedAt?: Date;
  endedAt?: Date;
}

/**
 * Stable across retries and redeliveries of the same request. Params edited by
 * an operator make a different request, so they get a different key.
 */
export const idempotencyKeyOf = (row: Pick<StepRun, 'id' | 'keyVersion'>): string => (row.keyVersion ? `${row.id}:v${row.keyVersion + 1}` : row.id);

export const stepRunId = (runId: string, stepId: string, index?: number): string =>
  index === undefined ? `${runId}:${stepId}` : `${runId}:${stepId}:${index}`;

export const compensationId = (runId: string, stepId: string): string => `${stepRunId(runId, stepId)}:compensate`;

/** A new row, before anything has happened to it */
export function newStepRun(fields: Pick<StepRun, 'runId' | 'stepId' | 'task'> & Partial<StepRun>): StepRun {
  return { id: stepRunId(fields.runId, fields.stepId, fields.index), status: 'PENDING', version: 1, fence: 0, ...fields };
}

/** How much work one group of rows has in flight */
export interface InFlightCount {
  runId: string;
  stepId: string;
  task: string;
  workflow?: string;
  count: number;
}

/** What a conditional update requires of a row */
export interface StepRunExpectation {
  status?: StepRunStatus[];
  fence?: number;
}

export interface StepRunUpdateOptions {
  /** Raises the fencing token as part of the update */
  takeFence?: boolean;
}
