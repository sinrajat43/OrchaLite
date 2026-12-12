import { Logger } from '@nestjs/common';
import { validateWorkflow, WorkflowDefinition, WorkflowDefinitionError, WorkflowStep } from '../orchestrator/workflow-definition';
import { InMemoryRunStore } from '../runs/in-memory-run-store';
import { replay } from '../runs/run-projection';
import { appendRunEvent } from '../runs/run-recorder';
import { RunStatus, RunSummary } from '../runs/run.types';
import { Task, TaskContext } from '../tasks/task.interface';
import { fakeTask, silentLogger } from '../testing/task-context';
import { until } from '../testing/wait';
import { StepActionsService } from '../workflows/step-actions.service';
import { WorkflowService } from '../workflows/workflow.service';
import { EngineSignals } from './engine-signals';
import { InMemoryStepQueue } from './in-memory-step-queue';
import { InMemoryRateLimiter } from './rate-limiter';
import { Scheduler } from './scheduler';
import { Worker } from './worker';

type Overlap = WorkflowDefinition['exclusive'];

const step = (id: string, task = 't', more: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, task, dependsOn: [], ...more });
const watcher = (exclusive: Overlap, steps: WorkflowStep[] = [step('a')]): WorkflowDefinition => ({
  name: 'watch',
  input: { repo: { type: 'string', default: 'acme/app' } },
  ...(exclusive ? { exclusive } : {}),
  steps,
});

