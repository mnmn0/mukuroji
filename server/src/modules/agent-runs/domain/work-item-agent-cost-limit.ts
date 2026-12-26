import {
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD,
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD,
  isWorkItemCostLimitMicroUsd,
  type AgentSettings,
  type UpdateWorkItemAgentCostLimitRequest,
} from '@mukuroji/contracts'
import { AgentRunError } from './agent-run-error'
import {
  AGENT_USAGE_BUCKET_SECONDS,
  agentUsageRunBucketRange,
  formatUsageBucketStart,
  type AgentUsageRunWindow,
} from './agent-run-usage'
import { isSameWorkItemGeneration, type WorkItemGeneration } from './work-item-generation'

/** Schema version of the stored per-Work-Item AI cost limit row (ADR 0149). */
export const WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION = 1

/**
 * Outcome of a conditional write of a Work Item AI cost row that may also fence the Work Item's
 * generation (ADR 0149). A write that lands on a row of another generation carries a `ConditionCheck` on
 * the canonical Work Item row in the same transaction, so a Work Item deleted and created again while
 * the check ran keeps the check out of its successor's row.
 */
export type WorkItemAgentCostWriteResult =
  /** The row was written. */
  | 'written'
  /** The row's own condition did not hold, so nothing was written. */
  | 'rejected'
  /**
   * The Work Item no longer carries the generation the check counted for, so the write was left out.
   * The mark of a cost that reached the limit is placed by the next check instead, and unsaved progress
   * only leaves that check more to read.
   */
  | 'generation-not-confirmed'

/**
 * Outcome of a mark write (ADR 0149), which also fences the runs the cost was added up for while they
 * had not finished: each of them is sent with a `ConditionCheck` that it is still `active`, so a run
 * closed before its lease while the mark was being written, whose range therefore ends earlier than the
 * count read it to, leaves the mark out instead of fixing a cost the next check would no longer find.
 */
export type WorkItemAgentCostMarkResult =
  | WorkItemAgentCostWriteResult
  /**
   * A run the cost was added up for as unfinished is no longer `active`, so the range it was counted
   * over may have narrowed and the mark was left out. The caller counts again rather than marking: a
   * cost that still reaches the limit over the narrower ranges is marked by the next check.
   */
  | 'active-run-not-confirmed'

/**
 * Most runs one mark write fences as still `active` (ADR 0149). A Work Item holds one claim, so only its
 * newest run can be unfinished and a check normally fences one run; a listing read while a take over
 * commits can show one more. DynamoDB commits at most 100 items in one transaction, and three of them
 * are the mark's own fixed items: the row's update, the condition check on the canonical Work Item row,
 * and the event that announces the mark. This leaves room for the rest. A check that counted more
 * unfinished runs than this marks nothing and counts again.
 */
export const WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS = 97

/**
 * AI cost limit state of one Work Item (ADR 0149): the limit a manager set for it alone, and the mark
 * left when its cost was found to have reached a limit. Amounts are millionths of US dollars.
 */
