import { RunSummary } from '../runs/run.types';
import { Admission } from './admission';
import { InFlightCount, newStepRun, StepRun } from './step-run';
import { explainWaiting, WAIT_CODES } from './waiting';

const limits = { runWindow: 16, taskLimits: {} as Record<string, number> };

const run = (steps: { id: string; dependsOn?: string[] }[], more: Partial<RunSummary> = {}): RunSummary => ({
  id: 'r',
  name: 'wf',
  status: 'RUNNING',
  startedAt: new Date(),
  definition: { name: 'wf', steps: steps.map(step => ({ task: 't', dependsOn: [], ...step })) },
  execution: 'queue',
  steps: steps.map(step => ({ id: step.id, task: 't', status: 'PENDING' })),
  lastSeq: 1,
  ...more,
});

const row = (stepId: string, status: StepRun['status'], more: Partial<StepRun> = {}): StepRun => newStepRun({ runId: 'r', stepId, task: 't', workflow: 'wf', status, ...more });
const inFlight = (count: number, more: Partial<InFlightCount> = {}): InFlightCount => ({ runId: 'r', stepId: 'busy', task: 't', workflow: 'wf', count, ...more });
const explain = (summary: RunSummary, rows: StepRun[], counts: InFlightCount[] = [], options = limits) => explainWaiting(summary, rows, new Admission(counts, options));

describe('Admission', () => {
  const pending = (more: Partial<StepRun> = {}) => row('a', 'PENDING', more);

  it('lets a row in while every limit has room, and counts it once it is in', () => {
    const admission = new Admission([], { runWindow: 2, taskLimits: {} });

    expect(admission.blocker(pending())).toBeNull();
    admission.admit(pending());
    expect(admission.blocker(pending())).toBeNull();
    admission.admit(pending());

    expect(admission.blocker(pending())).toEqual({ code: 'run_window', limit: 2 });
    // Another run has its own window
    expect(admission.blocker(pending({ runId: 'other' }))).toBeNull();
  });

  it('names the limit that is full, the most specific first', () => {
    const counts = [inFlight(3, { stepId: 'a' })];
    const admission = new Admission(counts, { runWindow: 3, taskLimits: { t: 3 } });

    expect(admission.blocker(pending({ stepLimit: 3, workflowLimit: 3 }))).toEqual({ code: 'step_limit', limit: 3 });
    expect(admission.blocker(pending({ stepLimit: 4, workflowLimit: 3 }))).toEqual({ code: 'workflow_limit', limit: 3 });
    expect(admission.blocker(pending({ stepLimit: 4, workflowLimit: 4 }))).toEqual({ code: 'task_limit', limit: 3 });
    expect(admission.blocker(pending({ task: 'other' }))).toEqual({ code: 'run_window', limit: 3 });
  });

  it('counts a task and a workflow across runs, and a step only within its run', () => {
    const admission = new Admission([inFlight(2, { runId: 'elsewhere', stepId: 'a' })], { runWindow: 16, taskLimits: { t: 2 } });

    expect(admission.blocker(pending({ stepLimit: 2, workflowLimit: 5 }))).toEqual({ code: 'task_limit', limit: 2 });
    expect(admission.blocker(pending({ task: 'free', workflowLimit: 2 }))).toEqual({ code: 'workflow_limit', limit: 2 });
    expect(admission.blocker(pending({ task: 'free', stepLimit: 2 }))).toBeNull();
    expect(admission.blocker(pending({ task: 'free', workflow: undefined, workflowLimit: undefined }))).toBeNull();
  });
});

