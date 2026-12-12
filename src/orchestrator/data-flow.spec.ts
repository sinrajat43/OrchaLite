import { Type } from '@sinclair/typebox';
import { compileTemplate, findReferences } from '../expressions/template';
import { Task } from '../tasks/task.interface';
import { checkOutputPath } from './data-flow';
import { validateWorkflow, WorkflowStep } from './workflow-definition';

const task = (outputSchema: any): Task => ({ paramsSchema: Type.Any(), outputSchema, execute: async () => undefined });

const Response = Type.Object({
  status: Type.Integer(),
  body: Type.Unknown(),
  headers: Type.Record(Type.String(), Type.String()),
  timing: Type.Object({ totalMs: Type.Integer() }),
  rows: Type.Array(Type.Object({ id: Type.String() })),
});

const tasks = new Map<string, Task>([
  ['fetch', task(Response)],
  ['count', task(Type.Integer())],
  ['open', task(Type.Unknown())],
  ['list', task(Type.Array(Type.Unknown()))],
  ['maybe', task(Type.Union([Type.Object({}), Type.Null()]))],
  ['either', task(Type.Union([Type.Object({ a: Type.String() }), Type.Object({ b: Type.String() }), Type.Null()]))],
]);

const step = (id: string, taskName: string, dependsOn: string[] = [], extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  task: taskName,
  dependsOn,
  ...extra,
});

const warningsOf = (...steps: WorkflowStep[]) => validateWorkflow({ name: 'test', steps }, tasks).warnings;

const reading = (source: string, expression: string) =>
  warningsOf(step('src', source), step('use', 'open', ['src'], { params: { value: `{{ ${expression} }}` } }));

const outputsOf = (source: string) => {
  const { expressions } = compileTemplate(`{{ ${source} }}`, 'params.x');
  return findReferences(expressions[0].expr, 'params.x', ['item']).outputs;
};

describe('findReferences: fields read from a step output', () => {
  it('collects the plain names after steps.<id>.output', () => {
    expect(outputsOf('steps.a.output.body.id')).toEqual([{ step: 'a', fields: ['body', 'id'] }]);
    expect(outputsOf('$$.steps.a.output.status & steps.b.output.x')).toEqual([
      { step: 'a', fields: ['status'] },
      { step: 'b', fields: ['x'] },
    ]);
  });

  it('follows names through filters and indexes, and stops at anything else', () => {
    expect(outputsOf('steps.a.output.rows[0].id')).toEqual([{ step: 'a', fields: ['rows', 'id'] }]);
    expect(outputsOf('steps.a.output.rows[id = "x"].name')).toEqual([{ step: 'a', fields: ['rows', 'name'] }]);
    expect(outputsOf('steps.a.output.rows.*.id')).toEqual([{ step: 'a', fields: ['rows'] }]);
    expect(outputsOf('steps.a.output.rows.$count(tags).x')).toEqual([{ step: 'a', fields: ['rows'] }]);
  });

  it('reports nothing when no field of the output is named', () => {
    expect(outputsOf('steps.a.output')).toEqual([]);
    expect(outputsOf('steps.a.status')).toEqual([]);
    expect(outputsOf('$count(steps.a.output)')).toEqual([]);
    expect(outputsOf('input.x + item.y')).toEqual([]);
  });
});

