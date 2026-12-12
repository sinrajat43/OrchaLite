import { LoggerService } from '@nestjs/common';
import { TSchema } from '@sinclair/typebox';

export type TaskLogger = Pick<LoggerService, 'log' | 'warn' | 'error' | 'debug'>;

/** Named credentials for HTTP calls, decrypted only when a step asks for them */
export interface HttpConnection {
  name: string;
  type: 'http';
  /** Credentials are only ever sent to URLs under this one */
  baseUrl: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  rateLimit?: RateLimit;
}

/** How fast steps may use a connection, across every run and worker */
export interface RateLimit {
  perSecond: number;
  /** Calls allowed at once after an idle spell; 1 by default */
  burst?: number;
}

export interface ConnectionLookup {
  /** @throws Error if there is no connection with this name */
  get(name: string): Promise<HttpConnection>;
}

/**
 * What to do with a step that was stopped before it could say how it ended: a
 * timeout, or a worker that died or shut down mid-step. Its request may or may
 * not have landed.
 * - rerun: run it again; right for reads and for writes that are safe to repeat
 * - pause: hold it for a person to rerun, or to mark as succeeded or failed
 * - fail: fail the step, saying the outcome is unknown
 * - final: fail it, and refuse to retry the run
 */
export const INTERRUPT_POLICIES = ['rerun', 'pause', 'fail', 'final'] as const;
export type InterruptPolicy = (typeof INTERRUPT_POLICIES)[number];

/** What to do once a step has reported an error and has no tries left */
export const FAILURE_POLICIES = ['fail', 'pause', 'final'] as const;
export type FailurePolicy = (typeof FAILURE_POLICIES)[number];

/** Used when neither the step nor its task says: an unknown side effect is not repeated without a person */
export const DEFAULT_INTERRUPT_POLICY: InterruptPolicy = 'pause';

/**
 * Everything the engine hands a task for one execution of one step
 * @template TParams - Type of the step's params
 */
export interface TaskContext<TParams = unknown> {
  /** Params from the step definition, with every {{ ... }} expression resolved */
  params: TParams;
  /** Aborted on timeout, or when the worker loses its lease on this step */
  signal: AbortSignal;
  /** 1-based attempt number */
  attempt: number;
  /** Stable per run + step (+ forEach item) across retries and redeliveries, so a repeated side effect can be deduplicated */
  idempotencyKey: string;
  /** Tagged with the run id and step id */
  logger: TaskLogger;
  /** Named credentials; definitions refer to them by name and never hold secrets */
  connections: ConnectionLookup;
  /** True when this execution follows a SuspendTask, once the wait is over */
  resumed?: boolean;
}

/**
 * A unit of work a workflow step can run. Implementations are classes marked
 * with @TaskHandler and registered as Nest providers; the engine finds them
 * through discovery, so adding a task never changes engine code.
 * @template TParams - Type of parameters the task accepts
 * @template TOutput - Type of output data the task produces
 */
export interface Task<TParams = any, TOutput = any> {
  /** JSON Schema of the step's params */
  readonly paramsSchema: TSchema;
  /** JSON Schema of the output, so later steps can be checked against it */
  readonly outputSchema: TSchema;
  /**
   * Whether an interrupted execution is safe to repeat; a step can override it.
   * A function gets the step's params as written, so values may still be
   * {{ ... }} expressions. Without it, an interrupted step is paused.
   */
  readonly onInterrupted?: InterruptPolicy | ((params: Record<string, unknown>) => InterruptPolicy);

  /**
   * Checks beyond the schema, run at submit time on the step's params as
   * written, so values may still be {{ ... }} expressions
   * @returns problems found, each starting with the param path
   */
  validate?(params: Record<string, unknown>): string[];

  /**
   * Execute the task for one step
   * @returns Promise resolving to the step's output
   * @throws Error if the task fails; the engine wraps it in TaskExecutionError
   */
  execute(ctx: TaskContext<TParams>): Promise<TOutput>;
}

/**
 * Thrown by a task for a failure that trying again cannot fix, such as a
 * rejected request. Any other error is retried if the step has a retry policy.
 */
export class TerminalTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalTaskError';
  }
}

/**
 * Thrown by a task that cannot tell whether its effect happened, such as a
 * write whose connection dropped before the answer arrived. The engine treats
 * it as it does a timeout: by the step's onInterrupted setting.
 */
export class OutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutcomeUnknownError';
  }
}

/**
 * Thrown by a task that wants to wait. The worker frees its slot and the job is
 * delivered again after the wait, with ctx.resumed set. The wait is a timestamp
 * in the database, so it survives restarts and holds nothing in memory.
 */
export class SuspendTask extends Error {
  constructor(public readonly ms: number) {
    super(`Suspended for ${ms} ms`);
    this.name = 'SuspendTask';
  }
}

/**
 * Custom error class for task execution failures
 */
export class TaskExecutionError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly taskName: string,
    message: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = 'TaskExecutionError';
  }
}
