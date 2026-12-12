import { Controller, Get } from '@nestjs/common';
import { TaskRegistry } from '../orchestrator/task-registry.service';
import { DEFAULT_INTERRUPT_POLICY } from '../tasks/task.interface';

export interface TaskDescription {
  name: string;
  version: number;
  description?: string;
  paramsSchema: object;
  outputSchema: object;
  /** What happens to a step of this task that is stopped mid-way, unless the step says otherwise */
  onInterrupted: string;
}

@Controller('tasks')
export class TasksController {
  constructor(private readonly tasks: TaskRegistry) {}

  /**
   * The task catalogue, with JSON Schemas for each task's params and output
   */
  @Get()
  list(): TaskDescription[] {
    return this.tasks.list().map(({ name, version, description, task }) => ({
      name,
      version,
      description,
      paramsSchema: task.paramsSchema,
      outputSchema: task.outputSchema,
      onInterrupted: typeof task.onInterrupted === 'function' ? 'depends on params' : task.onInterrupted ?? DEFAULT_INTERRUPT_POLICY,
    }));
  }
}
