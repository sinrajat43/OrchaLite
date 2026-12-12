/**
 * Save-time check of what one step reads from another's output. It only speaks
 * when a task's output schema names its fields and the path read cannot be
 * there; anything it cannot be sure about passes silently.
 */

type Schema = Record<string, any>;

const PRIMITIVES = ['string', 'number', 'integer', 'boolean', 'null'];

type Lookup =
  /** The field may be there, and this is what is known about it */
  | { kind: 'found'; schema: Schema | undefined }
  /** Every shape the value can take lacks the field */
  | { kind: 'missing'; known: string[] }
  /** The value has no fields at all, e.g. a number */
  | { kind: 'scalar'; type: string };

const named = (type: string) => (type === 'null' ? 'null' : `${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`);

const isSchema = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);

/** Looks one field up in a schema; undefined schemas are open, so anything is found in them */
function lookup(schema: Schema | undefined, field: string): Lookup {
  if (!isSchema(schema)) return { kind: 'found', schema: undefined };

  const branches = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(branches) && branches.length > 0) {
    // null and other scalars yield nothing in an expression, so only the other branches decide
    const results = branches.map(branch => lookup(branch, field));
    const found = results.filter((r): r is Extract<Lookup, { kind: 'found' }> => r.kind === 'found');
    if (found.length > 0) return { kind: 'found', schema: found.length === 1 ? found[0].schema : undefined };
    const missing = results.filter((r): r is Extract<Lookup, { kind: 'missing' }> => r.kind === 'missing');
    if (missing.length > 0) return { kind: 'missing', known: [...new Set(missing.flatMap(r => r.known))] };
    return results[0];
  }

  // Composition this check does not follow
  if (schema.$ref || schema.allOf || schema.not || schema.if) return { kind: 'found', schema: undefined };

  // A path maps over an array, so a field of the array is a field of its items
  if (schema.type === 'array') return lookup(isSchema(schema.items) ? schema.items : undefined, field);

  if (schema.type === 'object') {
    const properties = isSchema(schema.properties) ? schema.properties : {};
    if (field in properties) return { kind: 'found', schema: properties[field] };
    const open = Object.keys(properties).length === 0 || schema.additionalProperties || schema.patternProperties;
    return open ? { kind: 'found', schema: undefined } : { kind: 'missing', known: Object.keys(properties) };
  }

  if (typeof schema.type === 'string' && PRIMITIVES.includes(schema.type)) return { kind: 'scalar', type: schema.type };
  return { kind: 'found', schema: undefined };
}

/**
 * Checks a path of field names read from a step's output against the output
 * schema of the step's task.
 * @returns A warning, or undefined when the path may exist
 */
export function checkOutputPath(stepId: string, taskName: string, outputSchema: unknown, fields: string[]): string | undefined {
  let schema = isSchema(outputSchema) ? outputSchema : undefined;
  const walked: string[] = [];

  for (const field of fields) {
    const result = lookup(schema, field);
    const at = ['steps', stepId, 'output', ...walked].join('.');
    if (result.kind === 'missing') {
      return `reads ${at}.${field}, but ${walked.length ? at : `the output of ${taskName}`} has no field "${field}" (it has: ${result.known.join(', ')})`;
    }
    if (result.kind === 'scalar') {
      return `reads ${at}.${field}, but ${walked.length ? at : `the output of ${taskName}`} is ${named(result.type)}, which has no fields`;
    }
    if (!result.schema) return undefined;
    schema = result.schema;
    walked.push(field);
  }
  return undefined;
}
