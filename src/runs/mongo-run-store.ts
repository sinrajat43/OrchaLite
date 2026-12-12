import { Schema, model, models, Model } from 'mongoose';
import { InFlightCount, StepRun, StepRunExpectation, StepRunUpdateOptions } from '../engine/step-run';
import { DuplicateEventError, RunRequest, RunStore } from './run-store';
import { RunEvent, RunQuery, RunSummary } from './run.types';

const RunEventSchema = new Schema(
  {
    runId: { type: String, required: true },
    seq: { type: Number, required: true },
    type: { type: String, required: true },
    at: { type: Date, required: true },
    data: { type: Schema.Types.Mixed, default: {} },
    // The event log doubles as the outbox: this is written with the event, in one insert
    published: { type: Boolean, default: false },
  },
  { versionKey: false, minimize: false }
);
// Orders the timeline and turns a duplicate append into an error instead of a doubled event
RunEventSchema.index({ runId: 1, seq: 1 }, { unique: true });
// Only unpublished events are in this index, so it stays small however long history gets
RunEventSchema.index({ published: 1, _id: 1 }, { name: 'unpublished', partialFilterExpression: { published: false } });

const StepSummarySchema = new Schema(
  {
    id: String,
    task: String,
    status: String,
    startedAt: Date,
    endedAt: Date,
    durationMs: Number,
    error: String,
    reason: String,
    iterations: Number,
    retries: Number,
    compensation: String,
    compensationError: String,
    // Mixed, so a step that never paused stores neither field
    pause: Schema.Types.Mixed,
    pausedItems: Schema.Types.Mixed,
    final: Boolean,
    outcomeUnknown: Boolean,
  },
  { _id: false }
);

const RunSummarySchema = new Schema(
  {
    _id: { type: String },
    name: String,
    status: String,
    startedAt: Date,
    endedAt: Date,
    durationMs: Number,
    definition: Schema.Types.Mixed,
    input: Schema.Types.Mixed,
    workflow: { name: String, version: Number },
    execution: String,
    failedStepId: String,
    error: String,
    pausedOn: Schema.Types.Mixed,
    exclusive: Schema.Types.Mixed,
    blockedBy: String,
    retries: Number,
    steps: [StepSummarySchema],
    lastSeq: Number,
  },
  // The definition and input are kept as they were given: dropping an empty object would change a step's params
  { versionKey: false, minimize: false }
);
// Run ids are ObjectId hex strings, so sorting by _id sorts by start time
RunSummarySchema.index({ status: 1, _id: -1 });
RunSummarySchema.index({ name: 1, _id: -1 });
// Finds who is next in line for a slot; only runs of exclusive workflows are in it
RunSummarySchema.index({ 'exclusive.slot': 1, status: 1, _id: 1 }, { name: 'slot_queue', partialFilterExpression: { 'exclusive.slot': { $exists: true } } });

const StepRunSchema = new Schema(
  {
    _id: { type: String },
    runId: { type: String, required: true },
    stepId: String,
    task: String,
    workflow: String,
    stepLimit: Number,
    workflowLimit: Number,
    index: Number,
    item: Schema.Types.Mixed,
    compensation: Boolean,
    fanOut: Boolean,
    status: String,
    version: Number,
    fence: Number,
    output: Schema.Types.Mixed,
    error: String,
    reason: String,
    iterations: Number,
    waitReason: String,
    notBefore: Date,
    resumed: Boolean,
    cancelRequested: Boolean,
    yields: Number,
    failures: [{ _id: false, attempt: Number, error: String, at: Date }],
    pause: Schema.Types.Mixed,
    paramsOverride: Schema.Types.Mixed,
    keyVersion: Number,
    final: Boolean,
    outcomeUnknown: Boolean,
    startedAt: Date,
    endedAt: Date,
  },
  // Outputs are stored as tasks returned them, even when empty
  { versionKey: false, minimize: false }
);
StepRunSchema.index({ runId: 1, stepId: 1, index: 1 });
StepRunSchema.index({ status: 1, _id: -1 });
StepRunSchema.index({ status: 1, runId: 1 });

// A key claims a run id once, through the unique _id; there is no expiry yet
const RunRequestSchema = new Schema(
  { _id: { type: String }, fingerprint: String, runId: String, at: Date },
  { versionKey: false }
);

// The lock that keeps runs of an exclusive workflow from overlapping: the unique _id lets one run in
const RunSlotSchema = new Schema({ _id: { type: String }, runId: String, takenAt: Date }, { versionKey: false });

const RunEventModel: Model<any> = models.RunEvent ?? model('RunEvent', RunEventSchema, 'run_events');
const RunSummaryModel: Model<any> = models.RunSummary ?? model('RunSummary', RunSummarySchema, 'workflow_runs');

