import {
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD,
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD,
  isWorkItemCostLimitMicroUsd,
  type AgentSettings,
  type UpdateWorkItemAgentCostLimitRequest,
} from '@mukuroji/contracts'
import { AgentRunError } from './agent-run-error'

/** Schema version of the stored per-Work-Item AI cost limit row (ADR 0149). */
export const WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION = 1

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
   * Project the Work Item was assigned to when the mark was placed or last checked, kept as a record of
   * the row; absent for a Work Item without a Project. It may lag a move, so it never decides who may
   * see the mark: the list of marked Work Items authorizes each one against its current Project.
   */
  projectId?: string
  /** UTC ISO 8601 time of the manager's last limit change. */
  updatedAt?: string
  /** Member key of the manager who last changed the limit. */
  updatedBy?: string
}

/** What one manager's save of a Work Item's own limit committed, kept to replay a retried save. */
export type WorkItemAgentCostLimitSave = Pick<WorkItemAgentCostLimit, 'workItemId' | 'revision' | 'limitMicroUsd'>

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
 * Validates a manager's change of a Work Item's own AI cost limit.
 *
 * @param value - Untrusted JSON body.
 * @returns The validated change.
 * @throws AgentRunError `validation_failed` naming the field that is wrong.
 */
export function readUpdateWorkItemAgentCostLimitRequest(value: unknown): UpdateWorkItemAgentCostLimitRequest {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'The Work Item AI cost limit body is required.')
  const unknownField = Object.keys(value).find((field) => field !== 'expectedRevision' && field !== 'limitMicroUsd')
  if (unknownField !== undefined) {
    throw new AgentRunError('validation_failed', `The Work Item AI cost limit does not accept field "${unknownField}".`, {
      pointer: `/${unknownField}`,
    })
  }
  const { expectedRevision, limitMicroUsd } = value
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new AgentRunError('validation_failed', 'expectedRevision must be a non-negative integer.', { pointer: '/expectedRevision' })
  }
  if (limitMicroUsd !== null && !isWorkItemCostLimitMicroUsd(limitMicroUsd)) {
    throw new AgentRunError(
      'validation_failed',
      `limitMicroUsd must be null or a multiple of ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} from ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} to ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD}.`,
      { pointer: '/limitMicroUsd' },
    )
  }
  return { expectedRevision, limitMicroUsd }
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
    saved.revision === update.expectedRevision + 1 &&
    saved.limitMicroUsd === (update.limitMicroUsd ?? undefined)
}

/** Schema version of the stored progress of a Work Item's AI cost reads (ADR 0149). */
export const WORK_ITEM_AGENT_COST_READ_SCHEMA_VERSION = 1

/**
 * How far one run's usage was read for its Work Item's AI cost (ADR 0149). The member's usage rows
 * are read in sort key order, which begins with the bucket start, so the cost covers every row of the
 * run's range in the buckets before {@link WorkItemAgentCostRunCheckpoint.bucketStart}. Every field
 * has a bounded length, so the checkpoints of all the runs a check reads fit in one row: a run ID of 40
 * characters, a bucket start of 20, and a cost of at most 16 digits take at most 104 bytes as DynamoDB
 * counts them with their attribute names, about 104 KB for 1,000 runs, well under its 400 KB item limit.
 */
export type WorkItemAgentCostRunCheckpoint = {
  /** Run whose usage was read. */
  runId: string
  /**
   * Start of the usage bucket the next read of the run starts at, inclusive, so the rows of this
   * bucket are read again. It is the bucket of the last row, of any instance, of a page that had more
   * rows after it, and it started no later than the margin before the check that saved it, so every
   * earlier bucket ended long enough before that check for no more usage to arrive in it. A single
   * bucket with more rows than one page holds keeps the checkpoint at its start.
   */
  bucketStart: string
  /** Estimated cost in millionths of US dollars of the run's instance in the rows before the bucket. */
  costMicroUsd: number
}

/**
 * Saved progress of the reads of one Work Item's AI cost (ADR 0149), so that a check continues where
 * an earlier one stopped instead of reading the same pages again.
 */
export type WorkItemAgentCostReadProgress = {
  /** Compare-and-set revision: each save raises it by one, starting at 1. */
  revision: number
  /** One checkpoint per run whose usage needed more than one page, in the order of the runs read. */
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
 * the Team or for the Work Item, lifts the mark without deleting it.
 *
 * @param row - The Work Item's limit row, if one exists.
 * @param effectiveLimit - Limit that applies now, from {@link resolveWorkItemCostLimit}.
 * @returns Whether new runs on the Work Item are refused because its cost reached the limit.
 */
export function isWorkItemCostLimitReached(
  row: Pick<WorkItemAgentCostLimit, 'reachedLimitMicroUsd'> | undefined,
  effectiveLimit: number | undefined,
): boolean {
  return row?.reachedLimitMicroUsd !== undefined && effectiveLimit !== undefined && effectiveLimit <= row.reachedLimitMicroUsd
}
