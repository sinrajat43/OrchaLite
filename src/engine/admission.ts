import { EngineOptions } from './engine-options';
import { InFlightCount, StepRun } from './step-run';

export type LimitCode = 'step_limit' | 'workflow_limit' | 'task_limit' | 'run_window';

/** A limit that is full, keeping a pending row out of the queue */
export interface Blocker {
  code: LimitCode;
  limit: number;
}

type Counted = Pick<StepRun, 'runId' | 'stepId' | 'task' | 'workflow'>;

/**
 * Counts the work in flight and says which limit, if any, keeps a pending row
 * out of the queue. The scheduler admits rows with it, and the API explains
 * with it why a row has not been admitted, so the two cannot drift apart.
 */
export class Admission {
  private readonly byRun = new Map<string, number>();
  private readonly byStep = new Map<string, number>();
  private readonly byTask = new Map<string, number>();
  private readonly byWorkflow = new Map<string, number>();

  constructor(inFlight: InFlightCount[], private readonly limits: Pick<EngineOptions, 'runWindow' | 'taskLimits'>) {
    inFlight.forEach(group => this.count(group, group.count));
  }

  /** The first limit the row would break, most specific first; null if it fits */
  blocker(row: Pick<StepRun, 'runId' | 'stepId' | 'task' | 'workflow' | 'stepLimit' | 'workflowLimit'>): Blocker | null {
    const { runWindow, taskLimits } = this.limits;
    const full = (map: Map<string, number>, key: string, limit: number | undefined) => limit !== undefined && (map.get(key) ?? 0) >= limit;

    if (full(this.byStep, `${row.runId}:${row.stepId}`, row.stepLimit)) return { code: 'step_limit', limit: row.stepLimit };
    if (full(this.byWorkflow, row.workflow, row.workflowLimit)) return { code: 'workflow_limit', limit: row.workflowLimit };
    if (full(this.byTask, row.task, taskLimits[row.task])) return { code: 'task_limit', limit: taskLimits[row.task] };
    if (full(this.byRun, row.runId, runWindow)) return { code: 'run_window', limit: runWindow };
    return null;
  }

  /** Counts a row as in flight, once it has been let in */
  admit(row: Counted): void {
    this.count(row, 1);
  }

  private count(row: Counted, n: number): void {
    const add = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + n);
    add(this.byRun, row.runId);
    add(this.byStep, `${row.runId}:${row.stepId}`);
    add(this.byTask, row.task);
    if (row.workflow) add(this.byWorkflow, row.workflow);
  }
}
