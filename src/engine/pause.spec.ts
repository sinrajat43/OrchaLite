import { Logger } from '@nestjs/common';
import { Type } from '@sinclair/typebox';
import { validateWorkflow, WorkflowDefinition, WorkflowDefinitionError, WorkflowStep } from '../orchestrator/workflow-definition';
import { InMemoryRunStore } from '../runs/in-memory-run-store';
import { replay } from '../runs/run-projection';
import { appendRunEvent } from '../runs/run-recorder';
import { RunStatus } from '../runs/run.types';
import { HttpRequestTask } from '../tasks/http-request.task';
import { Task, TaskContext } from '../tasks/task.interface';
import { fakeTask, silentLogger } from '../testing/task-context';
import { until } from '../testing/wait';
import { StepActionsService } from '../workflows/step-actions.service';
import { EngineSignals } from './engine-signals';
import { InMemoryStepQueue } from './in-memory-step-queue';
import { InMemoryRateLimiter } from './rate-limiter';
import { Scheduler } from './scheduler';
import { Worker } from './worker';

const step = (id: string, task: string, dependsOn: string[] = [], more: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, task, dependsOn, ...more });
const workflow = (...steps: WorkflowStep[]): WorkflowDefinition => ({ name: 'test', steps });

const never = () => new Promise<never>(() => undefined);

/** The real scheduler and worker in memory, left running so a test can act on a paused step */
class Engine {
  readonly store = new InMemoryRunStore();
  readonly queue = new InMemoryStepQueue();
  readonly signals = new EngineSignals();
  readonly actions: StepActionsService;
  private readonly scheduler: Scheduler;
  private worker: Worker;

  constructor(private readonly tasks: Map<string, Task>, private readonly workerOptions: { leaseMs?: number; shutdownGraceMs?: number; workerSlots?: number } = {}) {
    this.scheduler = new Scheduler({ store: this.store, queue: this.queue, tasks, signals: this.signals, options: { schedulerIntervalMs: 5, runWindow: 16, taskLimits: {} } });
    this.actions = new StepActionsService(tasks as any, this.signals, this.store);
    this.scheduler.start();
    this.startWorker();
  }

  startWorker(): void {
    this.worker = new Worker({
      store: this.store,
      queue: this.queue,
      tasks: this.tasks,
      signals: this.signals,
      connections: { get: async () => null },
      limiter: new InMemoryRateLimiter(),
      createLogger: () => silentLogger,
      options: { leaseMs: 5000, workerSlots: 4, workerPollMs: 2, defaultStepTimeoutMs: 30_000, maxLostDeliveries: 5, shutdownGraceMs: 20, ...this.workerOptions },
    });
    this.worker.start();
  }

  stopWorker(): Promise<void> {
    return this.worker.stop();
  }

  async start(definition: WorkflowDefinition, runId = 'r'): Promise<string> {
    validateWorkflow(definition, this.tasks);
    await appendRunEvent(this.store, runId, 'RunStarted', { definition, input: {}, execution: 'queue' });
    this.signals.runChanged(runId);
    return runId;
  }

  run(status: RunStatus, runId = 'r') {
    return until(() => this.store.getRun(runId), run => run?.status === status, `run ${runId} to be ${status}`, 10_000);
  }

  async types(runId = 'r'): Promise<string[]> {
    return (await this.store.getEvents(runId)).map(event => [event.type, event.data.stepId, event.data.index].filter(part => part !== undefined).join(' '));
  }

  async stop(): Promise<void> {
    await this.worker.stop();
    await this.scheduler.stop();
  }
}

