import { ServerResponse } from 'http';
import { replay } from '../runs/run-projection';
import { startTestApi, TestApi } from '../testing/api-app';
import { sendJson, startTestServer, TestServer } from '../testing/http-server';
import { until } from '../testing/wait';

// The whole path on a real database: a write that gets no answer, and the person who sorts it out
describe('paused steps over HTTP', () => {
  let api: TestApi;
  let upstream: TestServer;
  const held: ServerResponse[] = [];
  /** Paths that get no answer the first time they are called */
  const hangOnce = new Set<string>();

  const result = (runId: string) => api.request('GET', `/runs/${runId}/result`).then(r => r.body);
  const settled = (runId: string) => until(() => result(runId), body => !['RUNNING', 'COMPENSATING', 'CANCELLING'].includes(body.status), `run ${runId} to stop moving`);
  /** After an action on a paused step: the run has gone on to its end */
  const ended = (runId: string) => until(() => result(runId), body => !['RUNNING', 'COMPENSATING', 'CANCELLING', 'PAUSED'].includes(body.status), `run ${runId} to end`);
  const start = async (definition: unknown) => (await api.request('POST', '/workflow/run', { definition })).body.runId as string;
  const callsTo = (path: string) => upstream.requests.filter(r => r.url === path);

  /** A write that is cut off by the step's own time limit */
  const charge = (path: string, more: Record<string, unknown> = {}) => ({
    id: 'charge',
    task: 'http.request',
    params: { method: 'POST', url: `${upstream.url}${path}`, body: { amount: 5 } },
    // Long enough that the rerun, which has the same limit, answers in time on a loaded machine
    timeoutMs: 1000,
    dependsOn: [] as string[],
    ...more,
  });
  const pausedRun = async (path: string, steps: unknown[] = [charge(path)]) => {
    hangOnce.add(path);
    const runId = await start({ name: 'pay', steps });
    expect((await settled(runId)).status).toBe('PAUSED');
    return runId;
  };

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    upstream = await startTestServer((req, res) => {
      if (hangOnce.delete(req.url)) return void held.push(res);
      sendJson(res, 200, { charged: true, body: req.body });
    });
    process.env.ORCHALITE_SCHEDULER_INTERVAL_MS = '50';
    process.env.ORCHALITE_WORKER_POLL_MS = '20';
    api = await startTestApi();
  }, 120_000);

  afterAll(async () => {
    held.forEach(res => res.destroy());
    await api.close();
    await upstream.close();
    delete process.env.ORCHALITE_SCHEDULER_INTERVAL_MS;
    delete process.env.ORCHALITE_WORKER_POLL_MS;
    jest.restoreAllMocks();
  });

  it('pauses a write that got no answer, and reruns it with the same key', async () => {
    const runId = await pausedRun('/charge/same', [charge('/charge/same'), { id: 'after', task: 'transform', params: { value: '{{ steps.charge.output.body.charged }}' }, dependsOn: ['charge'] }]);

    const paused = await result(runId);
    expect(paused.steps.charge).toMatchObject({ status: 'paused', pause: { reason: 'outcome_unknown', error: 'Outcome unknown: the step timed out after 1000 ms' } });
    expect(paused.steps.after.status).toBe('pending');

    const listed = await api.request('GET', `/runs/${runId}/paused`);
    expect(listed.body).toMatchObject([
      { runId, workflow: 'pay', stepId: 'charge', task: 'http.request', reason: 'outcome_unknown', idempotencyKey: `${runId}:charge`, params: { method: 'POST', body: { amount: 5 } } },
    ]);
    expect((await api.request('GET', '/paused?limit=50')).body.map((step: any) => step.runId)).toContain(runId);
    expect((await api.request('GET', '/runs?status=PAUSED')).body.map((run: any) => run.id)).toContain(runId);

    const metrics = (await fetch(`${api.url}/metrics`).then(r => r.text())).split('\n');
    expect(metrics.find(line => line.startsWith('orchalite_steps_paused '))).toMatch(/ [1-9]/);
    expect(metrics).toEqual(expect.arrayContaining([expect.stringMatching(/^orchalite_steps_interrupted_total\{task="http.request",action="pause"\} [1-9]/)]));
    expect(metrics).toEqual(expect.arrayContaining([expect.stringMatching(/^orchalite_step_attempts_total\{task="http.request",outcome="paused"\} [1-9]/)]));

    const rerun = await api.request('POST', `/runs/${runId}/steps/charge/rerun`, {});
    expect(rerun.status).toBe(202);
    expect(rerun.body).toEqual({ runId, stepId: 'charge', action: 'rerun', edited: false, idempotencyKey: `${runId}:charge` });

    expect(await ended(runId)).toMatchObject({ status: 'SUCCEEDED', steps: { charge: { status: 'succeeded' }, after: { output: true } } });
    // The server saw the same key twice, which is what lets it recognise the repeat
    expect(callsTo('/charge/same').map(r => r.headers['idempotency-key'])).toEqual([`${runId}:charge`, `${runId}:charge`]);
    expect((await api.request('GET', `/runs/${runId}/paused`)).body).toEqual([]);
  });

  it('stays paused across a restart, then reruns with changed params under a new key', async () => {
    const runId = await pausedRun('/charge/edited');

    await api.restart();
    expect((await result(runId)).status).toBe('PAUSED');

    const bad = await api.request('POST', `/runs/${runId}/steps/charge/rerun`, { params: { method: 'POST' } });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual(['params needs url, connection, or both']);

    const rerun = await api.request('POST', `/runs/${runId}/steps/charge/rerun`, { params: { method: 'POST', url: `${upstream.url}/charge/edited`, body: { amount: 3 } } });
    expect(rerun.body).toMatchObject({ edited: true, idempotencyKey: `${runId}:charge:v2`, warning: expect.stringContaining('can repeat its effect') });

    expect((await ended(runId)).status).toBe('SUCCEEDED');
    const calls = callsTo('/charge/edited');
    expect(calls.map(r => r.headers['idempotency-key'])).toEqual([`${runId}:charge`, `${runId}:charge:v2`]);
    expect(calls.map(r => r.body)).toEqual([{ amount: 5 }, { amount: 3 }]);

    const events = (await api.request('GET', `/runs/${runId}/events`)).body as any[];
    expect(events.find(e => e.type === 'StepResolved').data).toMatchObject({ action: 'rerun', edited: true, params: { old: { body: { amount: 5 } }, new: { body: { amount: 3 } } } });
    // The stored summary is exactly what the timeline says
    const stored = (await api.request('GET', `/runs/${runId}`)).body;
    const replayed = JSON.parse(JSON.stringify(replay(events.map(e => ({ ...e, at: new Date(e.at) })))));
    expect(stored.steps).toEqual(replayed.steps);
    expect(stored).toMatchObject({ status: replayed.status, lastSeq: replayed.lastSeq });
    expect(stored.pausedOn).toBeUndefined();
  });

  it('takes an output from the operator when the write is known to have happened', async () => {
    const runId = await pausedRun('/charge/landed', [charge('/charge/landed'), { id: 'after', task: 'transform', params: { value: '{{ steps.charge.output.status }}' }, dependsOn: ['charge'] }]);

    const wrong = await api.request('POST', `/runs/${runId}/steps/charge/succeed`, { output: { status: 'fine' } });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe('Invalid output for task "http.request"');
    expect((await api.request('POST', `/runs/${runId}/steps/charge/succeed`, {})).status).toBe(400);

    const output = { url: 'looked it up', ok: true, status: 201, headers: {}, body: { id: 'ch_1' }, durationMs: 0 };
    expect((await api.request('POST', `/runs/${runId}/steps/charge/succeed`, { output })).status).toBe(202);

    expect(await ended(runId)).toMatchObject({ status: 'SUCCEEDED', steps: { charge: { output }, after: { output: 201 } } });
    expect(callsTo('/charge/landed')).toHaveLength(1);
  });

  it('fails the run when the step is marked failed, and that run can be retried', async () => {
    const runId = await pausedRun('/charge/lost');

    expect((await api.request('POST', `/runs/${runId}/steps/charge/fail`, { reason: 'no charge on the account' })).status).toBe(202);

    expect(await ended(runId)).toMatchObject({ status: 'FAILED', failedStepId: 'charge', error: 'Marked as failed by an operator: no charge on the account' });
    expect((await api.request('POST', `/runs/${runId}/steps/charge/fail`, {})).status).toBe(409);

    expect((await api.request('POST', `/runs/${runId}/retry`)).status).toBe(202);
    expect((await ended(runId)).status).toBe('SUCCEEDED');
  });

  it('refuses to retry a run past a failure marked final', async () => {
    hangOnce.add('/charge/final');
    const runId = await start({ name: 'pay-once', steps: [charge('/charge/final', { onInterrupted: 'final' })] });

    expect(await settled(runId)).toMatchObject({ status: 'FAILED', steps: { charge: { status: 'failed', final: true, outcomeUnknown: true } } });

    const retried = await api.request('POST', `/runs/${runId}/retry`);
    expect(retried.status).toBe(409);
    expect(retried.body.message).toBe('Step "charge" failed as final, so this run cannot be retried; start a new run instead');
    expect(callsTo('/charge/final')).toHaveLength(1);
  });

  it('pauses a write whose connection drops, though the task itself reported it', async () => {
    const dropping = await startTestServer((_req, res) => res.destroy());
    const runId = await start({
      name: 'dropped',
      steps: [{ id: 'send', task: 'notify.webhook', params: { url: `${dropping.url}/hook`, payload: { text: 'hi' } }, retry: { maxAttempts: 3, backoffMs: 1 }, dependsOn: [] }],
    });

    const run = await settled(runId);

    expect(run).toMatchObject({ status: 'PAUSED', steps: { send: { pause: { reason: 'outcome_unknown', error: expect.stringMatching(/^Outcome unknown: Webhook .* failed: /) } } } });
    // Not retried: the first try may have been delivered
    expect(dropping.requests).toHaveLength(1);
    await dropping.close();
  });

  it('retries a write that never left, since it cannot have landed', async () => {
    const closed = await startTestServer(() => undefined);
    await closed.close();
    const runId = await start({
      name: 'refused',
      steps: [{ id: 'send', task: 'http.request', params: { method: 'POST', url: `${closed.url}/x` }, retry: { maxAttempts: 2, backoffMs: 1 }, dependsOn: [] }],
    });

    expect(await settled(runId)).toMatchObject({ status: 'FAILED', steps: { send: { status: 'dead_lettered', retries: 1 } } });
  });

  it('answers a waiting caller as soon as the run pauses, and lets a paused run be cancelled', async () => {
    hangOnce.add('/charge/wait');
    const waited = await api.request('POST', '/workflow/run?wait=true', { definition: { name: 'pay', steps: [charge('/charge/wait')] } });
    expect(waited.status).toBe(202);
    expect(waited.body.status).toBe('PAUSED');
    const { runId } = waited.body;

    expect((await api.request('POST', `/runs/${runId}/cancel`)).status).toBe(202);

    expect(await ended(runId)).toMatchObject({ status: 'CANCELLED', steps: { charge: { status: 'cancelled' } } });
    expect((await api.request('POST', `/runs/${runId}/steps/charge/rerun`, {})).status).toBe(409);
  });

  it('checks what an action is given, and what it is for', async () => {
    const runId = await pausedRun('/charge/checks');

    expect((await api.request('POST', `/runs/${runId}/steps/charge/rerun`, { index: -1 })).status).toBe(400);
    expect((await api.request('POST', `/runs/${runId}/steps/charge/rerun`, { input: {} })).status).toBe(400);
    expect((await api.request('POST', `/runs/${runId}/steps/charge/rerun`, { index: 0 })).status).toBe(409);
    expect((await api.request('POST', `/runs/${runId}/steps/nope/rerun`, {})).status).toBe(404);
    expect((await api.request('POST', '/runs/0123456789abcdef01234567/steps/charge/fail', {})).status).toBe(404);
    expect((await api.request('GET', '/runs/0123456789abcdef01234567/paused')).status).toBe(404);
    await api.request('POST', `/runs/${runId}/cancel`);
    await ended(runId);
  });

  it('says in the task catalogue what each task does when interrupted', async () => {
    const tasks = (await api.request('GET', '/tasks')).body as any[];
    const policy = Object.fromEntries(tasks.map(task => [task.name, task.onInterrupted]));
    expect(policy).toMatchObject({ 'http.request': 'depends on params', 'notify.webhook': 'pause', transform: 'rerun', 'mongo.insert': 'rerun', delay: 'rerun' });
  });
});