export type WorkItemAgentCostLimit = {
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID within the Team. */
  workItemId: string
  /** Optimistic concurrency revision of the manager's limit; `0` while no manager saved one. */
  revision: number
  /** Limit a manager set for this Work Item; it takes precedence over the Team limit. */
  limitMicroUsd?: number
  /** Effective limit the cost was last found to have reached; the mark holds while the effective limit is not above it. */
  reachedLimitMicroUsd?: number
  /** UTC ISO 8601 time the mark was last placed. */
  reachedAt?: string
  /**
   * Creation generation of the Work Item the mark was placed on. Present exactly with a mark. The mark
   * applies only to the Work Item whose generation it names, so a mark left by a predecessor never
   * refuses the Work Item that took its ID, and that successor's own mark replaces it.
   */
  workItemGeneration?: WorkItemGeneration
  /**
   * Project the Work Item was assigned to when the mark was placed or last checked, kept as a record of
   * the row; absent for a Work Item without a Project. It may lag a move, so it never decides who may
   * see the mark: the list of marked Work Items authorizes each one against its current Project.
   */
  projectId?: string
  /**
   * Present exactly while the mark still owes its announcement (ADR 0149): the check that placed it
   * could not read whom to tell, so it committed the mark alone. Whatever reads the mark next while it
   * is in effect reads the recipients again and commits the notification with the clearing of this flag:
   * a refused start, resume, or take over, the check after a report, or a listing of the Team's
   * cost-limited Work Items, which makes good on a bounded number of them per listing.
   *
   * Absent on every mark that was announced, and on every mark that tells nobody at all, whose
   * announcing write clears the flag with no event. A limit raised above the mark leaves the flag as it
   * is: the mark is out of effect, so nothing announces it, and a limit brought back to or below the
   * mark puts the announcement it owes back in effect along with it. Only a later mark write on the row
   * sets the flag again or removes it, so what the row owes always belongs to the mark it carries.
   */
  announcementPending?: true
  /** UTC ISO 8601 time of the manager's last limit change. */
  updatedAt?: string
  /** Member key of the manager who last changed the limit. */
  updatedBy?: string
}

/** What one manager's save of a Work Item's own limit committed, kept to replay a retried save. */
export type WorkItemAgentCostLimitSave = Pick<WorkItemAgentCostLimit, 'workItemId' | 'revision' | 'limitMicroUsd'> & {
  /** Creation generation of the Work Item the manager saved the limit for. */
  workItemGeneration: WorkItemGeneration
}

/**
 * Checks that a value is a record, so a request body can be read without assertions.
 *
 * @param value - Untrusted value.
 * @returns True for a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validates the creation of the Work Item a manager read before changing its limit. Both halves are
 * only compared with the Work Item as it is now, so any other text simply names no creation.
 *
 * @param value - Untrusted `expectedWorkItemGeneration`.
 * @returns The generation.
 * @throws AgentRunError `validation_failed` when the value is not a generation.
 */
function readExpectedWorkItemGeneration(value: unknown): WorkItemGeneration {
  if (
    !isRecord(value) ||
    Object.keys(value).some((field) => field !== 'createdAt' && field !== 'key') ||
    typeof value.createdAt !== 'string' || value.createdAt === '' ||
    (value.key !== undefined && (typeof value.key !== 'string' || value.key === ''))
  ) {
    throw new AgentRunError(
      'validation_failed',
      'expectedWorkItemGeneration must be the workItemGeneration that was read with the limit.',
      { pointer: '/expectedWorkItemGeneration' },
    )
  }
  return { createdAt: value.createdAt, ...(value.key === undefined ? {} : { key: value.key }) }
}

/** Fields the save body accepts. */
const updateWorkItemAgentCostLimitFields: ReadonlySet<string> = new Set([
  'expectedRevision', 'expectedWorkItemGeneration', 'limitMicroUsd',
])

/**
 * Validates a manager's change of a Work Item's own AI cost limit.
 *
 * @param value - Untrusted JSON body.
 * @returns The validated change.
 * @throws AgentRunError `validation_failed` naming the field that is wrong.
 */
export function readUpdateWorkItemAgentCostLimitRequest(value: unknown): UpdateWorkItemAgentCostLimitRequest {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'The Work Item AI cost limit body is required.')
  const unknownField = Object.keys(value).find((field) => !updateWorkItemAgentCostLimitFields.has(field))
  if (unknownField !== undefined) {
    throw new AgentRunError('validation_failed', `The Work Item AI cost limit does not accept field "${unknownField}".`, {
      pointer: `/${unknownField}`,
    })
  }
  const { expectedRevision, limitMicroUsd } = value
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new AgentRunError('validation_failed', 'expectedRevision must be a non-negative integer.', { pointer: '/expectedRevision' })
  }
  const expectedWorkItemGeneration = readExpectedWorkItemGeneration(value.expectedWorkItemGeneration)
  if (limitMicroUsd !== null && !isWorkItemCostLimitMicroUsd(limitMicroUsd)) {
    throw new AgentRunError(
      'validation_failed',
      `limitMicroUsd must be null or a multiple of ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} from ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} to ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD}.`,
      { pointer: '/limitMicroUsd' },
    )
  }
  return { expectedRevision, expectedWorkItemGeneration, limitMicroUsd }
}

