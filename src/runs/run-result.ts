import { RunEvent, RunStatus, RunSummary, WorkflowRef } from './run.types';

export interface StepOutcome {
  status: 'pending' | 'running' | 'paused' | 'succeeded' | 'failed' | 'dead_lettered' | 'skipped' | 'cancelled';
  output?: unknown;
  iterations?: number;
  reason?: string;
  error?: string;
  /** Failed attempts that were retried */
  retries?: number;
  compensation?: string;
  compensationError?: string;
  /** Why the step is waiting for a person */
  pause?: { reason: string; error: string };
  /** forEach steps: the items waiting for a person */
  pausedItems?: number[];
  /** A failure the run cannot be retried past */
  final?: boolean;
  outcomeUnknown?: boolean;
}

/** A run as its caller wants to read it: status plus what each step produced */
export interface RunResult {
  runId: string;
  status: RunStatus;
  workflow?: WorkflowRef;
  failedStepId?: string;
  error?: string;
  /** The run this one is waiting for, or gave way to */
  blockedBy?: string;
  steps: Record<string, StepOutcome>;
}

const TERMINAL: RunStatus[] = ['SUCCEEDED', 'FAILED', 'ABANDONED', 'COMPENSATED', 'COMPENSATION_FAILED', 'CANCELLED', 'SKIPPED'];

export const isTerminal = (status: RunStatus): boolean => TERMINAL.includes(status);

/**
 * Builds a run's result from its summary, the outputs in its timeline, and the
 * step rows' outputs, which are complete where the timeline only keeps a preview
 */
export function toRunResult(run: RunSummary, events: RunEvent[], rowOutputs: Record<string, unknown> = {}): RunResult {
  const outputs = new Map(events.filter(e => e.type === 'StepSucceeded').map(e => [e.data.stepId, e.data.output]));
  for (const [stepId, output] of Object.entries(rowOutputs)) {
    if (output !== undefined) outputs.set(stepId, output);
  }
  const steps = run.steps.map(step => {
    const outcome: StepOutcome = { status: step.status.toLowerCase() as StepOutcome['status'] };
    if (step.status === 'SUCCEEDED' && outputs.get(step.id) !== undefined) outcome.output = outputs.get(step.id);
    if (step.iterations !== undefined) outcome.iterations = step.iterations;
    if (step.reason) outcome.reason = step.reason;
    if (step.error) outcome.error = step.error;
    if (step.retries) outcome.retries = step.retries;
    if (step.compensation) outcome.compensation = step.compensation.toLowerCase();
    if (step.compensationError) outcome.compensationError = step.compensationError;
    if (step.pause) outcome.pause = step.pause;
    if (step.pausedItems?.length) outcome.pausedItems = step.pausedItems;
    if (step.final) outcome.final = true;
    if (step.outcomeUnknown) outcome.outcomeUnknown = true;
    return [step.id, outcome];
  });
  return {
    runId: run.id,
    status: run.status,
    ...(run.workflow ? { workflow: run.workflow } : {}),
    ...(run.failedStepId ? { failedStepId: run.failedStepId } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.blockedBy ? { blockedBy: run.blockedBy } : {}),
    steps: Object.fromEntries(steps),
  };
}
