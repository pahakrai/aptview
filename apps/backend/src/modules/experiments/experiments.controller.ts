import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ExperimentsService } from './experiments.service';
import { PromotionsService } from './promotions.service';
import { NotificationsService } from './notifications.service';
import { EvalService } from './eval.service';
import type {
  AuditStrategy,
  ExperimentStatus,
  MetricsWeights,
  ObjectiveOutcomeKind,
} from '@aigov/shared-types';

@Controller('experiments')
export class ExperimentsController {
  constructor(
    private readonly experimentsService: ExperimentsService,
    private readonly promotionsService: PromotionsService,
    private readonly notificationsService: NotificationsService,
    private readonly evalService: EvalService,
  ) {}

  @Get()
  async list() {
    return this.experimentsService.list();
  }

  @Get(':id/report')
  async report(@Param('id') id: string) {
    return this.experimentsService.getReport(id);
  }

  @Get(':id/benchmark')
  async benchmarkReport(@Param('id') id: string) {
    return this.experimentsService.getBenchmarkReport(id);
  }

  @Get(':id/benchmark-jobs')
  async listBenchmarkJobs(@Param('id') id: string) {
    return this.experimentsService.listBenchmarkJobs(id);
  }

  // NOTE: static one-segment routes are declared before @Get(':id') so they
  // win the route match over the dynamic segment.
  @Get('notifications')
  async listNotifications(@Query('organizationId') organizationId?: string) {
    return this.notificationsService.list(organizationId ?? null);
  }

  @Get('active-flows')
  async listActiveFlows() {
    return this.promotionsService.listActiveFlows();
  }

  @Get('active-flows/:id/runs')
  async listActiveFlowRuns(@Param('id') id: string) {
    return this.promotionsService.listActiveFlowRuns(id);
  }

  @Get('benchmark-jobs/:id')
  async getBenchmarkJob(@Param('id') id: string) {
    return this.experimentsService.getBenchmarkJob(id);
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    return this.experimentsService.getById(id);
  }

  @Post()
  @UseGuards(AuthGuard('api-key'))
  async create(
    @Body()
    body: {
      name: string;
      organizationId?: string | null;
      rolloutPercent?: number;
      minSampleSize?: number;
      controlStrategy: AuditStrategy;
      treatmentStrategies?: AuditStrategy[];
      metricsWeights?: MetricsWeights;
    },
  ) {
    return this.experimentsService.create(body);
  }

  @Post('from-structures')
  @UseGuards(AuthGuard('api-key'))
  async createFromStructures(
    @Body()
    body: {
      name: string;
      organizationId?: string | null;
      controlStructureId: string;
      treatmentStructureIds: string[];
      rolloutPercent?: number;
      minSampleSize?: number;
      metricsWeights?: MetricsWeights;
    },
  ) {
    return this.experimentsService.createFromStructures(body);
  }

  @Patch(':id')
  @UseGuards(AuthGuard('api-key'))
  async updateStatus(
    @Param('id') id: string,
    @Body() body: { status: ExperimentStatus; rolloutPercent?: number },
  ) {
    return this.experimentsService.updateStatus(id, body.status, body.rolloutPercent);
  }

  @Post(':id/benchmark-runs')
  @UseGuards(AuthGuard('api-key'))
  async runBenchmark(
    @Param('id') id: string,
    @Body()
    body: {
      organizationId: string;
      repositoryFullName?: string | null;
      prNumber?: number | null;
      prTitle?: string;
      diffContent?: string;
      taskDescription?: string;
      createdBy?: string;
    },
  ) {
    return this.experimentsService.enqueueBenchmark(id, body);
  }

  @Post(':id/rankings')
  @UseGuards(AuthGuard('api-key'))
  async upsertRankings(
    @Param('id') id: string,
    @Body()
    body: {
      repositoryFullName: string;
      prNumber: number;
      rankedBy?: string;
      rankings: Array<{ variantId: string; rank: number }>;
    },
  ) {
    return this.experimentsService.upsertRankings(id, body);
  }

  @Post(':id/promote')
  @UseGuards(AuthGuard('api-key'))
  async promote(
    @Param('id') id: string,
    @Body()
    body: {
      variantId: string;
      scope: 'org' | 'repo';
      organizationId?: string;
      repositoryId?: string;
      promotedBy?: string;
    },
  ) {
    return this.promotionsService.promote(id, body);
  }

  @Post('active-flows/:id/revert')
  @UseGuards(AuthGuard('api-key'))
  async revertActiveFlow(@Param('id') id: string) {
    return this.promotionsService.revertActiveFlow(id);
  }

  @Post('benchmark-jobs/:id/cancel')
  @UseGuards(AuthGuard('api-key'))
  async cancelBenchmark(@Param('id') id: string) {
    return this.experimentsService.cancelBenchmark(id);
  }

  @Get(':id/eval-report')
  async evalReport(@Param('id') id: string) {
    return this.evalService.getEvalReport(id);
  }

  @Get(':id/stats')
  async stats(@Param('id') id: string) {
    return this.evalService.getStats(id);
  }

  @Post('telemetry')
  @UseGuards(AuthGuard('api-key'))
  async recordTelemetry(@Body() body: Record<string, unknown>) {
    return this.evalService.recordTelemetry(body as never);
  }

  /**
   * Feed the objective-outcome anchor: a CI/incident/rollback signal that a
   * previously reviewed change later failed in a real, verifiable way. This is
   * the ground-truth-ish signal used to filter references (an approved review
   * whose code broke is NOT a good reference).
   */
  @Post('telemetry/outcome')
  @UseGuards(AuthGuard('api-key'))
  async recordOutcome(
    @Body() body: { traceId: string; outcome: ObjectiveOutcomeKind },
  ) {
    const valid: ObjectiveOutcomeKind[] = ['none', 'ci_failure', 'incident', 'rollback', 'security'];
    if (!valid.includes(body.outcome)) {
      throw new BadRequestException(
        `Invalid outcome "${body.outcome}". Use one of: ${valid.join(', ')}`,
      );
    }
    return this.evalService.recordObjectiveOutcome(body.traceId, body.outcome);
  }

  @Post(':id/references/generate')
  @UseGuards(AuthGuard('api-key'))
  async generateReferences(@Param('id') _id: string) {
    return this.evalService.generateReferences();
  }

  @Post(':id/reference-evals/run')
  @UseGuards(AuthGuard('api-key'))
  async runReferenceEval(@Param('id') id: string) {
    return this.evalService.runReferenceEval(id);
  }
}
