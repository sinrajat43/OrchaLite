import { Controller, Get, Header, Inject, Param, Post, Body, Headers, HttpCode, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import { AcceptedRun, WorkflowService } from './workflow.service';
import { MarkFailedDto, MarkSucceededDto, RerunStepDto, RunWorkflowDto } from './dto/workflow.dto';
import { ListRunsQueryDto } from '../runs/dto/list-runs-query.dto';
import { PausedStep, StepActionResult, StepActionsService } from './step-actions.service';
import { RunResult } from '../runs/run-result';
import { TELEMETRY, Telemetry } from '../telemetry/telemetry';

@Controller('workflow')
export class WorkflowController {
  constructor(private readonly workflowService: WorkflowService) {}

  @Post('run')
  @HttpCode(202)
  async runWorkflow(
    @Body() dto: RunWorkflowDto,
    @Query('wait') wait: string | undefined,
    @Res({ passthrough: true }) response: Response,
    @Headers('idempotency-key') idempotencyKey?: string
  ): Promise<AcceptedRun | RunResult> {
    const accepted = await this.workflowService.start(dto.definition, dto.input, undefined, idempotencyKey);
    return this.workflowService.respond(accepted, wait, response);
  }
}

@Controller('runs')
export class RunActionsController {
  constructor(private readonly workflowService: WorkflowService) {}

  @Post(':id/cancel')
  @HttpCode(202)
  cancel(@Param('id') id: string): Promise<AcceptedRun> {
    return this.workflowService.cancel(id);
  }

  /** Runs a failed or cancelled run again from where it stopped */
  @Post(':id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string): Promise<AcceptedRun> {
    return this.workflowService.retry(id);
  }
}

/**
 * Steps waiting for a person, and what that person can do with each
 */
@Controller()
export class PausedStepsController {
  constructor(private readonly actions: StepActionsService) {}

  /** Across every run, longest paused first */
  @Get('paused')
  listAll(@Query() { limit }: ListRunsQueryDto): Promise<PausedStep[]> {
    return this.actions.listPaused(limit ?? 20);
  }

  @Get('runs/:id/paused')
  listForRun(@Param('id') id: string): Promise<PausedStep[]> {
    return this.actions.listPaused(1000, id);
  }

  /** Runs the step again, with the same params or with the ones given */
  @Post('runs/:id/steps/:stepId/rerun')
  @HttpCode(202)
  rerun(@Param('id') id: string, @Param('stepId') stepId: string, @Body() dto: RerunStepDto): Promise<StepActionResult> {
    return this.actions.rerun(id, stepId, dto.index, dto.params);
  }

  /** Ends the step as succeeded with the output given, for when its effect is known to have happened */
  @Post('runs/:id/steps/:stepId/succeed')
  @HttpCode(202)
  succeed(@Param('id') id: string, @Param('stepId') stepId: string, @Body() dto: MarkSucceededDto): Promise<StepActionResult> {
    return this.actions.markSucceeded(id, stepId, dto.index, dto.output);
  }

  /** Ends the step as failed, which fails the run as usual */
  @Post('runs/:id/steps/:stepId/fail')
  @HttpCode(202)
  fail(@Param('id') id: string, @Param('stepId') stepId: string, @Body() dto: MarkFailedDto): Promise<StepActionResult> {
    return this.actions.markFailed(id, stepId, dto.index, dto.reason);
  }
}

@Controller('metrics')
export class MetricsController {
  constructor(@Inject(TELEMETRY) private readonly telemetry: Telemetry) {}

  /** Prometheus text format */
  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4')
  metrics(): Promise<string> {
    return this.telemetry.metrics();
  }
}
