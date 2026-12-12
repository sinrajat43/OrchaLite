import { RunSummary } from '../runs/run.types';
import { Admission, LimitCode } from './admission';
import { isFinished, StepRun } from './step-run';

/**
 * Why a step is not running. The codes are part of the API and stay as they
 * are; the messages are for people and can change.
 * - dependency: an earlier step has not finished
 * - scheduler: nothing is in its way; the scheduler acts on it on its next pass
 * - step_limit, workflow_limit, task_limit, run_window: a concurrency limit is full
 * - no_worker: queued, and no worker has taken it yet
 * - retry_backoff, rate_limit, task_wait: it gave up its worker until a set time
 * - paused: it is waiting for a person
 * - run_blocked: its run is waiting for another run of the same workflow
 */
export const WAIT_CODES = [
  'dependency', 'scheduler', 'step_limit', 'workflow_limit', 'task_limit', 'run_window', 'no_worker', 'retry_backoff', 'rate_limit', 'task_wait', 'paused', 'run_blocked',
] as const;
export type WaitCode = (typeof WAIT_CODES)[number];

export interface Waiting {
  code: WaitCode;
  message: string;
  /** When the wait ends, where that is known */
  until?: Date;
}

/** Runs whose steps can be waiting for something; in any other status nothing more will happen, or the run is winding down */
export const EXPLAINED_RUN_STATUSES = ['RUNNING', 'PAUSED', 'QUEUED'];

const LIMIT_MESSAGE: Record<LimitCode, (limit: number, row: StepRun) => string> = {
  step_limit: limit => `The step's concurrency limit of ${limit} is reached`,
  workflow_limit: limit => `The workflow's concurrency limit of ${limit} is reached, counting all its runs`,
  task_limit: (limit, row) => `The limit of ${limit} for task "${row.task}" is reached, counting all runs`,
  run_window: limit => `The run already has ${limit} steps in flight, the most one run may have`,
};

/** How a group of forEach items in one state reads in a sentence */
const ITEMS_PHRASE: Record<WaitCode, string> = {
  dependency: 'waiting on an earlier step',
  scheduler: 'about to be queued',
  step_limit: "held by the step's concurrency limit",
  workflow_limit: "held by the workflow's concurrency limit",
  task_limit: "held by the task's limit",
  run_window: "held by the run's window",
  no_worker: 'queued for a worker',
  retry_backoff: 'backing off before a retry',
  rate_limit: 'held by a rate limit',
  task_wait: 'in a wait the task asked for',
  paused: 'paused for a person',
  run_blocked: 'waiting for another run',
};

const quoted = (ids: string[]) => ids.map(id => `"${id}"`).join(', ');

/** What one row is waiting for, or null if it is running */
function ofRow(row: StepRun, admission: Admission): Waiting | null {
  const until = row.notBefore ? { until: new Date(row.notBefore) } : {};
  switch (row.status) {
    case 'PENDING': {
      const blocker = admission.blocker(row);
      if (!blocker) return { code: 'scheduler', message: 'Ready; the scheduler queues it on its next pass' };
      return { code: blocker.code, message: LIMIT_MESSAGE[blocker.code](blocker.limit, row) };
    }
    case 'QUEUED':
      return { code: 'no_worker', message: 'Queued; no worker has taken it yet, because they are all busy or none is running' };
    case 'WAITING': {
      // Rows that started waiting before the reason was stored are told apart by what else they carry
      const reason = row.waitReason ?? (row.resumed ? 'task_wait' : row.failures?.length ? 'retry_backoff' : 'rate_limit');
      const message = {
        retry_backoff: `Attempt ${row.failures?.length ?? 1} failed; backing off before attempt ${(row.failures?.length ?? 1) + 1}`,
        rate_limit: "Its connection's rate limit is reached",
        task_wait: 'The task asked to wait',
      }[reason];
      return { code: reason, message, ...until };
    }
    case 'PAUSED':
      return { code: 'paused', message: `Waiting for a person: ${row.pause?.error ?? 'the step is paused'}` };
    default:
      return null;
  }
}

/** A forEach step: what its unfinished items are waiting for, under the commonest reason */
function ofFanOut(items: StepRun[], admission: Admission): Waiting | null {
  const left = items.filter(item => !isFinished(item));
  const waits = left.map(item => ofRow(item, admission)).filter(Boolean);
  if (!waits.length) return null;

  const groups = new Map<WaitCode, Waiting[]>();
  for (const wait of waits) groups.set(wait.code, [...(groups.get(wait.code) ?? []), wait]);
  const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const [code, commonest] = ranked[0];

  const running = left.length - waits.length;
  const parts = [`${items.length - left.length} of ${items.length} items done`, `${running} running`, ...ranked.map(([each, group]) => `${group.length} ${ITEMS_PHRASE[each]}`)];
  const untils = commonest.map(wait => wait.until?.getTime()).filter(time => time !== undefined);
  return { code, message: parts.join(', '), ...(untils.length ? { until: new Date(Math.min(...untils)) } : {}) };
}

/**
 * Says, for each step of an unfinished run that is not running, what it is
 * waiting for. Nothing is stored for this beyond a WAITING row's reason: it is
 * worked out from the rows and the limits as they are now, so it is a
 * momentary answer and keeps no history.
 * @param rows - The run's rows, as listStepRuns gives them
 * @returns waiting reasons by step id
 */
export function explainWaiting(run: RunSummary, rows: StepRun[], admission: Admission): Record<string, Waiting> {
  const waiting: Record<string, Waiting> = {};
  if (!EXPLAINED_RUN_STATUSES.includes(run.status)) return waiting;

  if (run.status === 'QUEUED') {
    const message = run.blockedBy
      ? `The run is waiting for run ${run.blockedBy} of this workflow to end`
      : 'The run is waiting for its turn; only one run of this workflow goes at a time';
    for (const step of run.steps) {
      if (step.status !== 'SUCCEEDED') waiting[step.id] = { code: 'run_blocked', message };
    }
    return waiting;
  }

  const stepRows = rows.filter(row => !row.compensation);
  const mine = new Map(stepRows.filter(row => row.index === undefined || row.index === null).map(row => [row.stepId, row]));
  for (const step of run.definition.steps as { id: string; dependsOn?: string[] }[]) {
    const row = mine.get(step.id);
    let wait: Waiting | null;
    if (!row) {
      const unfinished = (step.dependsOn ?? []).filter(dep => !mine.get(dep) || !isFinished(mine.get(dep)));
      wait = unfinished.length
        ? { code: 'dependency', message: `Waiting on step${unfinished.length > 1 ? 's' : ''} ${quoted(unfinished)}` }
        : { code: 'scheduler', message: 'Its dependencies have finished; the scheduler plans it on its next pass' };
    } else if (isFinished(row)) {
      wait = null;
    } else if (row.fanOut) {
      wait = ofFanOut(stepRows.filter(item => item.stepId === step.id && item !== row), admission);
    } else {
      wait = ofRow(row, admission);
    }
    if (wait) waiting[step.id] = wait;
  }
  return waiting;
}
