import { ServerResponse } from 'http';
import { startTestApi, TestApi } from '../testing/api-app';
import { loadExample } from '../testing/examples';
import { sendJson, startTestServer, TestServer } from '../testing/http-server';
import { until } from '../testing/wait';

// Overlapping runs on a real database, where the slot is a document with a unique key
describe('exclusive runs over HTTP', () => {
  let api: TestApi;
  let upstream: TestServer;
  /** Requests to /slow wait here until the test answers them */
  const waiting: ServerResponse[] = [];

  const result = (runId: string) => api.request('GET', `/runs/${runId}/result`).then(r => r.body);
  const ended = (runId: string) => until(() => result(runId), body => !['RUNNING', 'COMPENSATING', 'CANCELLING', 'PAUSED', 'QUEUED'].includes(body.status), `run ${runId} to end`);
  const slowCalls = (count: number) => until(async () => waiting.length, held => held === count, `${count} calls to be waiting`);
  const answer = () => sendJson(waiting.shift(), 200, { tag_name: 'v2.0.0', html_url: 'https://example.test/v2.0.0' });
  const inbox = async (channel: string) => (await api.request('GET', '/inbox')).body.filter((m: { channel: string }) => m.channel === channel);

  const queued = (name: string) => ({
    name,
    exclusive: { onOverlap: 'queue' },
    steps: [{ id: 'call', task: 'http.request', params: { url: `${upstream.url}/slow` }, dependsOn: [] as string[] }],
  });

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    upstream = await startTestServer((req, res) => {
      if (req.url.startsWith('/slow') || req.url.endsWith('/releases/latest')) return void waiting.push(res);
      sendJson(res, 200, { ok: true });
    });
    process.env.ORCHALITE_SCHEDULER_INTERVAL_MS = '50';
    process.env.ORCHALITE_WORKER_POLL_MS = '20';
    api = await startTestApi();
  }, 120_000);

  afterAll(async () => {
    waiting.forEach(res => res.destroy());
    await api.close();
    await upstream.close();
    delete process.env.ORCHALITE_SCHEDULER_INTERVAL_MS;
    delete process.env.ORCHALITE_WORKER_POLL_MS;
    jest.restoreAllMocks();
  });

  it('release-watcher: two overlapping runs for a repo notify once', async () => {
    const { workflow } = loadExample('release-watcher');
    const input = { repo: 'acme/overlap', apiUrl: upstream.url, webhookUrl: `${api.url}/inbox/overlap` };

    // The first is still asking for the latest release when the second fires, as a slow run and a cron do
    const first = await api.request('POST', '/workflow/run', { definition: workflow, input });
    expect(first.body.status).toBe('QUEUED');
    await slowCalls(1);
    const second = await api.request('POST', '/workflow/run?wait=true', { definition: workflow, input });

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ status: 'SKIPPED', blockedBy: first.body.runId, steps: { notify: { status: 'pending' } } });

    // Another repo is not held up by this one
    const other = await api.request('POST', '/workflow/run', { definition: workflow, input: { ...input, repo: 'acme/other' } });
    await slowCalls(2);

    answer();
    answer();
    expect((await ended(first.body.runId)).status).toBe('SUCCEEDED');
    expect((await ended(other.body.runId)).status).toBe('SUCCEEDED');
    expect((await inbox('overlap')).map((m: any) => m.payload.text)).toEqual(expect.arrayContaining(['acme/overlap released v2.0.0: https://example.test/v2.0.0']));
    expect((await inbox('overlap')).filter((m: any) => m.payload.text.startsWith('acme/overlap '))).toHaveLength(1);

    const history = (await api.request('GET', '/runs?status=SKIPPED&name=release-watcher')).body;
    expect(history.map((run: any) => run.id)).toEqual([second.body.runId]);
  });

  it('queues runs of a stored workflow, runs them in order, and lets a queued one be cancelled', async () => {
    const saved = await api.request('POST', '/workflows', queued('one-at-a-time'));
    expect(saved.status).toBe(201);
    const startStored = async () => (await api.request('POST', '/workflows/one-at-a-time/runs', {})).body.runId as string;

    const first = await startStored();
    await slowCalls(1);
    const second = await startStored();
    const third = await startStored();
    const fourth = await startStored();
    await until(() => result(fourth), body => body.blockedBy === first, 'the last run to be waiting for the first');
    expect((await api.request('GET', '/runs?status=QUEUED&name=one-at-a-time')).body.map((run: any) => run.id)).toEqual([fourth, third, second]);

    expect((await api.request('POST', `/runs/${third}/cancel`)).status).toBe(202);
    expect((await ended(third)).status).toBe('CANCELLED');

    answer();
    expect((await ended(first)).status).toBe('SUCCEEDED');
    await slowCalls(1);
    expect((await result(second)).status).toBe('RUNNING');
    expect((await result(fourth)).status).toBe('QUEUED');
    answer();
    expect((await ended(second)).status).toBe('SUCCEEDED');
    await slowCalls(1);
    answer();
    expect((await ended(fourth)).status).toBe('SUCCEEDED');

    const events = (await api.request('GET', `/runs/${fourth}/events`)).body.map((e: any) => e.type);
    expect(events.slice(0, 2)).toEqual(['RunStarted', 'RunBlocked']);
    expect(events).toContain('RunAdmitted');
  });

  it('refuses to retry a run while another holds its slot', async () => {
    const definition = { ...queued('retry-later'), steps: [{ id: 'call', task: 'http.request', params: { url: '{{ input.url }}' }, dependsOn: [] as string[] }], input: { url: 'string' } };
    const closed = await startTestServer(() => undefined);
    await closed.close();
    const failed = (await api.request('POST', '/workflow/run', { definition, input: { url: `${closed.url}/x` } })).body.runId;
    expect((await ended(failed)).status).toBe('FAILED');

    const holder = (await api.request('POST', '/workflow/run', { definition, input: { url: `${upstream.url}/slow` } })).body.runId;
    await slowCalls(1);

    const refused = await api.request('POST', `/runs/${failed}/retry`);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe(`Run ${holder} is running and holds this workflow's slot ("retry-later"); retry once it has ended`);

    answer();
    expect((await ended(holder)).status).toBe('SUCCEEDED');
    const retried = await api.request('POST', `/runs/${failed}/retry`);
    expect(retried.status).toBe(202);
    expect((await ended(failed)).status).toBe('FAILED');
  });

  it('rejects a bad exclusive setting, and a key that does not resolve, before recording anything', async () => {
    const bad = await api.request('POST', '/workflows', { ...queued('bad'), exclusive: { onOverlap: 'cancel' } });
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual(['exclusive.onOverlap must be one of skip, queue']);

    const definition = { ...queued('keyed'), input: { tags: { type: 'array', default: [] } }, exclusive: { key: '{{ input.tags }}', onOverlap: 'skip' } };
    const unkeyed = await api.request('POST', '/workflow/run', { definition });
    expect(unkeyed.status).toBe(400);
    expect(unkeyed.body).toMatchObject({ message: 'Invalid run input', errors: [expect.stringContaining('exclusive.key must resolve to text')] });
    expect((await api.request('GET', '/runs?name=keyed')).body).toEqual([]);
  });
});
