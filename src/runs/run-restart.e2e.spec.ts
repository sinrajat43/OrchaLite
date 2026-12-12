import { startTestApi, TestApi } from '../testing/api-app';
import { until } from '../testing/wait';

describe('run history across a restart', () => {
  let api: TestApi;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    api = await startTestApi();
  }, 60_000);

  afterAll(async () => {
    await api.close();
    jest.restoreAllMocks();
  });

  it("reads a run's full history back after the process restarts", async () => {
    const definition = {
      name: 'restart-demo',
      input: { n: 'integer' },
      steps: [
        { id: 'double', task: 'transform', params: { value: '{{ input.n * 2 }}' }, dependsOn: [] },
        { id: 'off', task: 'transform', params: { value: 1 }, when: '{{ false }}', dependsOn: ['double'] },
      ],
    };

    const accepted = await api.request('POST', '/workflow/run', { definition, input: { n: 21 } });
    expect(accepted.status).toBe(202);
    const { runId } = accepted.body;

    const before = await until(() => api.request('GET', `/runs/${runId}/result`), result => result.body.status !== 'RUNNING', 'the run to finish');
    expect(before.body.status).toBe('SUCCEEDED');
    const eventsBefore = (await api.request('GET', `/runs/${runId}/events`)).body;

    await api.restart();

    expect((await api.request('GET', `/runs/${runId}/result`)).body).toEqual(before.body);
    expect((await api.request('GET', `/runs/${runId}/events`)).body).toEqual(eventsBefore);
    expect(eventsBefore.map((e: { type: string }) => e.type)).toEqual([
      'RunStarted', 'StepStarted', 'StepSucceeded', 'StepStarted', 'StepSkipped', 'RunSucceeded',
    ]);
    expect((await api.request('GET', `/runs/${runId}`)).body).toMatchObject({
      status: 'SUCCEEDED',
      input: { n: 21 },
      steps: [{ id: 'double', status: 'SUCCEEDED' }, { id: 'off', status: 'SKIPPED', reason: 'when was false' }],
    });
    // It did not come from a stored workflow, so it names none, not an empty one
    expect((await api.request('GET', `/runs/${runId}`)).body).not.toHaveProperty('workflow');
    expect((await api.request('GET', `/runs/${runId}/result`)).body).not.toHaveProperty('workflow');
    expect((await api.request('GET', '/runs?limit=50')).body.find((run: { id: string }) => run.id === runId)).not.toHaveProperty('workflow');
  });

  it('stores a definition as it was given, empty objects included', async () => {
    // An empty object is a value: dropped from the stored definition, a required param would go missing
    const definition = {
      name: 'empty-objects',
      input: { options: { type: 'object', default: {} } },
      steps: [{ id: 'keep', task: 'transform', params: { value: { nothing: {}, given: '{{ input.options }}' } }, dependsOn: [] as string[] }],
    };

    const { runId } = (await api.request('POST', '/workflow/run', { definition })).body;
    const done = await until(() => api.request('GET', `/runs/${runId}/result`), result => result.body.status !== 'RUNNING', 'the run to finish');

    expect(done.body).toMatchObject({ status: 'SUCCEEDED', steps: { keep: { output: { nothing: {}, given: {} } } } });
    const stored = (await api.request('GET', `/runs/${runId}`)).body;
    expect(stored.input).toEqual({ options: {} });
    expect(stored.definition.steps[0].params).toEqual(definition.steps[0].params);
  });

  it('applies the version check on a real database', async () => {
    const { MongoRunStore } = await import('./mongo-run-store');
    const store = new MongoRunStore();
    const summary: any = { id: 'occ-demo', name: 'x', status: 'RUNNING', startedAt: new Date(), definition: {}, steps: [], lastSeq: 1 };

    expect(await store.saveSummary(summary, 0)).toBe(true);
    expect(await store.saveSummary({ ...summary, lastSeq: 2 }, 0)).toBe(false);
    expect(await store.saveSummary({ ...summary, lastSeq: 2 }, 1)).toBe(true);
    expect(await store.saveSummary({ ...summary, lastSeq: 3, status: 'FAILED' }, 1)).toBe(false);
    expect(await store.getRun('occ-demo')).toMatchObject({ status: 'RUNNING', lastSeq: 2 });
  });
});