describe('failure routing and paused steps', () => {
  let engine: Engine;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await engine?.stop();
    engine = undefined;
    jest.restoreAllMocks();
  });

  /** Hangs on its first call, as a request whose answer never arrives, then echoes its params and key */
  const hangsOnce = () => {
    const calls: { params: any; key: string }[] = [];
    const task = fakeTask(async ({ params, idempotencyKey }: TaskContext<any>) => {
      calls.push({ params, key: idempotencyKey });
      if (calls.length === 1) return never();
      return { got: params, key: idempotencyKey };
    });
    return { calls, task };
  };

  describe('settings', () => {
    const tasks = new Map<string, Task>([
      ['plain', fakeTask(async () => 1)],
      ['safe', { ...fakeTask(async () => 1), onInterrupted: 'rerun' }],
      ['http.request', new HttpRequestTask()],
    ]);
    const compiled = (...steps: WorkflowStep[]) => validateWorkflow(workflow(...steps), tasks).steps.map(({ onInterrupted, onFailure }) => ({ onInterrupted, onFailure }));

    it('pauses an interrupted step unless its task or the step says otherwise, and fails a failed one', () => {
      expect(compiled(step('a', 'plain'), step('b', 'safe'), step('c', 'safe', [], { onInterrupted: 'final', onFailure: 'pause' }))).toEqual([
        { onInterrupted: 'pause', onFailure: 'fail' },
        { onInterrupted: 'rerun', onFailure: 'fail' },
        { onInterrupted: 'final', onFailure: 'pause' },
      ]);
    });

    it('lets http.request repeat a read but not a write, going by the method as written', () => {
      const request = (id: string, method?: string, more: Partial<WorkflowStep> = {}) => step(id, 'http.request', [], { params: { url: 'http://x.test', ...(method ? { method } : {}) }, ...more });
      expect(compiled(request('a'), request('b', 'HEAD'), request('c', 'POST'), request('d', 'DELETE', { onInterrupted: 'rerun' })).map(s => s.onInterrupted)).toEqual([
        'rerun',
        'rerun',
        'pause',
        'rerun',
      ]);
    });

    it('rejects a setting it does not know', () => {
      const bad = () => validateWorkflow(workflow(step('a', 'plain', [], { onInterrupted: 'retry' as any, onFailure: 'rerun' as any })), tasks);
      expect(bad).toThrow(WorkflowDefinitionError);
      expect(bad).toThrow(/onInterrupted must be one of rerun, pause, fail, final.*onFailure must be one of fail, pause, final/);
    });
  });

  describe('a step that times out', () => {
    it('is paused, and the run waits for a person once nothing else can move', async () => {
      const { task, calls } = hangsOnce();
      const order: string[] = [];
      const other = fakeTask(async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
        order.push('other');
        return 'done';
      });
      engine = new Engine(new Map([['t', task], ['other', other]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { n: 1 } }), step('b', 'other'), step('c', 'other', ['a'])));

      const run = await engine.run('PAUSED');

      // The other branch finished first; what depends on the paused step has not started
      expect(order).toEqual(['other']);
      expect(run.pausedOn).toEqual(['r:a']);
      expect(run.steps).toMatchObject([
        { id: 'a', status: 'PAUSED', pause: { reason: 'outcome_unknown', error: 'Outcome unknown: the step timed out after 20 ms' } },
        { id: 'b', status: 'SUCCEEDED' },
        { id: 'c', status: 'PENDING' },
      ]);
      expect(run.endedAt).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(await engine.store.countPausedSteps()).toBe(1);
      // It holds no slot and no job while it waits
      expect(await engine.store.countInFlight()).toEqual([]);
      expect(await engine.queue.depth()).toEqual({ ready: 0, delayed: 0, leased: 0 });
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);

      expect(await engine.actions.listPaused(10, 'r')).toEqual([
        { runId: 'r', workflow: 'test', stepId: 'a', task: 't', reason: 'outcome_unknown', error: run.steps[0].pause.error, pausedAt: expect.anything(), params: { n: 1 }, idempotencyKey: 'r:a' },
      ]);
      expect(await engine.actions.listPaused(10)).toHaveLength(1);
    });

    it('runs again with the same key when rerun as it is', async () => {
      const { task, calls } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { n: 1 } }), step('b', 't', ['a'], { params: { from: '{{ steps.a.output.got.n }}' } })));
      await engine.run('PAUSED');

      const acted = await engine.actions.rerun('r', 'a');

      expect(acted).toEqual({ runId: 'r', stepId: 'a', action: 'rerun', edited: false, idempotencyKey: 'r:a' });
      const run = await engine.run('SUCCEEDED');
      expect(calls.map(call => call.key)).toEqual(['r:a', 'r:a', 'r:b']);
      expect(calls[2].params).toEqual({ from: 1 });
      expect(await engine.types()).toEqual([
        'RunStarted',
        'StepStarted a',
        'StepPaused a',
        'RunPaused',
        'StepResolved a',
        'RunResumed',
        'StepResumed a',
        'StepSucceeded a',
        'StepStarted b',
        'StepSucceeded b',
        'RunSucceeded',
      ]);
      expect(run.steps[0].pause).toBeUndefined();
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('gets a new key when rerun with changed params, and says why that matters', async () => {
      const { task, calls } = hangsOnce();
      const typed: Task = { ...task, paramsSchema: Type.Object({ n: Type.Integer(), note: Type.Optional(Type.String({ default: 'none' })) }, { additionalProperties: false }) };
      engine = new Engine(new Map([['t', typed]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { n: 1 } })));
      await engine.run('PAUSED');

      await expect(engine.actions.rerun('r', 'a', undefined, { n: 'two' })).rejects.toMatchObject({ response: { message: 'Invalid params', errors: ['params.n must be integer'] } });
      expect((await engine.store.getStepRun('r:a')).status).toBe('PAUSED');

      const acted = await engine.actions.rerun('r', 'a', undefined, { n: 2 });

      expect(acted).toMatchObject({ action: 'rerun', edited: true, idempotencyKey: 'r:a:v2', warning: expect.stringContaining('new idempotency key') });
      await engine.run('SUCCEEDED');
      expect(calls[1]).toEqual({ params: { n: 2, note: 'none' }, key: 'r:a:v2' });
      const resolved = (await engine.store.getEvents('r')).find(event => event.type === 'StepResolved');
      expect(resolved.data).toEqual({ stepId: 'a', action: 'rerun', edited: true, params: { old: { n: 1 }, new: { n: 2, note: 'none' } } });
    });

    it('keeps its key when the params given are the ones it already had', async () => {
      const { task, calls } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { n: 1, deep: { x: 1, y: 2 } } })));
      await engine.run('PAUSED');

      const acted = await engine.actions.rerun('r', 'a', undefined, { deep: { y: 2, x: 1 }, n: 1 });

      expect(acted).toMatchObject({ edited: false, idempotencyKey: 'r:a' });
      expect(acted.warning).toBeUndefined();
      await engine.run('SUCCEEDED');
      expect(calls.map(call => call.key)).toEqual(['r:a', 'r:a']);
    });

    it('can be paused again by the rerun, with its tries starting over', async () => {
      const calls: number[] = [];
      const task = fakeTask(async ({ attempt }) => {
        calls.push(attempt);
        return calls.length < 3 ? never() : 'third time';
      });
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20 })));
      await engine.run('PAUSED');

      await engine.actions.rerun('r', 'a');
      await until(async () => calls.length, count => count === 2, 'the second call');
      await engine.run('PAUSED');
      await engine.actions.rerun('r', 'a');

      const run = await engine.run('SUCCEEDED');
      expect(calls).toEqual([1, 1, 1]);
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('ends as succeeded with the output an operator gives, which later steps read', async () => {
      const { task, calls } = hangsOnce();
      const typed: Task = { ...task, outputSchema: Type.Object({ got: Type.Object({ n: Type.Integer() }) }) };
      engine = new Engine(new Map([['t', typed], ['echo', fakeTask(async ({ params }) => params)]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { n: 1 } }), step('b', 'echo', ['a'], { params: { from: '{{ steps.a.output.got.n }}' } })));
      await engine.run('PAUSED');

      await expect(engine.actions.markSucceeded('r', 'a', undefined, undefined)).rejects.toMatchObject({ status: 400 });
      await expect(engine.actions.markSucceeded('r', 'a', undefined, { got: 7 })).rejects.toMatchObject({
        response: { message: 'Invalid output for task "t"', errors: ['output.got must be object'] },
      });

      expect(await engine.actions.markSucceeded('r', 'a', undefined, { got: { n: 7 } })).toEqual({ runId: 'r', stepId: 'a', action: 'mark_succeeded' });

      const run = await engine.run('SUCCEEDED');
      expect(calls).toHaveLength(1);
      expect(await engine.store.getStepOutputs('r')).toEqual({ a: { got: { n: 7 } }, b: { from: 7 } });
      expect(await engine.types()).toEqual(expect.arrayContaining(['StepResolved a', 'RunResumed', 'StepSucceeded a']));
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('fails the run when marked as failed, undoing earlier steps but not itself', async () => {
      const { task } = hangsOnce();
      const undone: string[] = [];
      const tasks = new Map<string, Task>([
        ['t', task],
        ['do', fakeTask(async () => 'reserved')],
        ['undo', fakeTask(async ({ params }: TaskContext<{ of: string }>) => void undone.push(params.of))],
      ]);
      engine = new Engine(tasks);
      await engine.start(
        workflow(
          step('reserve', 'do', [], { compensate: { task: 'undo', params: { of: 'reserve' } } }),
          step('charge', 't', ['reserve'], { timeoutMs: 20, compensate: { task: 'undo', params: { of: 'charge' } } }),
          step('ship', 'do', ['charge'])
        )
      );
      await engine.run('PAUSED');

      await engine.actions.markFailed('r', 'charge', undefined, 'the bank shows no charge');

      const run = await engine.run('COMPENSATED');
      expect(run).toMatchObject({ failedStepId: 'charge', error: 'Marked as failed by an operator: the bank shows no charge' });
      expect(run.steps).toMatchObject([{ status: 'SUCCEEDED', compensation: 'SUCCEEDED' }, { status: 'FAILED' }, { status: 'SKIPPED' }]);
      expect(undone).toEqual(['reserve']);
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('keeps the reason it paused for when marked as failed without one', async () => {
      const { task } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20 })));
      await engine.run('PAUSED');

      await engine.actions.markFailed('r', 'a');

      expect((await engine.run('FAILED')).error).toBe('Marked as failed by an operator: Outcome unknown: the step timed out after 20 ms');
    });

    it('fails saying the outcome is unknown when the step asks to fail', async () => {
      const { task } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, onInterrupted: 'fail', retry: { maxAttempts: 3, backoffMs: 1 } })));

      const run = await engine.run('FAILED');

      expect(run.steps[0]).toMatchObject({ status: 'FAILED', error: 'Outcome unknown: the step timed out after 20 ms', outcomeUnknown: true });
      expect(run.steps[0].final).toBeUndefined();
      expect(run.steps[0].retries).toBeUndefined();
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('marks the failure final when the step asks for that', async () => {
      const { task } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, onInterrupted: 'final' })));

      const run = await engine.run('FAILED');

      expect(run.steps[0]).toMatchObject({ status: 'FAILED', outcomeUnknown: true, final: true });
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });
  });

  describe('a step that reports an error', () => {
    const failing = () => {
      let broken = true;
      const attempts: number[] = [];
      const task = fakeTask(async ({ attempt }) => {
        attempts.push(attempt);
        if (broken) throw new Error('refused');
        return 'ok';
      });
      return { task, attempts, fix: () => (broken = false) };
    };

    it('is paused once its tries run out, when the step asks for that, and can be rerun', async () => {
      const { task, attempts, fix } = failing();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { onFailure: 'pause', retry: { maxAttempts: 2, backoffMs: 1 } })));

      const paused = await engine.run('PAUSED');
      expect(paused.steps[0]).toMatchObject({ status: 'PAUSED', retries: 1, pause: { reason: 'failed', error: 'Gave up after 2 attempts: Task execution failed: refused' } });
      expect(await engine.store.listDeadLetters(5)).toEqual([]);

      fix();
      await engine.actions.rerun('r', 'a');

      await engine.run('SUCCEEDED');
      expect(attempts).toEqual([1, 2, 1]);
    });

    it('is final when the step asks for that', async () => {
      const { task } = failing();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { onFailure: 'final' })));

      const run = await engine.run('FAILED');

      expect(run.steps[0]).toMatchObject({ status: 'FAILED', error: 'Task execution failed: refused', final: true });
      expect(run.steps[0].outcomeUnknown).toBeUndefined();
    });
  });

  describe('one item of a forEach step', () => {
    it('is paused and rerun by its index while the other items finish', async () => {
      const seen: number[] = [];
      const task = fakeTask(async ({ params }: TaskContext<{ v: number }>) => {
        seen.push(params.v);
        if (params.v === 2 && seen.filter(v => v === 2).length === 1) return never();
        return params.v * 10;
      });
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('each', 't', [], { forEach: '{{ [1, 2, 3] }}', timeoutMs: 20, params: { v: '{{ item }}' } })));

      const paused = await engine.run('PAUSED');
      expect(paused.pausedOn).toEqual(['r:each:1']);
      expect(paused.steps[0]).toMatchObject({ status: 'RUNNING', pausedItems: [1] });
      expect(await engine.actions.listPaused(10, 'r')).toMatchObject([{ stepId: 'each', index: 1, params: { v: 2 }, idempotencyKey: 'r:each:1' }]);
      await expect(engine.actions.rerun('r', 'each')).rejects.toMatchObject({ status: 409 });

      await engine.actions.rerun('r', 'each', 1);

      const run = await engine.run('SUCCEEDED');
      expect((await engine.store.getStepOutputs('r')).each).toEqual([10, 20, 30]);
      expect(run.steps[0].pausedItems).toBeUndefined();
      expect(await engine.types()).toEqual(expect.arrayContaining(['StepPaused each 1', 'StepResolved each 1', 'StepResumed each 1']));
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('fails the whole step as final when the item does', async () => {
      const task = fakeTask(async ({ params }: TaskContext<{ v: number }>) => (params.v === 2 ? never() : params.v));
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('each', 't', [], { forEach: '{{ [1, 2] }}', timeoutMs: 20, onInterrupted: 'final', params: { v: '{{ item }}' } })));

      const run = await engine.run('FAILED');

      expect(run.steps[0]).toMatchObject({ status: 'FAILED', final: true, outcomeUnknown: true });
    });
  });

  describe('a worker that stops mid-step', () => {
    const takenByADeadWorker = async (definition: WorkflowDefinition) => {
      await engine.store.saveSummary({ id: 'r', name: 'test', status: 'RUNNING', startedAt: new Date(), definition, steps: [{ id: 'a', task: 't', status: 'RUNNING' }], lastSeq: 1, execution: 'queue' }, 0);
      await engine.store.insertStepRuns([{ id: 'r:a', runId: 'r', stepId: 'a', task: 't', status: 'RUNNING', version: 2, fence: 1, startedAt: new Date() }]);
      await engine.queue.enqueue({ id: 'r:a', runId: 'r' });
      engine.signals.jobsAvailable();
    };
    const rowIs = (status: string) => until(() => engine.store.getStepRun('r:a'), row => row.status === status, `the step to be ${status}`, 10_000);

    it('pauses the step when its job comes back, shutting out the worker that had it', async () => {
      const ran = jest.fn(async () => 'again');
      engine = new Engine(new Map([['t', fakeTask(ran)]]));
      await takenByADeadWorker(workflow(step('a', 't')));

      const row = await rowIs('PAUSED');

      expect(ran).not.toHaveBeenCalled();
      expect(row).toMatchObject({ fence: 2, pause: { reason: 'outcome_unknown', error: 'Outcome unknown: the worker running this step stopped before it finished' } });
      // Should the first worker turn out to be alive, its result no longer counts
      expect(await engine.store.updateStepRun('r:a', { fence: 1 }, { status: 'SUCCEEDED' })).toBeNull();
      expect(await engine.queue.depth()).toMatchObject({ ready: 0, leased: 0 });
    });

    it('fails the step instead when it asks for that', async () => {
      engine = new Engine(new Map([['t', fakeTask(async () => 'again')]]));
      await takenByADeadWorker(workflow(step('a', 't', [], { onInterrupted: 'fail' })));

      expect(await rowIs('FAILED')).toMatchObject({ outcomeUnknown: true, error: expect.stringContaining('Outcome unknown'), endedAt: expect.anything() });
    });

    it('runs the step again when it is safe to repeat', async () => {
      engine = new Engine(new Map([['t', fakeTask(async () => 'again')]]));
      await takenByADeadWorker(workflow(step('a', 't', [], { onInterrupted: 'rerun' })));

      expect(await rowIs('SUCCEEDED')).toMatchObject({ output: 'again', fence: 2 });
    });

    it('pauses a step cut short by a shutdown, where a safe one would be handed back', async () => {
      let started: () => void;
      const hasStarted = new Promise<void>(resolve => (started = resolve));
      const task = fakeTask(async () => {
        started();
        return never();
      });
      engine = new Engine(new Map([['t', task]]), { shutdownGraceMs: 5 });
      await engine.start(workflow(step('a', 't')));
      await hasStarted;

      await engine.stopWorker();

      expect(await engine.store.getStepRun('r:a')).toMatchObject({ status: 'PAUSED', pause: { error: 'Outcome unknown: its worker shut down while the step was running' } });
      await engine.run('PAUSED');
    });
  });

  describe('a paused run', () => {
    it('can be cancelled, ending the paused step as cancelled', async () => {
      const { task } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20 }), step('b', 't', ['a'])));
      await engine.run('PAUSED');

      await appendRunEvent(engine.store, 'r', 'RunCancelling', {});
      engine.signals.runChanged('r');

      const run = await engine.run('CANCELLED');
      expect(run.steps).toMatchObject([{ status: 'CANCELLED' }, { status: 'SKIPPED', reason: 'the run was cancelled' }]);
      expect(run.pausedOn).toBeUndefined();
      expect(run.steps[0].pause).toBeUndefined();
      expect(await engine.store.countPausedSteps()).toBe(0);
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });

    it('stays paused until every paused step has been dealt with', async () => {
      const task = fakeTask(async ({ resumed, attempt, params }: TaskContext<{ hang: boolean }>) => (params.hang ? never() : { resumed, attempt }));
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20, params: { hang: true } }), step('b', 't', [], { timeoutMs: 20, params: { hang: true } })));
      const first = await engine.run('PAUSED');
      expect(first.pausedOn).toEqual(['r:a', 'r:b']);

      await engine.actions.markSucceeded('r', 'a', undefined, 1);
      const second = await until(() => engine.store.getRun('r'), run => run.status === 'PAUSED' && run.pausedOn.length === 1, 'the run to wait on the other step');
      expect(second.pausedOn).toEqual(['r:b']);
      expect(second.steps).toMatchObject([{ status: 'SUCCEEDED' }, { status: 'PAUSED' }]);

      await engine.actions.rerun('r', 'b', undefined, { hang: false });
      const run = await engine.run('SUCCEEDED');
      expect(replay(await engine.store.getEvents('r'))).toEqual(run);
    });
  });

  describe('acting on a step', () => {
    it('is refused unless the step is paused, and for a run or step that does not exist', async () => {
      engine = new Engine(new Map([['t', fakeTask(async () => 'ok')]]));
      await engine.start(workflow(step('a', 't')));
      await engine.run('SUCCEEDED');

      await expect(engine.actions.rerun('r', 'a')).rejects.toMatchObject({ status: 409, message: 'Step "a" is not paused' });
      await expect(engine.actions.markSucceeded('r', 'a', undefined, 1)).rejects.toMatchObject({ status: 409 });
      await expect(engine.actions.markFailed('r', 'a', 3)).rejects.toMatchObject({ status: 409, message: 'Step "a" item 3 is not paused' });
      await expect(engine.actions.rerun('r', 'nope')).rejects.toMatchObject({ status: 404 });
      await expect(engine.actions.rerun('missing', 'a')).rejects.toMatchObject({ status: 404 });
      await expect(engine.actions.listPaused(10, 'missing')).rejects.toMatchObject({ status: 404 });
    });

    it('lets only one of two operators act on the same step', async () => {
      const { task } = hangsOnce();
      engine = new Engine(new Map([['t', task]]));
      await engine.start(workflow(step('a', 't', [], { timeoutMs: 20 })));
      await engine.run('PAUSED');

      const results = await Promise.allSettled([engine.actions.markSucceeded('r', 'a', undefined, 'mine'), engine.actions.markFailed('r', 'a')]);

      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('says when the params can no longer be worked out, and takes new ones', async () => {
      const { task, calls } = hangsOnce();
      engine = new Engine(new Map([['t', task], ['src', fakeTask(async () => ({ n: 1 }))]]));
      await engine.start(workflow(step('src', 'src'), step('a', 't', ['src'], { timeoutMs: 20, params: { n: '{{ steps.src.output.n }}' } })));
      await engine.run('PAUSED');
      jest.spyOn(engine.store, 'getStepOutputs').mockRejectedValue(new Error('database down'));

      expect(await engine.actions.listPaused(10, 'r')).toMatchObject([{ stepId: 'a', paramsError: expect.stringContaining('database down') }]);
      await expect(engine.actions.rerun('r', 'a')).rejects.toMatchObject({ status: 409, message: expect.stringContaining('supply params') });

      expect(await engine.actions.rerun('r', 'a', undefined, { n: 5 })).toMatchObject({ edited: true });
      jest.restoreAllMocks();
      await engine.run('SUCCEEDED');
      expect(calls[1].params).toEqual({ n: 5 });
    });
  });
});