/**
 * Tells whether a committed save carried the same change as a retry, so the retry replays it
 * instead of failing its revision check.
 *
 * @param saved - What the earlier save with the same key committed.
 * @param workItemId - Work Item the retry names.
 * @param update - Retried change.
 * @returns Whether the retry replays that save.
 */
export function isSameWorkItemCostLimitSave(
  saved: WorkItemAgentCostLimitSave,
  workItemId: string,
  update: UpdateWorkItemAgentCostLimitRequest,
): boolean {
  return saved.workItemId === workItemId &&
    isSameWorkItemGeneration(saved.workItemGeneration, update.expectedWorkItemGeneration) &&
    saved.revision === update.expectedRevision + 1 &&
    saved.limitMicroUsd === (update.limitMicroUsd ?? undefined)
}

/**
 * Run fields that decide which usage a Work Item's AI cost limit charges to one run (ADR 0149): the
 * window the run list reads, and the lease, which ends the range of a run the agent did not close
 * unless the run was released before it.
 */
export type WorkItemAgentCostRunWindow = AgentUsageRunWindow & {
  /**
   * Time the run's lease expires, renewed by every heartbeat and fenced mutation of the run. Past it the
   * Work Item is no longer the instance's to work on, so it bounds the usage of a run whose agent never
   * said when it stopped.
   */
  leaseExpiresAt: string
  /** `agent` when the agent closed the run itself, otherwise the member who released or took it over. */
  finishedBy?: string
}

/**
 * Usage bucket range read for one run when a Work Item's AI cost is compared with its limit (ADR 0149).
 * A run is charged with its member and instance's usage only for the time it held the Work Item: from
 * the bucket of its start up to, but not including, the bucket of its finish when the agent closed it,
 * and otherwise of the earlier of its finish and its lease expiry.
 *
 * The range of {@link agentUsageRunBucketRange}, which the run list and the analytics use, is adjusted
 * in two ways, and both leave what each run is shown to have spent unchanged.
 *
 * It always holds the bucket the run started in: that range ends before the bucket of the run's finish,
 * so a run that started and finished inside one bucket would have an empty range and its stored cost
 * would never count toward the limit, however many such runs a Work Item has. The end stays exclusive
 * and moves to one bucket past the start, so the only cost counted twice is that of the bucket the run
 * ends in, shared with the next run of the same instance; for a limit that is the safe side.
 *
 * It also ends where the agent stopped holding the Work Item, instead of having no end at all for a run
 * that has not finished. Usage is attributed by member, instance, and time, so a range without an end
 * holds the usage of every later run of the same member and instance, which may be on another Work Item:
 * an instance that leaves a run open, or whose stalled run another instance took over, would otherwise
 * have the cost of whatever it did next charged to the Work Item it left, and a mark placed from that
 * cost refuses new runs on it until a manager raises the limit. A run the agent closed itself therefore
 * ends where the agent said it ended, however long after its lease that was, and a run the agent never
 * closed ends at the earlier of its finish and its lease: one still open, or one a person released or
 * another instance took over after its lease ran out, ends at the lease, which is the last time the
 * system knew the Work Item to be that instance's, and one a person released before its lease ran out
 * ends at the release. Usage of a quiet run past
 * its lease is counted as soon as a heartbeat, a report, or the agent's own finish moves the range's
 * end; usage of a run that went quiet and was then released or taken over is not counted at all, which
 * leaves the Work Item's cost a lower bound, as it is past the run cap.
 *
 * @param run - Run window, lease, and who closed the run.
 * @returns First bucket start and the exclusive end bucket start.
 */