describe('explainWaiting', () => {
  it('names the unfinished steps a step depends on, and says when only the scheduler is in the way', () => {
    const summary = run([{ id: 'a' }, { id: 'b' }, { id: 'c', dependsOn: ['a', 'b'] }, { id: 'd', dependsOn: ['a'] }, { id: 'e', dependsOn: ['c'] }]);

    const waiting = explain(summary, [row('a', 'SUCCEEDED'), row('b', 'RUNNING')]);

    expect(waiting).toEqual({
      c: { code: 'dependency', message: 'Waiting on step "b"' },
      d: { code: 'scheduler', message: 'Its dependencies have finished; the scheduler plans it on its next pass' },
      e: { code: 'dependency', message: 'Waiting on step "c"' },
    });
    expect(explain(run([{ id: 'a' }, { id: 'b' }, { id: 'c', dependsOn: ['a', 'b'] }]), [row('a', 'PENDING')]).c.message).toBe('Waiting on steps "a", "b"');
  });

  it('says nothing about steps that are running or have finished', () => {
    const summary = run([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]);

    expect(explain(summary, [row('a', 'RUNNING'), row('b', 'SUCCEEDED'), row('c', 'FAILED'), row('d', 'SKIPPED')])).toEqual({});
  });

  it('names the limit that keeps a pending step out of the queue', () => {
    const summary = run([{ id: 'a' }]);
    const pending = (more: Partial<StepRun> = {}) => [row('a', 'PENDING', more)];

    expect(explain(summary, pending())).toEqual({ a: { code: 'scheduler', message: 'Ready; the scheduler queues it on its next pass' } });
    expect(explain(summary, pending({ stepLimit: 2 }), [inFlight(2, { stepId: 'a' })]).a).toEqual({ code: 'step_limit', message: "The step's concurrency limit of 2 is reached" });
    expect(explain(summary, pending({ workflowLimit: 1 }), [inFlight(1, { runId: 'other' })]).a).toEqual({
      code: 'workflow_limit',
      message: "The workflow's concurrency limit of 1 is reached, counting all its runs",
    });
    expect(explain(summary, pending(), [inFlight(4, { runId: 'other' })], { runWindow: 16, taskLimits: { t: 4 } }).a).toEqual({
      code: 'task_limit',
      message: 'The limit of 4 for task "t" is reached, counting all runs',
    });
    expect(explain(summary, pending(), [inFlight(16)]).a).toEqual({ code: 'run_window', message: 'The run already has 16 steps in flight, the most one run may have' });
  });

  it('says a queued step is waiting for a worker', () => {
    expect(explain(run([{ id: 'a' }]), [row('a', 'QUEUED')]).a.code).toBe('no_worker');
  });

  it('tells the three kinds of stored wait apart, with when each ends', () => {
    const until = new Date(Date.now() + 60_000);
    const summary = run([{ id: 'retry' }, { id: 'limited' }, { id: 'delay' }]);
    const failures = [{ attempt: 1, error: 'x', at: new Date() }, { attempt: 2, error: 'x', at: new Date() }];

    const waiting = explain(summary, [
      row('retry', 'WAITING', { waitReason: 'retry_backoff', notBefore: until, failures }),
      row('limited', 'WAITING', { waitReason: 'rate_limit', notBefore: until }),
      row('delay', 'WAITING', { waitReason: 'task_wait', notBefore: until, resumed: true }),
    ]);

    expect(waiting).toEqual({
      retry: { code: 'retry_backoff', message: 'Attempt 2 failed; backing off before attempt 3', until },
      limited: { code: 'rate_limit', message: "Its connection's rate limit is reached", until },
      delay: { code: 'task_wait', message: 'The task asked to wait', until },
    });
  });

  it('works out the kind of wait for rows stored before the reason was', () => {
    const summary = run([{ id: 'retry' }, { id: 'limited' }, { id: 'delay' }]);

    const waiting = explain(summary, [
      row('retry', 'WAITING', { failures: [{ attempt: 1, error: 'x', at: new Date() }], resumed: false }),
      row('limited', 'WAITING', {}),
      row('delay', 'WAITING', { resumed: true }),
    ]);

    expect(Object.fromEntries(Object.entries(waiting).map(([id, wait]) => [id, wait.code]))).toEqual({ retry: 'retry_backoff', limited: 'rate_limit', delay: 'task_wait' });
    expect(waiting.delay.until).toBeUndefined();
  });

  it('says a paused step is waiting for a person, and why', () => {
    const paused = row('a', 'PAUSED', { pause: { reason: 'outcome_unknown', error: 'Outcome unknown: the step timed out after 20 ms', at: new Date() } });

    expect(explain(run([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }], { status: 'PAUSED' }), [paused])).toEqual({
      a: { code: 'paused', message: 'Waiting for a person: Outcome unknown: the step timed out after 20 ms' },
      b: { code: 'dependency', message: 'Waiting on step "a"' },
    });
    expect(explain(run([{ id: 'a' }]), [row('a', 'PAUSED')]).a.message).toBe('Waiting for a person: the step is paused');
  });

  it('sums up the items of a forEach step under the commonest reason', () => {
    const summary = run([{ id: 'each' }]);
    const soon = new Date(Date.now() + 5_000);
    const later = new Date(Date.now() + 50_000);
    const item = (index: number, status: StepRun['status'], more: Partial<StepRun> = {}) => row('each', status, { index, stepLimit: 2, ...more });
    const rows = [
      row('each', 'RUNNING', { fanOut: true }),
      item(0, 'SUCCEEDED'),
      item(1, 'RUNNING'),
      item(2, 'WAITING', { waitReason: 'retry_backoff', notBefore: later, failures: [{ attempt: 1, error: 'x', at: new Date() }] }),
      item(3, 'PENDING'),
      item(4, 'PENDING'),
      item(5, 'PENDING'),
      item(6, 'WAITING', { waitReason: 'retry_backoff', notBefore: soon, failures: [{ attempt: 1, error: 'x', at: new Date() }] }),
    ];

    expect(explain(summary, rows, [inFlight(2, { stepId: 'each' })]).each).toEqual({
      code: 'step_limit',
      message: "1 of 7 items done, 1 running, 3 held by the step's concurrency limit, 2 backing off before a retry",
    });
    // With the limit out of the way, the retries are what is left, and the first of them to end is when
    const backingOff = rows.filter(each => each.status !== 'PENDING');
    expect(explain(summary, backingOff, []).each).toEqual({ code: 'retry_backoff', message: '1 of 4 items done, 1 running, 2 backing off before a retry', until: soon });
  });

  it('says nothing about a forEach step whose items are all running or done', () => {
    const rows = [row('each', 'RUNNING', { fanOut: true }), row('each', 'RUNNING', { index: 0 }), row('each', 'SUCCEEDED', { index: 1 })];

    expect(explain(run([{ id: 'each' }]), rows)).toEqual({});
  });

  it('leaves rows that undo a step out of it', () => {
    const rows = [row('a', 'SUCCEEDED'), row('a', 'QUEUED', { id: 'r:a:compensate', compensation: true }), row('b', 'RUNNING')];

    expect(explain(run([{ id: 'a' }, { id: 'b' }]), rows)).toEqual({});
  });

  it('says every step of a queued run is waiting for another run, naming it once known', () => {
    const queued = run([{ id: 'a' }, { id: 'b' }], { status: 'QUEUED', exclusive: { slot: 'wf', onOverlap: 'queue' } });
    queued.steps[0].status = 'SUCCEEDED';

    expect(explain(queued, [])).toEqual({ b: { code: 'run_blocked', message: 'The run is waiting for its turn; only one run of this workflow goes at a time' } });
    expect(explain({ ...queued, blockedBy: 'abc' }, []).b.message).toBe('The run is waiting for run abc of this workflow to end');
  });

  it('explains nothing once a run has ended or is winding down', () => {
    const rows = [row('a', 'PENDING')];
    for (const status of ['SUCCEEDED', 'FAILED', 'CANCELLING', 'COMPENSATING', 'CANCELLED', 'SKIPPED'] as const) {
      expect(explain(run([{ id: 'a' }], { status }), rows)).toEqual({});
    }
  });

  it('only ever gives a code from the published list', () => {
    const summary = run([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }, { id: 'c' }, { id: 'd' }, { id: 'e' }]);
    const codes = Object.values(explain(summary, [row('a', 'QUEUED'), row('c', 'PENDING'), row('d', 'PAUSED'), row('e', 'WAITING')])).map(wait => wait.code);

    expect(codes).toHaveLength(5);
    expect(codes.every(code => (WAIT_CODES as readonly string[]).includes(code))).toBe(true);
  });
});
