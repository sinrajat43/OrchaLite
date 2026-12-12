import { MAX_FOR_EACH_ITEMS } from './scheduler';
import { InMemoryRateLimiter } from './rate-limiter';
import { RunInputError, validateWorkflow, WorkflowDefinition, WorkflowDefinitionError, WorkflowStep } from '../orchestrator/workflow-definition';
import { InMemoryRunStore } from '../runs/in-memory-run-store';
import { runWorkflow } from '../testing/run-workflow';
import { until } from '../testing/wait';
import { Task, TaskContext, TaskExecutionError, TerminalTaskError } from '../tasks/task.interface';
import { replay } from '../runs/run-projection';
import { Type } from '@sinclair/typebox';
import { connectionsOf, fakeTask, silentLogger } from '../testing/task-context';

// A task with a real schema, to check validation of params
const typed: Task = {
  paramsSchema: Type.Object(
    { url: Type.String({ pattern: '^https?://' }), retries: Type.Optional(Type.Integer({ maximum: 5, default: 1 })) },
    { additionalProperties: false }
  ),
  outputSchema: Type.Any(),
  validate: params => (params.url === 'http://forbidden' ? ['params.url is forbidden'] : []),
  execute: async ({ params }) => params,
};

const lookup = (tasks: Record<string, Task>) => new Map(Object.entries(tasks));
const quiet = { createLogger: () => silentLogger };

const step = (
  id: string,
  task: string,
  dependsOn: string[] = [],
  params?: any,
  control: Pick<WorkflowStep, 'when' | 'forEach'> = {}
): WorkflowStep => ({ id, task, params, dependsOn, ...control });

const workflow = (steps: WorkflowStep[], input?: WorkflowDefinition['input']): WorkflowDefinition => ({
  name: 'test',
  input,
  steps,
});

// Returns its params, so a test can see exactly what a step received
const echo = fakeTask(async ({ params }) => params);
const anyTasks = lookup({ t: echo });

const issuesOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowDefinitionError);
    return (error as WorkflowDefinitionError).issues;
  }
  throw new Error('Expected WorkflowDefinitionError');
};

const outputs = (results: { steps: Record<string, { output?: unknown }> }) =>
  Object.fromEntries(Object.entries(results.steps).map(([id, result]) => [id, result.output]));

describe('validateWorkflow', () => {
  const validate = (steps: WorkflowStep[], input?: WorkflowDefinition['input']) =>
    validateWorkflow(workflow(steps, input), anyTasks);

  it('accepts a valid DAG regardless of declaration order', () => {
    expect(() => validate([step('c', 't', ['a', 'b']), step('b', 't', ['a']), step('a', 't')])).not.toThrow();
  });

  it('rejects duplicate step ids', () => {
    expect(issuesOf(() => validate([step('a', 't'), step('a', 't')]))).toEqual(['Duplicate step id "a"']);
  });

  it('rejects dependencies on unknown steps', () => {
    expect(issuesOf(() => validate([step('a', 't', ['missing'])]))).toEqual([
      'Step "a" depends on unknown step "missing"',
    ]);
  });

  it('rejects cycles and names only the steps involved', () => {
    const issues = issuesOf(() => validate([step('a', 't', ['b']), step('b', 't', ['a']), step('c', 't')]));
    expect(issues).toEqual(['Circular dependency involving steps: a, b']);
  });

  it('rejects a step that depends on itself', () => {
    expect(issuesOf(() => validate([step('a', 't', ['a'])]))).toEqual(['Circular dependency involving steps: a']);
  });

  it('rejects unknown tasks', () => {
    expect(issuesOf(() => validate([step('a', 'nope')]))).toEqual(['Step "a" uses unknown task "nope"']);
  });

  it('reports every issue at once', () => {
    const issues = issuesOf(() =>
      validate([step('a', 't'), step('a', 'nope'), step('b', 't', ['missing'], { x: '{{ ( }}' })])
    );
    expect(issues).toHaveLength(4);
  });

  it('rejects invalid expressions, naming the step and param', () => {
    const [issue] = issuesOf(() => validate([step('a', 't', [], { query: { q: '{{ input. }}' } })], { org: 'string' }));
    expect(issue).toMatch(/^Step "a" params\.query\.q: invalid expression/);
  });

  it('allows references to direct and indirect dependencies', () => {
    expect(() =>
      validate([
        step('a', 't'),
        step('b', 't', ['a']),
        step('c', 't', ['b'], { x: '{{ steps.a.output }}', y: '{{ steps.b.output }}' }),
      ])
    ).not.toThrow();
  });

  it('rejects references to steps that are not upstream, or do not exist', () => {
    const issues = issuesOf(() =>
      validate([
        step('a', 't'),
        step('b', 't', [], { x: '{{ steps.a.output }}' }),
        step('c', 't', ['a'], { y: 'id: {{ steps.nope.output }}' }),
      ])
    );
    expect(issues).toEqual([
      'Step "b" params.x references step "a", which it does not depend on',
      'Step "c" params.y references unknown step "nope"',
    ]);
  });

  it('rejects references to undeclared input', () => {
    expect(issuesOf(() => validate([step('a', 't', [], { x: '{{ input.org }}' })]))).toEqual([
      'Step "a" params.x references undeclared input "org"',
    ]);
  });

  it("checks params against the task's schema, skipping values that are expressions", () => {
    const tasks = lookup({ typed });
    const check = (params: object) => () =>
      validateWorkflow(workflow([step('a', 'typed', [], params)], { u: 'string' }), tasks);

    expect(issuesOf(check({ url: 'ftp://x', retries: 9, extra: 1 }))).toEqual([
      'Step "a" params must NOT have additional properties',
      'Step "a" params.url must match pattern "^https?://"',
      'Step "a" params.retries must be <= 5',
    ]);
    expect(issuesOf(check({}))).toEqual(["Step \"a\" params must have required property 'url'"]);
    expect(() => check({ url: '{{ input.u }}' })()).not.toThrow();
    expect(() => check({ url: 'https://{{ input.u }}' })()).not.toThrow();
  });

  it("runs the task's own checks", () => {
    expect(issuesOf(() => validateWorkflow(workflow([step('a', 'typed', [], { url: 'http://forbidden' })]), lookup({ typed })))).toEqual([
      'Step "a" params.url is forbidden',
    ]);
  });

  it('requires when and forEach to be single expressions', () => {
    expect(
      issuesOf(() => validate([step('a', 't', [], {}, { when: 'true' }), step('b', 't', [], {}, { forEach: 'x {{ input }}' })]))
    ).toEqual([
      'Step "a" when must be a single {{ ... }} expression',
      'Step "b" forEach must be a single {{ ... }} expression',
    ]);
  });

  it('checks the references in when and forEach like params', () => {
    expect(
      issuesOf(() => validate([step('a', 't'), step('b', 't', [], {}, { when: '{{ steps.a.output }}', forEach: '{{ input.list }}' })]))
    ).toEqual([
      'Step "b" when references step "a", which it does not depend on',
      'Step "b" forEach references undeclared input "list"',
    ]);
  });

  it('lets only forEach steps read item and index', () => {
    expect(() =>
      validate([step('a', 't', [], { url: '{{ item.url }}', n: '{{ index }}' }, { forEach: '{{ input.list }}' })], { list: 'array' })
    ).not.toThrow();
    expect(issuesOf(() => validate([step('a', 't', [], { url: '{{ item.url }}' })]))).toEqual([
      'Step "a" params.url: unknown name "item"; expressions start from input, steps',
    ]);
    expect(issuesOf(() => validate([step('a', 't', [], {}, { forEach: '{{ item }}' })]))[0]).toContain('unknown name "item"');
  });

  it('rejects unknown input types and invalid input schemas', () => {
    const issues = issuesOf(() => validate([step('a', 't')], { a: 'text', b: { type: 'nope' } }));
    expect(issues[0]).toContain('input.a: unknown type "text"');
    expect(issues[1]).toContain('input: invalid schema');
  });
});