export function workItemAgentCostRunBucketRange(run: WorkItemAgentCostRunWindow): { from: string; until: string } {
  // A run the agent closed is charged to the end the agent gave; one it never closed is charged to the
  // earlier of its finish and its lease, since a release or a take over after the lease ran out says
  // nothing about when the instance stopped.
  const heldUntil = run.finishedAt !== undefined &&
    (run.finishedBy === 'agent' || Date.parse(run.finishedAt) <= Date.parse(run.leaseExpiresAt))
    ? run.finishedAt
    : run.leaseExpiresAt
  const { from } = agentUsageRunBucketRange(run)
  const until = formatUsageBucketStart(Date.parse(heldUntil))
  if (until > from) return { from, until }
  return { from, until: formatUsageBucketStart(Date.parse(from) + AGENT_USAGE_BUCKET_SECONDS * 1_000) }
}

/**
 * Minutes before a check by which a usage bucket must have ended for the check to save a checkpoint
 * past it (ADR 0149). Usage is stamped by the agent's clock: the receiver accepts clocks up to 5 minutes
 * ahead, the same skew is allowed behind, and 10 more minutes cover an export interval of up to a minute
 * and the exporter's retries, so usage normally arrives before a checkpoint can pass its bucket.
 *
 * Later checks do not read the buckets before a checkpoint again, nor the rows of its own bucket up to
 * its {@link WorkItemAgentCostRunCheckpoint.recordKey}, so usage stored into them afterwards,
 * which the receiver accepts for 7 days, would be missed. The receiver therefore raises the member's late
 * usage sequence in the same transaction that stores usage into a bucket that ended at least this margin
 * before the receive time plus {@link WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS}, which covers the time
 * the request takes to commit, and a checkpoint saved under another sequence is dropped: the next check
 * reads the run from its start and counts the late usage.
 *
 * Every check reads the newer rows again: 15 minutes, and up to 5 ahead, are about 120 rows per
 * instance and model of the member. A page of about 1,700 rows holds them for 14 instance and model
 * pairs, and the page budget for more than 280, so reading them again does not keep a check counting.
 */
export const WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES = 15

/**
 * Bucket start up to which a check at the given time may move a checkpoint (ADR 0149): every bucket
 * that starts before it ended at least {@link WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES} before
 * that time. A checkpoint stands at this bucket's own start, since the bucket's rows are read again;
 * one that keeps a {@link WorkItemAgentCostRunCheckpoint.recordKey} and so passes rows of its bucket
 * needs a bucket that starts before the bound, so that a write into it which the check could still miss
 * is stored at least a bucket past the bound of its own receive time and raises the late usage sequence.
 *
 * @param now - Time of the check.
 * @returns The bound as a usage bucket start.
 */
export function workItemAgentCostCheckpointBound(now: Date): string {
  return formatUsageBucketStart(now.getTime() - WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES * 60_000)
}

/**
 * Milliseconds the receiver adds to the receive time before it classifies usage as late (ADR 0149).
 * The receive time is taken before the export is parsed and its transactions, with the SDK's retries,
 * commit, so a check whose time is later than the receive time can read the usage pages before the
 * write commits. The slack covers that request time: the API Lambda times out after 20 seconds, and a
 * minute leaves room beyond it.
 */
export const WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS = 60_000

/**
 * Tells whether usage received at a time into a bucket is late (ADR 0149): a check made while the
 * request that stores it is still running may already have moved a checkpoint past the bucket. The
 * bound is taken {@link WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS} after the receive time, so it is at
 * or past the bound of every check made before the request ends.
 *
 * @param bucketStart - Start of the usage bucket the usage is stored into.
 * @param receivedAt - Time the receiver took when the export arrived.
 * @returns Whether storing the usage must raise the member's late usage sequence.
 */
export function isLateForWorkItemAgentCostCheckpoints(bucketStart: string, receivedAt: Date): boolean {
  return bucketStart < workItemAgentCostCheckpointBound(new Date(receivedAt.getTime() + WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS))
}

/** Schema version of the stored progress of a Work Item's AI cost reads (ADR 0149). */
export const WORK_ITEM_AGENT_COST_READ_SCHEMA_VERSION = 1