const StepRunModel: Model<any> = models.StepRun ?? model('StepRun', StepRunSchema, 'step_runs');

const RunRequestModel: Model<any> = models.RunRequest ?? model('RunRequest', RunRequestSchema, 'run_requests');

const RunSlotModel: Model<any> = models.RunSlot ?? model('RunSlot', RunSlotSchema, 'run_slots');

// A paused run does no work, but the scheduler still watches it for an operator's action
const ACTIVE_RUN_STATUSES = ['RUNNING', 'COMPENSATING', 'CANCELLING', 'PAUSED', 'QUEUED'];

const toRow = ({ _id, ...row }: any): StepRun => ({ id: _id, ...row });
const toEvent = ({ _id, published, ...event }: any): RunEvent => event;
// With minimize off, mongoose stores a run of no stored workflow as workflow: {}; a ref without a name is no ref
const toSummary = ({ _id, workflow, ...run }: any): RunSummary => ({ id: _id, ...run, ...(workflow?.name ? { workflow } : {}) });

/**
 * RunStore on the default mongoose connection: `run_events` holds the
 * timeline, `workflow_runs` one summary per run.
 */
export class MongoRunStore implements RunStore {
  async appendEvent(event: RunEvent): Promise<void> {
    try {
      await RunEventModel.create(event);
    } catch (error) {
      if ((error as any)?.code === 11000) throw new DuplicateEventError(event.runId, event.seq);
      throw error;
    }
  }

  async saveSummary({ id, ...summary }: RunSummary, expectedLastSeq: number): Promise<boolean> {
    try {
      // A failed version check matches nothing, then the upsert hits the _id index
      const result = await RunSummaryModel.replaceOne({ _id: id, lastSeq: expectedLastSeq }, summary, { upsert: expectedLastSeq === 0 });
      return result.matchedCount + result.upsertedCount > 0;
    } catch (error) {
      if ((error as any)?.code === 11000) return false;
      throw error;
    }
  }

  async listRuns({ status, name, limit, before }: RunQuery): Promise<RunSummary[]> {
    const filter: Record<string, any> = {};
    if (status) filter.status = status;
    if (name) filter.name = name;
    if (before) filter._id = { $lt: before };
    // The definition snapshot can be large and the list does not need it
    const runs = await RunSummaryModel.find(filter, { definition: 0 }).sort({ _id: -1 }).limit(limit).lean();
    return runs.map(toSummary);
  }

  async getRun(runId: string): Promise<RunSummary | null> {
    const run = await RunSummaryModel.findById(runId).lean();
    return run ? toSummary(run) : null;
  }

