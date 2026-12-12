import { resolveTemplate } from '../expressions/template';
import { CompiledStep } from '../orchestrator/workflow-definition';
import { RunStore } from '../runs/run-store';
import { RunSummary } from '../runs/run.types';
import { StepRun } from './step-run';

/**
 * The params a row's task would be given now: an operator's override as it is,
 * or the definition's with every expression resolved against the run so far.
 * Schema checks and defaults are left to the caller.
 * @throws Error if an expression cannot be resolved
 */
export async function resolveStepParams(store: RunStore, run: RunSummary, compiled: CompiledStep, row: StepRun): Promise<Record<string, unknown>> {
  if (row.paramsOverride && !row.compensation) return structuredClone(row.paramsOverride);

  // Undoing a step can also read what the step itself produced
  const visible = row.compensation ? [...compiled.upstream, row.stepId] : [...compiled.upstream];
  const outputs = await store.getStepOutputs(row.runId, visible);
  const scope = {
    input: run.input ?? {},
    steps: Object.fromEntries(visible.map(id => [id, { output: outputs[id] }])),
    ...(row.index === undefined ? {} : { item: row.item, index: row.index }),
  };
  try {
    return (await resolveTemplate(row.compensation ? compiled.compensate.params : compiled.params, scope, 'params')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Could not resolve params: ${(error as Error).message}`);
  }
}