describe('checkOutputPath', () => {
  it('passes a path the schema names', () => {
    expect(checkOutputPath('s', 'fetch', Response, ['status'])).toBeUndefined();
    expect(checkOutputPath('s', 'fetch', Response, ['timing', 'totalMs'])).toBeUndefined();
  });

  it('warns about a field the output does not have, listing the ones it has', () => {
    expect(checkOutputPath('s', 'fetch', Response, ['statusCode'])).toBe(
      'reads steps.s.output.statusCode, but the output of fetch has no field "statusCode" (it has: status, body, headers, timing, rows)'
    );
    expect(checkOutputPath('s', 'fetch', Response, ['timing', 'total'])).toBe(
      'reads steps.s.output.timing.total, but steps.s.output.timing has no field "total" (it has: totalMs)'
    );
  });

  it('warns about reading a field of a value that has none', () => {
    expect(checkOutputPath('s', 'count', Type.Integer(), ['value'])).toBe(
      'reads steps.s.output.value, but the output of count is an integer, which has no fields'
    );
    expect(checkOutputPath('s', 'fetch', Response, ['status', 'code'])).toBe(
      'reads steps.s.output.status.code, but steps.s.output.status is an integer, which has no fields'
    );
  });

  it('looks through arrays, as a path maps over their items', () => {
    expect(checkOutputPath('s', 'fetch', Response, ['rows', 'id'])).toBeUndefined();
    expect(checkOutputPath('s', 'fetch', Response, ['rows', 'name'])).toContain('steps.s.output.rows has no field "name" (it has: id)');
    expect(checkOutputPath('s', 'list', Type.Array(Type.Unknown()), ['anything'])).toBeUndefined();
    expect(checkOutputPath('s', 'list', { type: 'array' }, ['anything'])).toBeUndefined();
  });

  it('says nothing where the schema leaves the shape open', () => {
    expect(checkOutputPath('s', 'fetch', Response, ['body', 'data', 'id'])).toBeUndefined();
    expect(checkOutputPath('s', 'fetch', Response, ['headers', 'etag'])).toBeUndefined();
    expect(checkOutputPath('s', 'open', Type.Unknown(), ['x'])).toBeUndefined();
    expect(checkOutputPath('s', 'open', undefined, ['x'])).toBeUndefined();
    expect(checkOutputPath('s', 'maybe', Type.Union([Type.Object({}), Type.Null()]), ['x'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { type: 'object', properties: { a: {} }, additionalProperties: true }, ['b'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { type: 'object', properties: 'bad' }, ['b'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { $ref: '#/definitions/thing' }, ['b'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { allOf: [{ type: 'object', properties: { a: {} } }] }, ['b'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { type: ['object', 'null'] }, ['b'])).toBeUndefined();
  });

  it('warns about a union only when no branch can hold the field', () => {
    const either = tasks.get('either')!.outputSchema;
    expect(checkOutputPath('s', 'either', either, ['a'])).toBeUndefined();
    expect(checkOutputPath('s', 'either', either, ['b'])).toBeUndefined();
    expect(checkOutputPath('s', 'either', either, ['c'])).toBe(
      'reads steps.s.output.c, but the output of either has no field "c" (it has: a, b)'
    );
    // Found in two branches: either shape is possible, so what is under it is not checked
    const twice = { oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object', properties: { a: { type: 'object', properties: { x: {} } } } }] };
    expect(checkOutputPath('s', 'x', twice, ['a', 'y'])).toBeUndefined();
    expect(checkOutputPath('s', 'x', { anyOf: [{ type: 'string' }, { type: 'null' }] }, ['a'])).toContain('is a string, which has no fields');
    expect(checkOutputPath('s', 'x', { type: 'null' }, ['a'])).toContain('is null, which has no fields');
  });
});

describe('validateWorkflow: data-flow warnings', () => {
  it('has none for a definition whose reads fit', () => {
    expect(reading('fetch', 'steps.src.output.status')).toEqual([]);
    expect(reading('fetch', 'steps.src.output.body.anything.at.all')).toEqual([]);
    expect(reading('open', 'steps.src.output.x.y')).toEqual([]);
    expect(reading('maybe', 'steps.src.output.name')).toEqual([]);
  });

  it('warns, without rejecting, when params read a field the upstream task does not produce', () => {
    expect(reading('fetch', 'steps.src.output.statusCode')).toEqual([
      'Step "use" params.value reads steps.src.output.statusCode, but the output of fetch has no field "statusCode" (it has: status, body, headers, timing, rows)',
    ]);
    expect(reading('count', 'steps.src.output.total > 3')).toEqual([
      'Step "use" params.value reads steps.src.output.total, but the output of count is an integer, which has no fields',
    ]);
  });

  it('checks when, forEach and compensate params too', () => {
    const warnings = warningsOf(
      step('src', 'fetch'),
      step('gate', 'open', ['src'], { when: '{{ steps.src.output.okay }}' }),
      step('fan', 'open', ['src'], { forEach: '{{ steps.src.output.items }}', params: { value: '{{ item }}' } }),
      step('undoable', 'fetch', [], { compensate: { task: 'open', params: { value: '{{ steps.undoable.output.id }}' } } })
    );
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toMatch(/^Step "gate" when reads steps\.src\.output\.okay/);
    expect(warnings[1]).toMatch(/^Step "fan" forEach reads steps\.src\.output\.items/);
    expect(warnings[2]).toMatch(/^Step "undoable" compensate\.params\.value reads steps\.undoable\.output\.id/);
  });

  it('reads a forEach step as the list of its items outputs', () => {
    const fan = step('src', 'fetch', [], { forEach: '{{ [1, 2] }}' });
    const use = (expression: string) => step('use', 'open', ['src'], { params: { value: `{{ ${expression} }}` } });
    expect(warningsOf(fan, use('steps.src.output.status'))).toEqual([]);
    expect(warningsOf(fan, use('steps.src.output[0].status'))).toEqual([]);
    expect(warningsOf(fan, use('steps.src.output.code'))).toHaveLength(1);
  });

  it('says each thing once, and leaves expressions it cannot follow alone', () => {
    expect(reading('fetch', 'steps.src.output.nope & steps.src.output.nope')).toHaveLength(1);
    expect(reading('fetch', '$lookup(steps.src.output, "nope")')).toEqual([]);
    expect(reading('fetch', 'steps.src.output.*.nope')).toEqual([]);
  });
});