describe('exclusive runs', () => {
  let store: InMemoryRunStore;
  let signals: EngineSignals;
  let schedulers: Scheduler[];
  let worker: Worker;
  let workflows: WorkflowService;
  let actions: StepActionsService;
  /** Steps that have started and not been let go, by run id */
  let held: Map<string, () => void>;
  let ran: string[];

  /** A task that holds its run open until the test lets it go */
  const gate = fakeTask(async ({ idempotencyKey }: TaskContext) => {
    const runId = idempotencyKey.split(':')[0];
    ran.push(runId);
    await new Promise<void>(resolve => held.set(runId, resolve));
    return 'done';
  });

  const engine = (tasks: Map<string, Task> = new Map([['t', gate]]), schedulerCount = 1) => {
    store = new InMemoryRunStore();
    signals = new EngineSignals();
    held = new Map();
    ran = [];
    const queue = new InMemoryStepQueue();
    schedulers = Array.from({ length: schedulerCount }, () => new Scheduler({ store, queue, tasks, signals, options: { schedulerIntervalMs: 5, runWindow: 16, taskLimits: {} } }));
    worker = new Worker({
      store,
      queue,
      tasks,
      signals,
      connections: { get: async () => null },
      limiter: new InMemoryRateLimiter(),
      createLogger: () => silentLogger,
      options: { leaseMs: 5000, workerSlots: 8, workerPollMs: 2, defaultStepTimeoutMs: 30_000, maxLostDeliveries: 5, shutdownGraceMs: 20 },
    });
    workflows = new WorkflowService(tasks as any, signals, store);
    actions = new StepActionsService(tasks as any, signals, store);
    schedulers.forEach(scheduler => scheduler.start());
    worker.start();
  };

  const start = async (definition: WorkflowDefinition, input?: Record<string, unknown>) => (await workflows.start(definition, input)).runId;
  const run = (runId: string, done: (run: RunSummary) => boolean, what: string) => until(() => store.getRun(runId), current => !!current && done(current), `run ${runId} ${what}`, 10_000);
  const runIs = (runId: string, status: RunStatus) => run(runId, current => current.status === status, `to be ${status}`);
  const holding = (runId: string) => until(async () => held.has(runId), Boolean, `run ${runId} to reach its step`, 10_000);
  const letGo = (runId: string) => held.get(runId)();
  const types = async (runId: string) => (await store.getEvents(runId)).map(event => event.type);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    held?.forEach(release => release());
    await worker?.stop();
    await Promise.all((schedulers ?? []).map(scheduler => scheduler.stop()));
    jest.restoreAllMocks();
  });

  describe('the setting', () => {
    const tasks = new Map([['t', gate]]);
    const issues = (exclusive: unknown, steps?: WorkflowStep[]) => {
      try {
        validateWorkflow(watcher(exclusive as Overlap, steps), tasks);
      } catch (error) {
        return (error as WorkflowDefinitionError).issues;
      }
      return [];
    };

    it('accepts a policy, with or without a key', () => {
      expect(issues({ onOverlap: 'skip' })).toEqual([]);
      expect(issues({ key: '{{ input.repo }}', onOverlap: 'queue' })).toEqual([]);
      expect(issues({ key: 'nightly', onOverlap: 'queue' })).toEqual([]);
    });

    it('rejects a policy it does not know, and anything else it is given', () => {
      expect(issues({ key: 'x' })).toEqual(['exclusive.onOverlap must be one of skip, queue']);
      expect(issues({ onOverlap: 'cancel' })).toEqual(['exclusive.onOverlap must be one of skip, queue']);
      expect(issues('skip')).toEqual(['exclusive.onOverlap must be one of skip, queue']);
      expect(issues({ onOverlap: 'skip', limit: 2, ttl: 5 })).toEqual(['exclusive has unknown fields "limit", "ttl"']);
      expect(issues({ onOverlap: 'skip', key: '' })).toEqual(['exclusive.key must be a non-empty string']);
      expect(issues({ onOverlap: 'skip', key: 7 })).toEqual(['exclusive.key must be a non-empty string']);
    });

    it('only lets the key read declared input, since no step has run when it is worked out', () => {
      expect(issues({ onOverlap: 'skip', key: '{{ steps.a.output }}' })).toEqual(['exclusive.key can only read input, because it is worked out before any step runs']);
      expect(issues({ onOverlap: 'skip', key: '{{ input.branch }}' })).toEqual(['exclusive.key references undeclared input "branch"']);
      expect(issues({ onOverlap: 'skip', key: '{{ input. }}' })[0]).toMatch(/^exclusive.key/);
    });

    it('refuses a run whose key does not come out as a short piece of text', async () => {
      engine();
      const keyed = (key: string) => ({ ...watcher({ key, onOverlap: 'skip' }), input: { repo: { type: 'object', default: {} }, n: { type: 'number', default: 3 } } });

      await expect(workflows.start(keyed('{{ input.repo }}'))).rejects.toMatchObject({ response: { message: 'Invalid run input', errors: ['exclusive.key must resolve to text, a number or a boolean; it gave {}'] } });
      await expect(workflows.start(keyed('{{ input.repo.missing }}'))).rejects.toMatchObject({ response: { errors: ['exclusive.key must resolve to text, a number or a boolean; it gave nothing'] } });
      await expect(workflows.start(keyed('{{ $error("no") }}'))).rejects.toMatchObject({ response: { errors: [expect.stringContaining('exclusive.key could not be resolved')] } });
      await expect(workflows.start(keyed('{{ $pad("", 201, "x") }}'))).rejects.toMatchObject({ response: { errors: ['exclusive.key resolved to 201 characters; the limit is 200'] } });
      expect(await store.listRuns({ limit: 10 })).toEqual([]);

      const numbered = await workflows.start(keyed('{{ input.n }}'));
      expect((await store.getRun(numbered.runId)).exclusive).toEqual({ slot: 'watch:3', onOverlap: 'skip' });
    });
  });

  describe('skip', () => {
    it('ends an overlapping run at once, naming the run it gave way to', async () => {
      engine();
      const definition = watcher({ key: '{{ input.repo }}', onOverlap: 'skip' });
      const first = await start(definition);
      await holding(first);

      const accepted = await workflows.start(definition);
      expect(accepted.status).toBe('QUEUED');
      const skipped = await runIs(accepted.runId, 'SKIPPED');

      expect(skipped).toMatchObject({ blockedBy: first, exclusive: { slot: 'watch:acme/app', onOverlap: 'skip' }, steps: [{ id: 'a', status: 'PENDING' }] });
      expect(skipped.endedAt).toBeDefined();
      expect(await types(accepted.runId)).toEqual(['RunStarted', 'RunSkipped']);
      expect(await store.listStepRuns(accepted.runId)).toEqual([]);
      expect(ran).toEqual([first]);
      expect(replay(await store.getEvents(accepted.runId))).toEqual(skipped);

      letGo(first);
      const done = await runIs(first, 'SUCCEEDED');
      expect(await types(first)).toEqual(['RunStarted', 'RunAdmitted', 'StepStarted', 'StepSucceeded', 'RunSucceeded']);
      expect(replay(await store.getEvents(first))).toEqual(done);
      await until(() => store.getSlotHolder('watch:acme/app'), holder => holder === null, 'the slot to be free');

      // With the slot free again, the next run gets in
      const third = await start(definition);
      await holding(third);
    });

    it('lets runs with different keys overlap, and one slot serve a workflow with no key', async () => {
      engine();
      const keyed = watcher({ key: '{{ input.repo }}', onOverlap: 'skip' });
      const one = await start(keyed, { repo: 'acme/one' });
      const two = await start(keyed, { repo: 'acme/two' });
      await holding(one);
      await holding(two);

      const whole = { ...watcher({ onOverlap: 'skip' }), name: 'nightly' };
      const night = await start(whole, { repo: 'acme/one' });
      await holding(night);
      expect((await store.getRun(night)).exclusive.slot).toBe('nightly');
      const again = await start(whole, { repo: 'acme/other' });
      expect((await runIs(again, 'SKIPPED')).blockedBy).toBe(night);
    });

    it('lets one run in when many arrive together, with more than one scheduler at work', async () => {
      engine(undefined, 2);
      const definition = watcher({ onOverlap: 'skip' });

      const ids = await Promise.all(Array.from({ length: 6 }, () => start(definition)));

      const ended = await until(
        () => Promise.all(ids.map(id => store.getRun(id))),
        runs => runs.filter(current => current?.status === 'SKIPPED').length === 5 && runs.some(current => current?.status === 'RUNNING'),
        'five runs to be skipped and one to be running'
      );
      const winner = ended.find(current => current.status === 'RUNNING').id;
      await holding(winner);
      expect(ran).toEqual([winner]);
      expect(ended.filter(current => current.status === 'SKIPPED').every(current => current.blockedBy === winner)).toBe(true);
    });
  });

  describe('queue', () => {
    it('runs overlapping runs one at a time, oldest first', async () => {
      engine();
      const definition = watcher({ key: '{{ input.repo }}', onOverlap: 'queue' });
      const first = await start(definition);
      await holding(first);
      const second = await start(definition);
      const third = await start(definition);

      const waiting = await run(third, current => current.blockedBy === first, 'to be waiting for the first');
      expect(waiting.status).toBe('QUEUED');
      await run(second, current => current.blockedBy === first, 'to be waiting for the first');
      expect(await store.oldestQueuedRun('watch:acme/app')).toBe(second);
      expect(ran).toEqual([first]);

      letGo(first);
      await holding(second);
      expect((await store.getRun(third)).status).toBe('QUEUED');
      letGo(second);
      await holding(third);
      letGo(third);

      const last = await runIs(third, 'SUCCEEDED');
      expect(ran).toEqual([first, second, third]);
      // It says once who it is waiting for, and again when that changes
      expect(await types(third)).toEqual(['RunStarted', 'RunBlocked', 'RunBlocked', 'RunAdmitted', 'StepStarted', 'StepSucceeded', 'RunSucceeded']);
      expect(last.blockedBy).toBeUndefined();
      expect(replay(await store.getEvents(third))).toEqual(last);
    });

    it('keeps the slot while its run is paused, so the next run waits for a person too', async () => {
      const hangs = fakeTask(async ({ attempt, params }: TaskContext<{ hang?: boolean }>) => (params.hang ? new Promise(() => undefined) : attempt));
      engine(new Map([['t', hangs]]));
      const definition = (hang: boolean) => watcher({ onOverlap: 'queue' }, [step('a', 't', { timeoutMs: 20, params: { hang } })]);
      const first = await start(definition(true));
      await runIs(first, 'PAUSED');

      const second = await start(definition(false));
      const waiting = await run(second, current => current.blockedBy === first, 'to be waiting for the paused run');
      expect(waiting.status).toBe('QUEUED');
      expect(await store.getSlotHolder('watch')).toBe(first);

      await actions.markSucceeded(first, 'a', undefined, 'checked by hand');

      await runIs(first, 'SUCCEEDED');
      await runIs(second, 'SUCCEEDED');
    });

    it('never starts a queued run that is cancelled, and moves on to the next', async () => {
      engine();
      const definition = watcher({ onOverlap: 'queue' });
      const first = await start(definition);
      await holding(first);
      const second = await start(definition);
      const third = await start(definition);
      await run(second, current => current.blockedBy === first, 'to be waiting');

      expect((await workflows.cancel(second)).status).toBe('CANCELLING');
      const cancelled = await runIs(second, 'CANCELLED');
      expect(cancelled.steps).toMatchObject([{ status: 'SKIPPED', reason: 'the run was cancelled' }]);
      expect(cancelled.blockedBy).toBeUndefined();
      expect(replay(await store.getEvents(second))).toEqual(cancelled);

      letGo(first);
      await holding(third);
      expect(ran).toEqual([first, third]);
      // Cancelling a run that never held the slot did not take it from the one that does
      expect(await store.getSlotHolder('watch')).toBe(third);
    });
  });

  describe('when something dies', () => {
    it('frees a slot whose run ended without letting go', async () => {
      engine();
      const definition = watcher({ onOverlap: 'skip' });
      const dead = await start(definition);
      await holding(dead);
      // The scheduler recorded the end, then died before releasing
      jest.spyOn(store, 'releaseSlot').mockImplementationOnce(async () => undefined);
      letGo(dead);
      await runIs(dead, 'SUCCEEDED');
      expect(await store.getSlotHolder('watch')).toBe(dead);

      const next = await start(definition);

      await holding(next);
      expect(await store.getSlotHolder('watch')).toBe(next);
    });

    it('frees a slot held by a run that no longer exists', async () => {
      engine();
      await store.takeSlot('watch', 'gone');

      const next = await start(watcher({ onOverlap: 'queue' }));

      await holding(next);
    });

    it('carries on from a slot taken just before a crash', async () => {
      engine();
      const definition = watcher({ onOverlap: 'skip' });
      // As a scheduler that took the slot and died before recording it
      const taken = jest.spyOn(store, 'takeSlot');
      const record = jest.spyOn(store, 'appendEvent');
      const runId = await start(definition);
      await holding(runId);

      expect(taken).toHaveBeenCalledWith('watch', runId);
      expect(record.mock.calls.map(([event]) => event.type).slice(0, 2)).toEqual(['RunStarted', 'RunAdmitted']);
      // Taking it again, as the next pass would, changes nothing
      expect(await store.takeSlot('watch', 'someone-else')).toBe(runId);
    });
  });

  describe('retrying', () => {
    const flaky = () => {
      let broken = true;
      const task = fakeTask(async () => {
        if (broken) throw new Error('down');
        return 'ok';
      });
      return { task, fix: () => (broken = false) };
    };

    it('is refused while another run holds the slot, and waits its turn once allowed', async () => {
      const { task, fix } = flaky();
      engine(new Map([['t', gate], ['flaky', task]]));
      const failing = watcher({ onOverlap: 'skip' }, [step('a', 'flaky')]);
      const failed = await start(failing);
      await runIs(failed, 'FAILED');
      await until(() => store.getSlotHolder('watch'), holder => holder === null, 'the slot to be free');
      const other = await start(watcher({ onOverlap: 'skip' }));
      await holding(other);

      await expect(workflows.retry(failed)).rejects.toMatchObject({ status: 409, message: `Run ${other} is running and holds this workflow's slot ("watch"); retry once it has ended` });
      expect((await store.getRun(failed)).status).toBe('FAILED');

      letGo(other);
      await runIs(other, 'SUCCEEDED');
      fix();
      expect((await workflows.retry(failed)).status).toBe('QUEUED');

      const done = await runIs(failed, 'SUCCEEDED');
      expect(done.retries).toBe(1);
      expect(replay(await store.getEvents(failed))).toEqual(done);
    });

    it('waits instead of being skipped if it loses the slot after the retry was accepted', async () => {
      const { task, fix } = flaky();
      engine(new Map([['t', gate], ['flaky', task]]));
      const failed = await start(watcher({ onOverlap: 'skip' }, [step('a', 'flaky')]));
      await runIs(failed, 'FAILED');
      const other = await start(watcher({ onOverlap: 'skip' }));
      await holding(other);
      fix();

      // The other run got in between the check and the retry being recorded
      await store.deleteUnfinishedWork(failed);
      await appendRunEvent(store, failed, 'RunRetried', {});
      signals.runChanged(failed);

      const waiting = await run(failed, current => current.blockedBy === other, 'to wait for the other run');
      expect(waiting.status).toBe('QUEUED');
      letGo(other);
      await runIs(failed, 'SUCCEEDED');
    });
  });

  it('leaves a workflow that is not exclusive alone', async () => {
    engine();
    const definition = watcher(undefined);

    const accepted = await workflows.start(definition);
    const second = await start(definition);

    expect(accepted.status).toBe('RUNNING');
    await holding(accepted.runId);
    await holding(second);
    expect((await store.getRun(second)).exclusive).toBeUndefined();
  });
});
