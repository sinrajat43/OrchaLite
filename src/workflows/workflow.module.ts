import { Module } from '@nestjs/common';
import { EngineModule } from '../engine/engine.module';
import { OrchestratorModule } from '../orchestrator/orchestrator.module';
import { TasksModule } from '../tasks/tasks.module';
import { TasksController } from './tasks.controller';
import { StepActionsService } from './step-actions.service';
import { MetricsController, PausedStepsController, RunActionsController, WorkflowController } from './workflow.controller';
import { WorkflowService } from './workflow.service';

@Module({
  imports: [OrchestratorModule, TasksModule, EngineModule],
  controllers: [WorkflowController, RunActionsController, PausedStepsController, MetricsController, TasksController],
  providers: [WorkflowService, StepActionsService],
  exports: [WorkflowService],
})
export class WorkflowModule {}