/**
 * Largest sort key, in bytes as DynamoDB counts a string, that a checkpoint keeps to resume inside a
 * usage bucket (ADR 0149). A usage sort key is a bucket start of 20 characters, an instance hash of 64,
 * and a model name of up to 128 characters, which take up to 384 bytes in UTF-8, so a key can reach
 * about 470 bytes. The checkpoints of 1,000 runs, each with a key of this bound, measure about 301 KB,
 * under DynamoDB's 400 KB item limit, while keys of the worst-case length would need about 611 KB. A
 * longer key is left out and the checkpoint stays at its bucket's start; a long model name, such as a
 * Bedrock inference-profile ARN, falls back that way.
 */
export const WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES = 160

/**
 * Tells whether a page's last sort key is short enough to keep in a checkpoint.
 *
 * @param recordKey - Sort key of the last row a page evaluated.
 * @returns True when its UTF-8 length is within
 * {@link WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES}.
 */
export function fitsWorkItemAgentCostCheckpointRecordKey(recordKey: string): boolean {
  return new TextEncoder().encode(recordKey).length <= WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES
}

/**
 * How far one run's usage was read for its Work Item's AI cost (ADR 0149). The member's usage rows
 * are read in sort key order, which begins with the bucket start, so the cost covers every row of the
 * run's range in the buckets before {@link WorkItemAgentCostRunCheckpoint.bucketStart}, and the rows of
 * that bucket up to and including {@link WorkItemAgentCostRunCheckpoint.recordKey} when it is kept, as
 * stored when the member's late usage sequence was
 * {@link WorkItemAgentCostRunCheckpoint.lateUsageSequence}. A checkpoint at the exclusive end of a run's
 * range therefore covers the whole run; {@link coversWorkItemAgentCostRunRange} tells it apart. Every
 * field has a bounded length, so the checkpoints of all the runs a check reads fit in one row: a run ID
 * of 40 characters, a bucket start of 20, a cost and a sequence of at most 16 digits each, and a sort
 * key of at most {@link WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES} bytes take at
 * most about 300 bytes as DynamoDB counts them with their attribute names, about 301 KB for 1,000 runs,
 * under its 400 KB item limit. A checkpoint that covers a whole range keeps no sort key, so it is smaller.
 */
export type WorkItemAgentCostRunCheckpoint = {
  /** Run whose usage was read. */
  runId: string
  /**
   * Start of the usage bucket the next read of the run starts at, inclusive. It is the bucket of the
   * last row, of any instance, of a page that had more rows after it, or the exclusive end of the range
   * of a run that was read to its end, which leaves nothing to read. Without a `recordKey` the rows of
   * this bucket are read again, and the bucket started no later than the margin before the check that
   * saved it, so every earlier bucket ended long enough before that check that usage stored into it
   * later raises the member's late usage sequence.
   */
  bucketStart: string
  /**
   * Sort key of the last row, of any instance, the page evaluated inside `bucketStart`, so the next read
   * of the run starts after it and reads no row of that bucket again. It is kept only when the bucket
   * started before the margin bound of the check that saved it, a bucket older by one more bucket than
   * `bucketStart` alone needs: usage stored into this bucket afterwards, which would change a row at or
   * before the key, raises the member's late usage sequence and the checkpoint is dropped. It is also
   * left out for a key past {@link WORK_ITEM_AGENT_COST_CHECKPOINT_MAX_RECORD_KEY_BYTES}, which keeps
   * the row within DynamoDB's item limit. A bucket with more rows than one check reads is only passed
   * with this key.
   */
  recordKey?: string
  /** Estimated cost in millionths of US dollars of the run's instance in the rows the checkpoint covers. */
  costMicroUsd: number
  /**
   * The member's late usage sequence, read before the check that saved the checkpoint read any page.
   * Usage stored later into a bucket the checkpoint may have passed raises the sequence, so a check
   * that reads another value drops the checkpoint and reads the run from its start.
   */
  lateUsageSequence: number
}

