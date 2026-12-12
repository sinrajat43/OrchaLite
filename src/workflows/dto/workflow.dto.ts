import { IsString, IsArray, IsOptional, ValidateNested, ArrayMinSize, IsNotEmpty, IsObject, IsDefined, Matches, IsInt, IsIn, Min, MaxLength, Allow } from 'class-validator';
import { Type } from 'class-transformer';
import { Compensation, Exclusive, RetryPolicy } from '../../orchestrator/workflow-definition';
import { FAILURE_POLICIES, FailurePolicy, INTERRUPT_POLICIES, InterruptPolicy } from '../../tasks/task.interface';

export class WorkflowStepDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  task: string;

  @IsOptional()
  @IsObject()
  params?: Record<string, any>;

  @IsArray()
  @IsString({ each: true })
  @ArrayMinSize(0)
  dependsOn: string[];

  @IsOptional()
  @IsString()
  when?: string;

  @IsOptional()
  @IsString()
  forEach?: string;

  /** Checked in full with the rest of the definition */
  @IsOptional()
  @IsObject()
  retry?: RetryPolicy;

  @IsOptional()
  @IsInt()
  @Min(1)
  timeoutMs?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  concurrency?: number;

  /** Checked in full with the rest of the definition */
  @IsOptional()
  @IsObject()
  compensate?: Compensation;

  @IsOptional()
  @IsIn(INTERRUPT_POLICIES)
  onInterrupted?: InterruptPolicy;

  @IsOptional()
  @IsIn(FAILURE_POLICIES)
  onFailure?: FailurePolicy;
}

export const WORKFLOW_NAME = /^[A-Za-z0-9_.-]+$/;

export class WorkflowDefinitionDto {
  @IsString()
  @Matches(WORKFLOW_NAME, { message: 'name may only contain letters, digits, _, . and -' })
  name: string;

  @IsOptional()
  @IsObject()
  input?: Record<string, any>;

  @IsOptional()
  @IsInt()
  @Min(1)
  concurrency?: number;

  /** Checked in full with the rest of the definition */
  @IsOptional()
  @IsObject()
  exclusive?: Exclusive;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WorkflowStepDto)
  @ArrayMinSize(1)
  steps: WorkflowStepDto[];
}

export class RunWorkflowDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => WorkflowDefinitionDto)
  definition: WorkflowDefinitionDto;

  @IsOptional()
  @IsObject()
  input?: Record<string, unknown>;
}

export class RunStoredWorkflowDto {
  @IsOptional()
  @IsObject()
  input?: Record<string, unknown>;

  /** Defaults to the latest version */
  @IsOptional()
  @IsInt()
  @Min(1)
  version?: number;
}

/** Which paused step an action is for: the step, or one item of a forEach step */
export class StepActionDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  index?: number;
}

export class RerunStepDto extends StepActionDto {
  /** Replaces the step's params for this attempt; checked against the task's schema */
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;
}

export class MarkSucceededDto extends StepActionDto {
  /** What later steps read as this step's output; checked against the task's output schema */
  @Allow()
  output: unknown;
}

export class MarkFailedDto extends StepActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}
