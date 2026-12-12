import { ServerResponse } from 'http';
import { startTestApi, TestApi } from '../testing/api-app';
import { sendJson, startTestServer, TestServer } from '../testing/http-server';
import { until } from '../testing/wait';

// Real runs held in each state a step can wait in, read back through GET /runs/:id
describe('why a step is not running', () => {
  let api: TestApi;
  let upstream: TestServer;
  const held: ServerResponse[] = [];

  const start = async (definition: unknown) => (await api.request('POST', '/workflow/run', { definition })).body.runId as string;
  const steps = async (runId: string): Promise<Record<string, any>> => Object.fromEntries(((await api.request('GET', `/runs/${runId}`)).body.steps as any[]).map(step => [step.id, step]));
  const waits = async (runId: string) => Object.fromEntries(Object.entries(await steps(runId)).map(([id, step]) => [id, step.waiting?.code]));
  const settles = (runId: string, expected: Record<string, string | undefined>) =>
    until(() => waits(runId), codes => JSON.stringify(codes) === JSON.stringify(expected), `run ${runId} to settle as ${JSON.stringify(expected)}`, 15_000);
  const stop = async (...runIds: string[]) => {
    for (const runId of runIds) {
      await api.request('POST', `/runs/${runId}/cancel`);
      await until(() => api.request('GET', `/runs/${runId}`), r => r.body.status === 'CANCELLED', `run ${runId} to be cancelled`);
    }
  };
  const hang = (id: string, more: Record<string, unknown> = {}) => ({ id, task: 'http.request', params: { url: `${upstream.url}/hang/${id}` }, dependsOn: [] as string[], ...more });

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    upstream = await startTestServer((req, res) => {
      if (req.url.startsWith('/hang')) return void held.push(res);
      sendJson(res, 503, { error: 'not today' });
    });
    process.env.ORCHALITE_SCHEDULER_INTERVAL_MS = '50';
    process.env.ORCHALITE_WORKER_POLL_MS = '20';
    process.env.ORCHALITE_WORKER_SLOTS = '4';
    process.env.ORCHALITE_TASK_LIMITS = 'notify.webhook=1';
    api = await startTestApi();
  }, 120_000);

  afterAll(async () => {
    held.forEach(res => res.destroy());
    await api.close();
    await upstream.close();
    for (const name of ['SCHEDULER_INTERVAL_MS', 'WORKER_POLL_MS', 'WORKER_SLOTS', 'TASK_LIMITS']) delete process.env[`ORCHALITE_${name}`];
    jest.restoreAllMocks();
  });

  it('says what each unfinished step is waiting for, and nothing for the ones running', async () => {
    const runId = await start({
      name: 'waits',
      steps: [
        hang('slow'),
        { id: 'after', task: 'transform', params: { value: 1 }, dependsOn: ['slow'] },
        { id: 'retry', task: 'http.request', params: { url: `${upstream.url}/broken` }, retry: { maxAttempts: 3, backoffMs: 60_000 }, dependsOn: [] },
        { id: 'nap', task: 'delay', params: { ms: 60_000 }, dependsOn: [] },
        { id: 'each', task: 'http.request', forEach: '{{ [1..6] }}', concurrency: 1, params: { url: `${upstream.url}/hang/item-{{ item }}` }, dependsOn: [] },
      ],
    });

    await settles(runId, { slow: undefined, after: 'dependency', retry: 'retry_backoff', nap: 'task_wait', each: 'step_limit' });

    const { slow, after, retry, nap, each } = await steps(runId);
    expect(slow.status).toBe('RUNNING');
    expect(after.waiting).toEqual({ code: 'dependency', message: 'Waiting on step "slow"' });
    expect(retry.waiting.message).toBe('Attempt 1 failed; backing off before attempt 2');
    expect(new Date(retry.waiting.until).getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(new Date(nap.waiting.until).getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(each.waiting.message).toBe("0 of 6 items done, 1 running, 5 held by the step's concurrency limit");

    // The result is for a caller who wants outputs; it does not carry this
    expect((await api.request('GET', `/runs/${runId}/result`)).body.steps.after).toEqual({ status: 'pending' });

    await stop(runId);
    expect(await waits(runId)).toEqual({ slow: undefined, after: undefined, retry: undefined, nap: undefined, each: undefined });
  });

  it('tells a full worker pool from a full limit', async () => {
    const busy = await start({ name: 'busy', steps: ['a', 'b', 'c', 'd', 'e'].map(id => hang(id)) });
    const codes = await until(() => waits(busy), found => Object.values(found).filter(Boolean).length === 1, 'four steps to be running and one queued');
    expect(Object.values(codes).filter(Boolean)).toEqual(['no_worker']);
    await stop(busy);

    const notify = (id: string) => ({ id, task: 'notify.webhook', params: { url: `${upstream.url}/hang/${id}`, payload: {} }, dependsOn: [] as string[] });
    const limited = await start({ name: 'limited', steps: [notify('first'), notify('second')] });
    const byTask = await until(() => steps(limited), found => JSON.stringify(Object.values(found).map(step => step.waiting?.code).filter(Boolean)) === '["task_limit"]', 'one notification to be held back');
    expect(Object.values(byTask).map(step => step.waiting).filter(Boolean)).toEqual([{ code: 'task_limit', message: 'The limit of 1 for task "notify.webhook" is reached, counting all runs' }]);
    await stop(limited);

    const narrow = await start({ name: 'narrow', concurrency: 1, steps: [hang('x'), hang('y')] });
    const byWorkflow = await until(() => steps(narrow), found => JSON.stringify(Object.values(found).map(step => step.waiting?.code).filter(Boolean)) === '["workflow_limit"]', 'one step to be held back');
    expect(Object.values(byWorkflow).map(step => step.waiting?.code).filter(Boolean)).toEqual(['workflow_limit']);
    await stop(narrow);
  });

  it('says when a step waits for a person, and when a run waits for another run', async () => {
    const definition = {
      name: 'in-turn',
      exclusive: { onOverlap: 'queue' },
      steps: [hang('charge', { params: { method: 'POST', url: `${upstream.url}/hang/charge` }, timeoutMs: 300 }), { id: 'receipt', task: 'transform', params: { value: 1 }, dependsOn: ['charge'] }],
    };
    const first = await start(definition);
    await settles(first, { charge: 'paused', receipt: 'dependency' });
    expect((await steps(first)).charge.waiting.message).toBe('Waiting for a person: Outcome unknown: the step timed out after 300 ms');

    const second = await start(definition);
    const blocked = await until(() => steps(second), found => found.charge.waiting?.message.includes(first), 'the second run to name the first');
    expect(blocked.charge.waiting).toEqual({ code: 'run_blocked', message: `The run is waiting for run ${first} of this workflow to end` });
    expect(blocked.receipt.waiting.code).toBe('run_blocked');

    await stop(second, first);
  });
});