/**
 * Tells whether a checkpoint holds the whole usage of a run's range (ADR 0149): it stands at the
 * range's exclusive end, so every bucket of the range lies before it and its cost is the run's whole
 * cost, and it keeps no {@link WorkItemAgentCostRunCheckpoint.recordKey}, which would count rows of a
 * bucket outside the range. Only a check that read a run to the end of a range whose buckets had all
 * ended before its margin bound saves one, so usage stored into the range afterwards raises the
 * member's late usage sequence and the checkpoint is dropped. The run need not have finished: the range
 * of one that never said when it stopped ends at its lease, so a run whose lease ran out that long ago
 * is read to its end like a finished one, while a run still being worked on has a lease past the check
 * and leaves no such checkpoint. A run whose range no longer ends there is read again, since the
 * checkpoint says nothing about the rows of another range: a run whose lease moved on, or that finished
 * elsewhere than its lease, ends at another bucket than the one the checkpoint stands at.
 *
 * @param checkpoint - Saved checkpoint of the run.
 * @param range - The run's bucket range, from {@link workItemAgentCostRunBucketRange}.
 * @returns True when no row of the run is left to read.
 */
export function coversWorkItemAgentCostRunRange(
  checkpoint: Pick<WorkItemAgentCostRunCheckpoint, 'bucketStart' | 'recordKey'>,
  range: { from: string; until: string },
): boolean {
  return checkpoint.recordKey === undefined && checkpoint.bucketStart === range.until
}

/**
 * Saved progress of the reads of one Work Item's AI cost (ADR 0149), so that a check continues where
 * an earlier one stopped instead of reading the same pages again.
 */
export type WorkItemAgentCostReadProgress = {
  /** Compare-and-set revision: each save raises it by one, starting at 1. */
  revision: number
  /**
   * Creation generation of the Work Item whose runs the checkpoints were read for. A check reads the
   * checkpoints only while it still names the Work Item as it is now: after a delete and a create under
   * the same ID the runs behind them are another Work Item's (ADR 0149). The revision is read all the
   * same, so this check's save replaces the row and a save of the old generation that lands late loses
   * the compare-and-set.
   */
  workItemGeneration: WorkItemGeneration
  /**
   * One checkpoint per run whose usage needed more than one page, and per run that was read to the end
   * of a settled range, in the order of the runs read.
   */
  runs: WorkItemAgentCostRunCheckpoint[]
}

/**
 * Resolves the limit that applies to a Work Item: its own limit, or else the Team limit.
 *
 * @param settings - Team Agent settings.
 * @param row - The Work Item's limit row, if one exists.
 * @returns The effective limit in millionths of US dollars, or undefined when none applies.
 */
export function resolveWorkItemCostLimit(
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  row: Pick<WorkItemAgentCostLimit, 'limitMicroUsd'> | undefined,
): number | undefined {
  return row?.limitMicroUsd ?? settings.workItemCostLimitMicroUsd
}

/**
 * Tells whether a Work Item's reached mark is in effect. Raising the limit above the marked one, for
 * the Team or for the Work Item, lifts the mark without deleting it. A mark placed on another creation
 * generation of the same ID is not in effect either: the Work Item it was placed on was deleted, and the
 * one that now holds the ID has none of its runs (ADR 0149).
 *
 * @param row - The Work Item's limit row, if one exists.
 * @param effectiveLimit - Limit that applies now, from {@link resolveWorkItemCostLimit}.
 * @param generation - Creation generation of the Work Item as it is now.
 * @returns Whether new runs on the Work Item are refused because its cost reached the limit.
 */
export function isWorkItemCostLimitReached(
  row: Pick<WorkItemAgentCostLimit, 'reachedLimitMicroUsd' | 'workItemGeneration'> | undefined,
  effectiveLimit: number | undefined,
  generation: WorkItemGeneration,
): boolean {
  return row?.reachedLimitMicroUsd !== undefined && row.workItemGeneration !== undefined &&
    isSameWorkItemGeneration(row.workItemGeneration, generation) &&
    effectiveLimit !== undefined && effectiveLimit <= row.reachedLimitMicroUsd
}