  async getEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    const events = await RunEventModel.find({ runId, seq: { $gt: afterSeq } }).sort({ seq: 1 }).lean();
    return events.map(toEvent);
  }

  async findRunning(): Promise<RunSummary[]> {
    const runs = await RunSummaryModel.find({ status: { $in: ACTIVE_RUN_STATUSES } }).lean();
    return runs.map(toSummary);
  }

  async insertStepRuns(rows: StepRun[]): Promise<void> {
    if (!rows.length) return;
    try {
      await StepRunModel.insertMany(rows.map(({ id, ...row }) => ({ _id: id, ...row })), { ordered: false });
    } catch (error) {
      // Rows another scheduler pass already created stay as they are
      if ((error as any)?.code !== 11000) throw error;
    }
  }

  async getStepRun(id: string): Promise<StepRun | null> {
    const row: any = await StepRunModel.findById(id).lean();
    return row ? toRow(row) : null;
  }

  async listStepRuns(runId: string): Promise<StepRun[]> {
    const rows = await StepRunModel.find({ runId }, { output: 0, item: 0 }).lean();
    return rows.map(toRow);
  }

  async getStepOutputs(runId: string, stepIds?: string[]): Promise<Record<string, unknown>> {
    const filter: Record<string, any> = { runId, index: null, compensation: { $ne: true } };
    if (stepIds) filter.stepId = { $in: stepIds };
    const rows = await StepRunModel.find(filter, { stepId: 1, output: 1 }).lean<any[]>();
    return Object.fromEntries(rows.map(row => [row.stepId, row.output]));
  }

  async getItemOutputs(runId: string, stepId: string): Promise<unknown[]> {
    const rows = await StepRunModel.find({ runId, stepId, index: { $ne: null } }, { output: 1 }).sort({ index: 1 }).lean<any[]>();
    return rows.map(row => row.output);
  }

  async updateStepRun(id: string, expected: StepRunExpectation, changes: Partial<StepRun>, options: StepRunUpdateOptions = {}): Promise<StepRun | null> {
    const filter: Record<string, any> = { _id: id };
    if (expected.status) filter.status = { $in: expected.status };
    if (expected.fence !== undefined) filter.fence = expected.fence;
    const inc = { version: 1, ...(options.takeFence ? { fence: 1 } : {}) };
    const row: any = await StepRunModel.findOneAndUpdate(filter, { $set: changes, $inc: inc }, { new: true, lean: true });
    return row ? toRow(row) : null;
  }

  async deleteUnfinishedWork(runId: string): Promise<void> {
    // A forEach step's items that succeeded stay, so only the others run again
    await StepRunModel.deleteMany({ runId, status: { $ne: 'SUCCEEDED' } });
  }

  countActiveRuns(): Promise<number> {
    return RunSummaryModel.countDocuments({ status: { $in: ACTIVE_RUN_STATUSES } });
  }

  async listPending(perRun: number): Promise<StepRun[]> {
    const runIds: string[] = await StepRunModel.distinct('runId', { status: 'PENDING' });
    const lists = await Promise.all(
      runIds.map(runId => StepRunModel.find({ runId, status: 'PENDING' }, { output: 0, item: 0 }).sort({ index: 1 }).limit(perRun).lean())
    );
    return lists.flat().map(toRow);
  }

  async countInFlight(): Promise<InFlightCount[]> {
    const groups = await StepRunModel.aggregate([
      {
        $match: {
          fanOut: { $ne: true },
          $or: [{ status: { $in: ['QUEUED', 'RUNNING'] } }, { status: 'WAITING', resumed: { $ne: true } }],
        },
      },
      { $group: { _id: { runId: '$runId', stepId: '$stepId', task: '$task', workflow: '$workflow' }, count: { $sum: 1 } } },
    ]);
    return groups.map(({ _id, count }) => ({ ..._id, count }));
  }

  async listUnpublishedEvents(limit: number): Promise<RunEvent[]> {
    const events = await RunEventModel.find({ published: false }).sort({ _id: 1 }).limit(limit).lean();
    return events.map(toEvent);
  }

  async markEventsPublished(events: RunEvent[]): Promise<void> {
    if (!events.length) return;
    await RunEventModel.bulkWrite(
      events.map(({ runId, seq }) => ({ updateOne: { filter: { runId, seq }, update: { $set: { published: true } } } })),
      { ordered: false }
    );
  }

  async listDeadLetters(limit: number): Promise<StepRun[]> {
    const rows = await StepRunModel.find({ status: 'DEAD_LETTERED' }, { output: 0 }).sort({ _id: -1 }).limit(limit).lean();
    return rows.map(toRow);
  }

  async listPausedSteps(limit: number, runId?: string): Promise<StepRun[]> {
    const rows = await StepRunModel.find({ status: 'PAUSED', ...(runId ? { runId } : {}) }, { output: 0 }).sort({ 'pause.at': 1 }).limit(limit).lean();
    return rows.map(toRow);
  }

  countPausedSteps(): Promise<number> {
    return StepRunModel.countDocuments({ status: 'PAUSED' });
  }

  async getSlotHolder(slot: string): Promise<string | null> {
    const held: any = await RunSlotModel.findById(slot).lean();
    return held?.runId ?? null;
  }

  async takeSlot(slot: string, runId: string): Promise<string> {
    for (;;) {
      try {
        await RunSlotModel.create({ _id: slot, runId, takenAt: new Date() });
        return runId;
      } catch (error) {
        if ((error as any)?.code !== 11000) throw error;
      }
      // Someone has it, unless they let go between the insert and this read
      const holder = await this.getSlotHolder(slot);
      if (holder) return holder;
    }
  }

  async releaseSlot(slot: string, runId: string): Promise<void> {
    await RunSlotModel.deleteOne({ _id: slot, runId });
  }

  async oldestQueuedRun(slot: string): Promise<string | null> {
    const next: any = await RunSummaryModel.findOne({ 'exclusive.slot': slot, status: 'QUEUED' }, { _id: 1 }).sort({ _id: 1 }).lean();
    return next?._id ?? null;
  }

  async claimRunRequest(request: RunRequest): Promise<RunRequest> {
    try {
      await RunRequestModel.create({ _id: request.key, fingerprint: request.fingerprint, runId: request.runId, at: new Date() });
      return request;
    } catch (error) {
      if ((error as any)?.code !== 11000) throw error;
      const { _id, fingerprint, runId }: any = await RunRequestModel.findById(request.key).lean();
      return { key: _id, fingerprint, runId };
    }
  }
}