describe('runWorkflow', () => {
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('wires each step to earlier outputs and run input through expressions', async () => {
    const tasks = lookup({
      one: fakeTask(async () => 1),
      add: fakeTask(async ({ params }: TaskContext<{ a: number; b: number }>) => params.a + params.b),
    });

    const results = await runWorkflow(
      workflow(
        [
          step('a', 'one'),
          step('b', 'add', ['a'], { a: '{{ steps.a.output }}', b: '{{ input.n }}' }),
          step('c', 'add', ['b'], { a: '{{ steps.b.output }}', b: 3 }),
        ],
        { n: 'number' }
      ),
      tasks,
      { ...quiet, input: { n: 2 } }
    );

    expect(outputs(results)).toEqual({ a: 1, b: 3, c: 6 });
    expect(results.steps.a.status).toBe('succeeded');
  });

  it('runs each step of a diamond once, after all of its dependencies', async () => {
    const calls: string[] = [];
    const record = fakeTask(async ({ params }: TaskContext<{ name: string; value?: unknown }>) => {
      calls.push(params.name);
      return params.value;
    });

    const results = await runWorkflow(
      workflow([
        step('d', 't', ['b', 'c'], { name: 'join', value: '{{ [steps.b.output, steps.c.output] }}' }),
        step('b', 't', ['a'], { name: 'left', value: 'l' }),
        step('c', 't', ['a'], { name: 'right', value: '{{ steps.a.output }}' }),
        step('a', 't', [], { name: 'root', value: 'r' }),
      ]),
      lookup({ t: record }),
      quiet
    );

    expect(calls).toHaveLength(4);
    expect(calls[0]).toBe('root');
    expect(calls[3]).toBe('join');
    expect(results.steps.d.output).toEqual(['l', 'r']);
  });

  it('lets steps depend on tasks that return falsy values', async () => {
    const tasks = lookup({ nothing: fakeTask(async () => undefined), zero: fakeTask(async () => 0), echo });

    const results = await runWorkflow(
      workflow([step('a', 'nothing'), step('b', 'zero', ['a']), step('c', 'echo', ['a', 'b'], { b: '{{ steps.b.output }}' })]),
      tasks,
      quiet
    );

    expect(results.steps.c.output).toEqual({ b: 0 });
  });

  it('shows a step only the outputs of its upstream steps', async () => {
    const results = await runWorkflow(
      workflow([step('a', 't', [], { v: 'a' }), step('b', 't', [], { v: 'b' }), step('c', 't', ['a'], { scope: '{{ $$ }}' })]),
      anyTasks,
      quiet
    );

    expect(results.steps.c.output).toEqual({ scope: { input: {}, steps: { a: { output: { v: 'a' } } } } });
  });

  it('rejects an invalid definition before running any task', async () => {
    const execute = jest.fn(async () => 1);

    await expect(
      runWorkflow(workflow([step('a', 't'), step('b', 't', ['missing'])]), lookup({ t: fakeTask(execute) }), quiet)
    ).rejects.toBeInstanceOf(WorkflowDefinitionError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('validates run input, fills in defaults and leaves the caller\'s object alone', async () => {
    const definition = workflow([step('a', 't', [], { org: '{{ input.org }}', min: '{{ input.min }}' })], {
      org: 'string',
      min: { type: 'integer', default: 10 },
    });
    const input = { org: 'nestjs' };

    const results = await runWorkflow(definition, anyTasks, { ...quiet, input });
    expect(results.steps.a.output).toEqual({ org: 'nestjs', min: 10 });
    expect(input).toEqual({ org: 'nestjs' });

    const error = await runWorkflow(definition, anyTasks, { ...quiet, input: { min: 'x', extra: 1 } }).catch(e => e);
    expect(error).toBeInstanceOf(RunInputError);
    expect(error.issues).toEqual([
      "input must have required property 'org'",
      'input must NOT have additional properties',
      'input.min must be integer',
    ]);
  });

  it('reports a task failure by step and stops later steps', async () => {
    const after = jest.fn(async () => 1);
    const tasks = lookup({
      boom: fakeTask(async () => {
        throw new Error('kaput');
      }),
      after: fakeTask(after),
    });

    const run = runWorkflow(workflow([step('a', 'boom'), step('b', 'after', ['a'])]), tasks, quiet);

    await expect(run).rejects.toBeInstanceOf(TaskExecutionError);
    await expect(run).rejects.toMatchObject({
      taskId: 'a',
      taskName: 'boom',
      message: 'Task execution failed: kaput',
    });
    expect(after).not.toHaveBeenCalled();
  });

  it('fails the step when an expression fails while its params are resolved', async () => {
    await expect(runWorkflow(workflow([step('a', 't', [], { x: '{{ $error("nope") }}' })]), anyTasks, quiet)).rejects.toMatchObject({
      name: 'TaskExecutionError',
      taskId: 'a',
      message: 'Could not resolve params: params.x: expression "$error("nope")" failed: nope',
    });
  });

  it('validates resolved params before the task runs, filling in defaults', async () => {
    const definition = workflow([step('a', 'typed', [], { url: '{{ input.u }}' })], { u: 'string' });

    const ok = await runWorkflow(definition, lookup({ typed }), { ...quiet, input: { u: 'https://x' } });
    expect(ok.steps.a.output).toEqual({ url: 'https://x', retries: 1 });

    await expect(runWorkflow(definition, lookup({ typed }), { ...quiet, input: { u: 'nope' } })).rejects.toMatchObject({
      name: 'TaskExecutionError',
      taskId: 'a',
      message: 'Invalid params: params.url must match pattern "^https?://"',
    });
  });

  it('skips a step whose when is false, and everything downstream of it', async () => {
    const execute = jest.fn(async ({ params }: TaskContext) => params);
    const t = fakeTask(execute);

    const results = await runWorkflow(
      workflow(
        [
          step('a', 't', [], { v: 1 }),
          step('b', 't', ['a'], { v: 2 }, { when: '{{ steps.a.output.v > input.min }}' }),
          step('c', 't', ['b']),
          step('d', 't', ['a'], { v: 4 }, { when: '{{ steps.a.output.v = 1 }}' }),
        ],
        { min: 'number' }
      ),
      lookup({ t }),
      { ...quiet, input: { min: 5 } }
    );

    expect(results.steps).toEqual({
      a: { status: 'succeeded', output: { v: 1 } },
      b: { status: 'skipped', reason: 'when was false' },
      c: { status: 'skipped', reason: 'dependency "b" was skipped' },
      d: { status: 'succeeded', output: { v: 4 } },
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('runs a forEach step once per item, in order, with item, index and a key per item', async () => {
    const execute = jest.fn(async ({ params }: TaskContext) => params);

    const results = await runWorkflow(
      workflow(
        [step('a', 't', [], { url: '{{ item }}', n: '{{ index }}', base: '{{ input.base }}' }, { forEach: '{{ input.urls }}' })],
        { urls: 'array', base: 'string' }
      ),
      lookup({ t: fakeTask(execute) }),
      { ...quiet, runId: 'r', input: { urls: ['x', 'y'], base: 'b' } }
    );

    expect(results.steps.a).toEqual({
      status: 'succeeded',
      iterations: 2,
      output: [{ url: 'x', n: 0, base: 'b' }, { url: 'y', n: 1, base: 'b' }],
    });
    const keys = (execute.mock.calls as unknown as [TaskContext][]).map(([ctx]) => ctx.idempotencyKey);
    expect(keys).toEqual(['r:a:0', 'r:a:1']);
  });

  it('treats a single forEach value as one item and no value as none', async () => {
    const run = (forEach: string) =>
      runWorkflow(workflow([step('a', 't', [], { v: '{{ item }}' }, { forEach })]), anyTasks, quiet);

    expect((await run('{{ {"x": 1} }}')).steps.a).toMatchObject({ iterations: 1, output: [{ v: { x: 1 } }] });
    expect((await run('{{ [1, 2][$ > 5] }}')).steps.a).toEqual({ status: 'succeeded', iterations: 0, output: [] });
  });

  it('names the item that failed, and bounds forEach', async () => {
    const tasks = lookup({
      t: fakeTask(async ({ params }: TaskContext<{ v: number }>) => {
        if (params.v === 2) throw new Error('two');
        return params.v;
      }),
    });

    await expect(
      runWorkflow(workflow([step('a', 't', [], { v: '{{ item }}' }, { forEach: '{{ [1, 2, 3] }}' })]), tasks, quiet)
    ).rejects.toMatchObject({ message: 'Task execution failed [item 1]: two' });

    await expect(
      runWorkflow(workflow([step('a', 't', [], {}, { forEach: `{{ [1..${MAX_FOR_EACH_ITEMS + 1}] }}` })]), anyTasks, quiet)
    ).rejects.toMatchObject({ message: `forEach produced ${MAX_FOR_EACH_ITEMS + 1} items; the limit is ${MAX_FOR_EACH_ITEMS}` });
  });

  it('hands tasks the connections, and fails clearly without them', async () => {
    const github = { name: 'github', type: 'http' as const, baseUrl: 'https://api.github.com', headers: { a: 'b' }, query: {} };
    const t = fakeTask(async ({ connections }) => connections.get('github'));

    const results = await runWorkflow(workflow([step('a', 't')]), lookup({ t }), { ...quiet, connections: connectionsOf(github) });
    expect(results.steps.a.output).toEqual(github);

    await expect(runWorkflow(workflow([step('a', 't')]), lookup({ t }), quiet)).rejects.toMatchObject({
      message: 'Task execution failed: Connection "github" is not available: no connections are configured',
    });
  });

  it('hands each step a context for its first attempt', async () => {
    const execute = jest.fn(async () => 1);
    const contexts: string[] = [];

    await runWorkflow(workflow([step('a', 't', [], { n: 1 }), step('b', 't', ['a'])]), lookup({ t: fakeTask(execute) }), {
      runId: 'run-1',
      createLogger: context => {
        contexts.push(context);
        return silentLogger;
      },
    });

    const [[first], [second]] = execute.mock.calls as unknown as [TaskContext][];
    expect(first).toMatchObject({ params: { n: 1 }, attempt: 1, idempotencyKey: 'run-1:a' });
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(first.signal.aborted).toBe(false);
    expect(second).toMatchObject({ params: {}, idempotencyKey: 'run-1:b' });
    expect(contexts).toEqual(['t run=run-1 step=a', 't run=run-1 step=b']);
  });

  it('gives each run its own id', async () => {
    const first = await runWorkflow(workflow([step('a', 't')]), anyTasks, quiet);
    const second = await runWorkflow(workflow([step('a', 't')]), anyTasks, quiet);

    expect(first.runId).not.toBe(second.runId);
  });

  it("records the run and each step on the run's timeline, in order", async () => {
    const boom = fakeTask(async () => {
      throw new Error('kaput');
    });
    const store = new InMemoryRunStore();

    await expect(
      runWorkflow(
        workflow(
          [
            step('a', 't', [], { n: '{{ input.n }}' }),
            step('skip', 't', ['a'], undefined, { when: '{{ false }}' }),
            step('b', 'boom', ['skip']),
            step('c', 'boom', ['a']),
          ],
          { n: { type: 'integer', default: 3 } }
        ),
        lookup({ t: echo, boom }),
        { ...quiet, store, runId: 'r' }
      )
    ).rejects.toBeInstanceOf(TaskExecutionError);

    const events = await store.getEvents('r');
    expect(events.map(e => [e.type, e.data.stepId].filter(Boolean).join(' '))).toEqual([
      'RunStarted',
      'StepStarted a',
      'StepSucceeded a',
      'StepStarted skip',
      'StepSkipped skip',
      'StepStarted b',
      'StepSkipped b',
      'StepStarted c',
      'StepFailed c',
      'RunFailed',
    ]);
    expect(events[0].data.input).toEqual({ n: 3 });
    expect(events[2].data.output).toEqual({ n: 3 });
    expect(events[4].data.reason).toBe('when was false');
    expect(events[6].data.reason).toBe('dependency "skip" was skipped');
    expect(events[8].data.error).toBe('Task execution failed: kaput');
    expect(events[9].data).toEqual({ failedStepId: 'c', error: 'Task execution failed: kaput' });
  });
});

describe('failure semantics', () => {
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  const fast = { maxAttempts: 3, backoffMs: 1, maxBackoffMs: 2 };
  const failing = (times: number, error: () => Error = () => new Error('flaky')) => {
    const attempts: number[] = [];
    const keys: string[] = [];
    const task = fakeTask(async ({ attempt, idempotencyKey }) => {
      attempts.push(attempt);
      keys.push(idempotencyKey);
      if (attempts.length <= times) throw error();
      return 'done';
    });
    return { task, attempts, keys };
  };

  it('retries a retryable failure with a stable idempotency key, counting attempts', async () => {
    const { task, attempts, keys } = failing(2);
    const store = new InMemoryRunStore();

    const results = await runWorkflow(workflow([step('a', 't')].map(s => ({ ...s, retry: fast }))), lookup({ t: task }), { ...quiet, runId: 'r', store });

    expect(results.steps.a).toEqual({ status: 'succeeded', output: 'done', retries: 2 });
    expect(attempts).toEqual([1, 2, 3]);
    expect(new Set(keys)).toEqual(new Set(['r:a']));
    const retries = (await store.getEvents('r')).filter(e => e.type === 'StepRetryScheduled');
    expect(retries.map(e => [e.data.attempt, e.data.error])).toEqual([[1, 'Task execution failed: flaky'], [2, 'Task execution failed: flaky']]);
  });

  it('does not retry without a policy', async () => {
    const { task, attempts } = failing(5);
    const store = new InMemoryRunStore();
    await expect(runWorkflow(workflow([step('a', 't')]), lookup({ t: task }), { ...quiet, runId: 'r', store })).rejects.toBeInstanceOf(TaskExecutionError);
    expect(attempts).toEqual([1]);
    expect((await store.getRun('r')).steps[0].status).toBe('FAILED');
  });

  it('does not retry a terminal error', async () => {
    const { task, attempts } = failing(5, () => new TerminalTaskError('rejected'));
    const store = new InMemoryRunStore();
    await expect(
      runWorkflow(workflow([{ ...step('a', 't'), retry: fast }]), lookup({ t: task }), { ...quiet, runId: 'r', store })
    ).rejects.toMatchObject({ message: 'Task execution failed: rejected' });
    expect(attempts).toEqual([1]);
    expect((await store.getRun('r')).steps[0].status).toBe('FAILED');
  });

  it('does not retry params that cannot resolve', async () => {
    const store = new InMemoryRunStore();
    await expect(
      runWorkflow(workflow([{ ...step('a', 't', [], { x: '{{ $error("nope") }}' }), retry: fast }]), anyTasks, { ...quiet, runId: 'r', store })
    ).rejects.toBeInstanceOf(TaskExecutionError);
    expect((await store.getStepRun('r:a')).failures).toBeUndefined();
  });

  it('dead-letters a step that runs out of attempts', async () => {
    const { task, attempts } = failing(99);
    const store = new InMemoryRunStore();

    await expect(
      runWorkflow(workflow([{ ...step('a', 't'), retry: fast }, step('b', 't', ['a'])]), lookup({ t: task }), { ...quiet, runId: 'r', store })
    ).rejects.toMatchObject({ taskId: 'a', message: 'Gave up after 3 attempts: Task execution failed: flaky' });

    expect(attempts).toEqual([1, 2, 3]);
    const run = await store.getRun('r');
    expect(run).toMatchObject({ status: 'FAILED', failedStepId: 'a', steps: [{ id: 'a', status: 'DEAD_LETTERED', retries: 2 }, { id: 'b', status: 'SKIPPED' }] });
    expect(await store.listDeadLetters(5)).toMatchObject([{ id: 'r:a', status: 'DEAD_LETTERED', failures: [{ attempt: 1 }, { attempt: 2 }] }]);
    expect(replay(await store.getEvents('r'))).toEqual(run);
  });

  it('retries one forEach item without repeating the others', async () => {
    const calls: number[] = [];
    let failed = false;
    const task = fakeTask(async ({ params }: TaskContext<{ v: number }>) => {
      calls.push(params.v);
      if (params.v === 2 && !failed) {
        failed = true;
        throw new Error('once');
      }
      return params.v;
    });

    const results = await runWorkflow(
      workflow([{ ...step('a', 't', [], { v: '{{ item }}' }, { forEach: '{{ [1, 2, 3] }}' }), retry: fast }]),
      lookup({ t: task }),
      quiet
    );

    expect(results.steps.a).toMatchObject({ output: [1, 2, 3], iterations: 3 });
    expect([...calls].sort()).toEqual([1, 2, 2, 3]);
  });

  it('times out a task that ignores its signal, aborting the signal and freeing the slot', async () => {
    let signal: AbortSignal;
    const never = fakeTask(({ signal: s }) => {
      signal = s;
      return new Promise(() => undefined);
    });

    await expect(
      runWorkflow(workflow([{ ...step('a', 't'), timeoutMs: 30, onInterrupted: 'rerun' }]), lookup({ t: never }), quiet)
    ).rejects.toMatchObject({ message: 'Task execution failed: Timed out after 30 ms' });
    expect(signal.aborted).toBe(true);
  });

  it('retries after a timeout', async () => {
    let calls = 0;
    const slowThenFast = fakeTask(async () => (++calls === 1 ? new Promise(() => undefined) : 'ok'));

    const results = await runWorkflow(workflow([{ ...step('a', 't'), timeoutMs: 30, retry: fast, onInterrupted: 'rerun' }]), lookup({ t: slowThenFast }), quiet);

    expect(results.steps.a).toMatchObject({ output: 'ok', retries: 1 });
  });

  it('rejects a bad retry policy at submit time', () => {
    expect(issuesOf(() => validateWorkflow(workflow([{ ...step('a', 't'), retry: { backoffMs: 5 } as any }]), anyTasks))).toEqual([
      "Step \"a\" retry must have required property 'maxAttempts'",
    ]);
  });

  it('computes exponential backoff, capped, with half of it random', () => {
    const { backoffMs } = jest.requireActual('./worker');
    const policy = { maxAttempts: 9, backoffMs: 100, multiplier: 2, maxBackoffMs: 500 };
    expect([1, 2, 3, 4].map(n => backoffMs(policy, n, () => 1))).toEqual([100, 200, 400, 500]);
    expect([1, 2, 3, 4].map(n => backoffMs(policy, n, () => 0))).toEqual([50, 100, 200, 250]);
  });

  it('dead-letters a step whose workers keep vanishing', async () => {
    const { InMemoryStepQueue } = jest.requireActual('./in-memory-step-queue');
    const { EngineSignals } = jest.requireActual('./engine-signals');
    const { Worker } = jest.requireActual('./worker');
    const store = new InMemoryRunStore();
    const queue = new InMemoryStepQueue();
    const execute = jest.fn(async () => 1);
    await store.insertStepRuns([{ id: 'r:a', runId: 'r', stepId: 'a', task: 't', status: 'RUNNING', version: 1, fence: 5 }]);
    await queue.enqueue({ id: 'r:a', runId: 'r' });

    const worker = new Worker({ store, queue, tasks: lookup({ t: fakeTask(execute) }), signals: new EngineSignals(), connections: null, limiter: null, createLogger: () => silentLogger, options: { leaseMs: 1000, workerSlots: 1, workerPollMs: 2, defaultStepTimeoutMs: 1000, maxLostDeliveries: 5 } });
    worker.start();
    while ((await store.getStepRun('r:a')).status === 'RUNNING') await new Promise(resolve => setTimeout(resolve, 2));
    await worker.stop();

    expect(await store.getStepRun('r:a')).toMatchObject({ status: 'DEAD_LETTERED', error: expect.stringContaining('5 deliveries') });
    expect(execute).not.toHaveBeenCalled();
    expect(await queue.claim('w', 1000)).toBeNull();
  });
});

describe('a scheduler dying between its two writes', () => {
  it.each([2, 3, 4])('carries on when the summary missed event %i', async lostSeq => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const store = new InMemoryRunStore();
    const saveSummary = store.saveSummary.bind(store);
    // The event landed and the summary write did not, as if the process died in between
    let lost = false;
    jest.spyOn(store, 'saveSummary').mockImplementation(async (summary, expected) => {
      if (summary.lastSeq !== lostSeq || lost) return saveSummary(summary, expected);
      lost = true;
      return true;
    });

    const results = await runWorkflow(workflow([step('a', 't', [], { v: 1 })]), anyTasks, { ...quiet, store, runId: 'r' });

    expect(results.status).toBe('SUCCEEDED');
    expect((await store.getEvents('r')).map(e => e.type)).toEqual(['RunStarted', 'StepStarted', 'StepSucceeded', 'RunSucceeded']);
    jest.restoreAllMocks();
  });
});

describe('parallelism', () => {
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  /** A task that tracks how many of it run at once */
  const tracked = (ms = 5) => {
    let current = 0;
    const stats = { peak: 0, calls: 0 };
    const task = fakeTask(async ({ params }) => {
      stats.calls++;
      stats.peak = Math.max(stats.peak, ++current);
      await new Promise(resolve => setTimeout(resolve, ms));
      current--;
      return params;
    });
    return { task, stats };
  };

  it('runs independent steps at the same time', async () => {
    // Each step waits for the other two to have started, so this can only finish if all three overlap
    let started = 0;
    let allStarted: () => void;
    const together = new Promise<void>(resolve => (allStarted = resolve));
    const task = fakeTask(async () => {
      if (++started === 3) allStarted();
      await together;
    });

    await runWorkflow(workflow([step('a', 't'), step('b', 't'), step('c', 't')]), lookup({ t: task }), { ...quiet, workerSlots: 4 });

    expect(started).toBe(3);
  });

  it('keeps forEach outputs in item order, whatever order they finish in', async () => {
    const task = fakeTask(async ({ params }: TaskContext<{ v: number }>) => {
      await new Promise(resolve => setTimeout(resolve, 30 - params.v * 10));
      return params.v;
    });

    const results = await runWorkflow(
      workflow([step('a', 't', [], { v: '{{ item }}' }, { forEach: '{{ [0, 1, 2] }}' })]),
      lookup({ t: task }),
      { ...quiet, workerSlots: 3 }
    );

    expect(results.steps.a).toMatchObject({ output: [0, 1, 2], iterations: 3 });
  });

  it('respects a forEach step\'s concurrency', async () => {
    const { task, stats } = tracked();

    await runWorkflow(
      workflow([{ ...step('a', 't', [], { v: '{{ item }}' }, { forEach: '{{ [1..30] }}' }), concurrency: 3 }]),
      lookup({ t: task }),
      { ...quiet, workerSlots: 10 }
    );

    expect(stats.calls).toBe(30);
    expect(stats.peak).toBeLessThanOrEqual(3);
  });

  it('respects a workflow\'s concurrency across its steps', async () => {
    const { task, stats } = tracked();
    const definition = { ...workflow([step('a', 't'), step('b', 't'), step('c', 't'), step('d', 't'), step('e', 't')]), concurrency: 2 };

    await runWorkflow(definition, lookup({ t: task }), { ...quiet, workerSlots: 10 });

    expect(stats.calls).toBe(5);
    expect(stats.peak).toBeLessThanOrEqual(2);
  });

  it('stops new work after a failure, lets running work finish, and fails the run', async () => {
    const finished: string[] = [];
    const store = new InMemoryRunStore();
    const task = fakeTask(async ({ params }: TaskContext<{ name: string; fail?: boolean }>) => {
      if (params.fail) throw new Error('boom');
      // Finish only once the other step's failure is on record, so the order is not left to chance
      if (params.name === 'slow') await until(() => store.getStepRun('r:bad'), row => row?.status === 'FAILED', 'the other step to fail');
      finished.push(params.name);
    });

    await expect(
      runWorkflow(
        workflow([step('slow', 't', [], { name: 'slow' }), step('bad', 't', [], { name: 'bad', fail: true }), step('after', 't', ['slow'], { name: 'after' })]),
        lookup({ t: task }),
        { ...quiet, workerSlots: 4, store, runId: 'r' }
      )
    ).rejects.toMatchObject({ taskId: 'bad' });

    expect(finished).toEqual(['slow']);
    const run = await store.getRun('r');
    expect(run.status).toBe('FAILED');
    expect(run.steps.map(s => s.status).sort()).toEqual(['FAILED', 'SKIPPED', 'SUCCEEDED']);
  });

  it('rejects concurrency on a step that is not a forEach', () => {
    expect(issuesOf(() => validateWorkflow(workflow([{ ...step('a', 't'), concurrency: 2 }]), anyTasks))).toEqual([
      'Step "a" concurrency only applies to a forEach step',
    ]);
  });

  describe('rate limits', () => {
    const limited = { name: 'api', type: 'http' as const, baseUrl: 'http://x', headers: {}, query: {}, rateLimit: { perSecond: 50 } };
    const usingConnection = (at: number[]) =>
      fakeTask(async ({ connections }) => {
        await connections.get('api');
        at.push(Date.now());
      });

    it('spaces out calls that use a connection, without failing or using up attempts', async () => {
      const at: number[] = [];
      const store = new InMemoryRunStore();

      await runWorkflow(
        workflow([step('a', 't', [], {}, { forEach: '{{ [1..10] }}' })]),
        lookup({ t: usingConnection(at) }),
        { ...quiet, workerSlots: 5, connections: connectionsOf(limited), store, runId: 'r' }
      );

      expect(at).toHaveLength(10);
      // 10 calls at 50 per second take at least 9 gaps of 20 ms
      expect(Math.max(...at) - Math.min(...at)).toBeGreaterThanOrEqual(150);
      const rows = await store.listStepRuns('r');
      expect(rows.filter(r => r.failures?.length)).toEqual([]);
    });

    it('spends one call per execution, however often a task looks the connection up', async () => {
      const limiter = new InMemoryRateLimiter();
      const acquire = jest.spyOn(limiter, 'acquire');
      const task = fakeTask(async ({ connections }) => {
        await connections.get('api');
        await connections.get('api');
      });

      await runWorkflow(workflow([step('a', 't')]), lookup({ t: task }), { ...quiet, connections: connectionsOf(limited), limiter });

      expect(acquire).toHaveBeenCalledTimes(1);
    });
  });
});

describe('compensation', () => {
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  const undoable = (id: string, deps: string[] = []) => ({
    ...step(id, 'do', deps, { name: id }),
    compensate: { task: 'undo', params: { name: id, had: `{{ steps.${id}.output }}` }, retry: { maxAttempts: 2, backoffMs: 1 } },
  });
  const actions = () => {
    const log: string[] = [];
    return {
      log,
      tasks: lookup({
        do: fakeTask(async ({ params }: TaskContext<{ name: string }>) => {
          log.push(`do ${params.name}`);
          return `output of ${params.name}`;
        }),
        undo: fakeTask(async ({ params }: TaskContext<{ name: string; had: string }>) => {
          log.push(`undo ${params.name} (${params.had})`);
        }),
        boom: fakeTask(async () => {
          throw new Error('kaput');
        }),
      }),
    };
  };

  it('undoes finished steps latest first, each after everything built on it', async () => {
    const { log, tasks } = actions();
    const store = new InMemoryRunStore();

    await expect(
      runWorkflow(workflow([undoable('a'), undoable('b', ['a']), undoable('c', ['b']), step('fail', 'boom', ['c'])]), tasks, { ...quiet, store, runId: 'r', workerSlots: 4 })
    ).rejects.toMatchObject({ taskId: 'fail' });

    expect(log).toEqual(['do a', 'do b', 'do c', 'undo c (output of c)', 'undo b (output of b)', 'undo a (output of a)']);
    const run = await store.getRun('r');
    expect(run).toMatchObject({ status: 'COMPENSATED', failedStepId: 'fail', error: 'Task execution failed: kaput' });
    expect(run.steps.map(s => s.compensation)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED', undefined]);
    expect(replay(await store.getEvents('r'))).toEqual(run);
  });

  it('only undoes steps that finished, and that say how', async () => {
    const { log, tasks } = actions();
    const store = new InMemoryRunStore();

    await expect(
      runWorkflow(workflow([undoable('a'), step('plain', 'do', ['a'], { name: 'plain' }), step('fail', 'boom', ['plain']), undoable('never', ['fail'])]), tasks, { ...quiet, store, runId: 'r' })
    ).rejects.toBeInstanceOf(TaskExecutionError);

    expect(log).toEqual(['do a', 'do plain', 'undo a (output of a)']);
  });

  it('simply fails when there is nothing to undo', async () => {
    const { tasks } = actions();
    const store = new InMemoryRunStore();

    await expect(runWorkflow(workflow([step('fail', 'boom')]), tasks, { ...quiet, store, runId: 'r' })).rejects.toBeInstanceOf(TaskExecutionError);

    expect((await store.getRun('r')).status).toBe('FAILED');
  });

  it('retries an undo and stops the way back if it cannot, leaving the run for a person', async () => {
    const log: string[] = [];
    const tasks = lookup({
      do: fakeTask(async () => 1),
      undo: fakeTask(async ({ params }: TaskContext<{ name: string }>) => {
        log.push(params.name);
        if (params.name === 'b') throw new Error('stuck');
      }),
      boom: fakeTask(async () => {
        throw new Error('kaput');
      }),
    });
    const store = new InMemoryRunStore();

    await expect(
      runWorkflow(workflow([undoable('a'), undoable('b', ['a']), step('fail', 'boom', ['b'])]), tasks, { ...quiet, store, runId: 'r' })
    ).rejects.toBeInstanceOf(TaskExecutionError);

    expect(log).toEqual(['b', 'b']);
    const run = await store.getRun('r');
    expect(run).toMatchObject({ status: 'COMPENSATION_FAILED', failedStepId: 'fail' });
    expect(run.steps.find(s => s.id === 'b')).toMatchObject({ compensation: 'FAILED', compensationError: expect.stringContaining('stuck') });
    expect(run.steps.find(s => s.id === 'a').compensation).toBeUndefined();
  });

  it('checks a compensation at submit time', () => {
    const issues = issuesOf(() =>
      validateWorkflow(
        workflow([
          step('other', 't'),
          { ...step('a', 't'), compensate: { task: 'missing' } },
          { ...step('b', 't'), compensate: { task: 't', params: { x: '{{ steps.other.output }}', y: '{{ steps.b.output }}' } } },
          { ...step('c', 't', [], {}, { forEach: '{{ [1] }}' }), compensate: { task: 't' } },
          { ...step('d', 't'), compensate: { task: 't', retry: {} as any } },
        ]),
        anyTasks
      )
    );

    expect(issues).toEqual([
      'Step "a" compensate uses unknown task "missing"',
      'Step "b" compensate.params.x references step "other", which it does not depend on',
      'Step "c" compensate cannot be combined with forEach',
      "Step \"d\" compensate.retry must have required property 'maxAttempts'",
    ]);
  });
});

describe('fencing', () => {
  it('drops the result of a worker that a newer one has replaced', async () => {
    const { InMemoryStepQueue } = jest.requireActual('./in-memory-step-queue');
    const { EngineSignals } = jest.requireActual('./engine-signals');
    const { Worker } = jest.requireActual('./worker');
    jest.spyOn(jest.requireActual('@nestjs/common').Logger.prototype, 'warn').mockImplementation(() => undefined);
    const store = new InMemoryRunStore();
    const queue = new InMemoryStepQueue();

    let started: () => void;
    const hasStarted = new Promise<void>(resolve => (started = resolve));
    let finish: () => void;
    const gate = new Promise<void>(resolve => (finish = resolve));
    const tasks = lookup({
      t: fakeTask(async () => {
        started();
        await gate;
        return 'stale';
      }),
    });

    await store.saveSummary(
      { id: 'r', name: 'test', status: 'RUNNING', startedAt: new Date(), definition: workflow([step('a', 't')]), steps: [], lastSeq: 1, execution: 'queue' },
      0
    );
    await store.insertStepRuns([{ id: 'r:a', runId: 'r', stepId: 'a', task: 't', status: 'QUEUED', version: 1, fence: 0 }]);
    await queue.enqueue({ id: 'r:a', runId: 'r' });

    const worker = new Worker({ store, queue, tasks, signals: new EngineSignals(), connections: { get: async () => null }, limiter: null, createLogger: () => silentLogger, options: { leaseMs: 60_000, workerSlots: 1, workerPollMs: 2, defaultStepTimeoutMs: 60_000, maxLostDeliveries: 5 } });
    worker.start();
    await hasStarted;

    // Its lease is gone without it noticing, as with a long pause, and a newer worker has already finished the step
    const replaced = await store.updateStepRun('r:a', {}, { status: 'RUNNING' }, { takeFence: true });
    await store.updateStepRun('r:a', { fence: replaced.fence }, { status: 'SUCCEEDED', output: 'fresh' });

    finish();
    await worker.stop();

    expect(await store.getStepRun('r:a')).toMatchObject({ status: 'SUCCEEDED', output: 'fresh', fence: 2 });
    jest.restoreAllMocks();
  });
});

describe('formatSchemaErrors', () => {
  it('reports a failed anyOf once, and lists the values an enum allows', () => {
    const { formatSchemaErrors, validatorFor } = jest.requireActual('../orchestrator/schema-validator');
    const validate = validatorFor({
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST'] },
        docs: { anyOf: [{ type: 'object' }, { type: 'array' }] },
      },
    });

    validate({ method: 'FETCH', docs: 1 });
    expect(formatSchemaErrors(validate.errors, 'params')).toEqual([
      'params.method must be equal to one of the allowed values: GET, POST',
      'params.docs must match a schema in anyOf',
    ]);
  });
});
