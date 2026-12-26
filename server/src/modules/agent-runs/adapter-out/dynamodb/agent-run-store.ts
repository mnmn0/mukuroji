import { createHash } from 'node:crypto'
import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  AGENT_RUN_REPORT_KINDS,
  AGENT_RUN_RUNTIMES,
  AGENT_RUN_SCHEMA_VERSION,
  AGENT_SETTINGS_SCHEMA_VERSION,
  AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS,
  AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX,
  PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  isAgentRunRuntime,
  isArtifactRepositoryPath,
  isCanonicalWorkItemKey,
  isWorkItemCostLimitMicroUsd,
  type AgentRunOutcome,
  type AgentRunReportAnswer,
  type AgentSettings,
  type ProjectAgentPolicy,
  type UpdateProjectAgentPolicyRequest,
  type UpdateWorkItemAgentCostLimitRequest,
  type WorkspaceAgentDefaults,
} from '@mukuroji/contracts'
import {
  createDefaultProjectAgentPolicy,
  createSavedProjectAgentPolicy,
  isSameProjectAgentPolicySave,
} from '../../domain/project-agent-policy'
import {
  applyWorkspaceAgentDefaults,
  calculateLeaseExpiry,
  createDefaultAgentSettings,
  createDefaultWorkspaceAgentDefaults,
  createSavedAgentSettings,
  createSavedWorkspaceAgentDefaults,
  isAgentRunId,
  type StoredAgentRun,
  type AgentRunRevocation,
  type StoredAgentRunClaim,
  type ValidatedAgentSettingsUpdate,
  type ResolvedAgentSettings,
  type ValidatedWorkspaceAgentDefaultsUpdate,
} from '../../domain/agent-run'
import { isAgentRunQuestionReport, readAgentRunReportDetails, type AgentRunReportDetails, type StoredAgentRunReport } from '../../domain/agent-run-report'
import { isUsageBucketStart } from '../../domain/agent-run-usage'
import {
  fitsWorkItemAgentCostCheckpointRecordKey,
  WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION,
  WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS,
  WORK_ITEM_AGENT_COST_READ_SCHEMA_VERSION,
  isSameWorkItemCostLimitSave,
  type WorkItemAgentCostLimit,
  type WorkItemAgentCostLimitSave,
  type WorkItemAgentCostMarkResult,
  type WorkItemAgentCostReadProgress,
  type WorkItemAgentCostRunCheckpoint,
  type WorkItemAgentCostWriteResult,
} from '../../domain/work-item-agent-cost-limit'
import { isSameWorkItemGeneration, type WorkItemGeneration } from '../../domain/work-item-generation'
import {
  AgentRunError,
  createAgentRunCommitConflictError,
  createAgentRunIntegrityError,
  createAgentRunNotActiveError,
  createAgentRunStorageUnavailableError,
} from '../../domain/agent-run-error'
import type { StoredAgentDispatch, StoredAgentDispatchClaim } from '../../domain/agent-dispatch'
import {
  agentDispatchClaimRecordKey,
  agentDispatchRecordKey,
  createAgentDispatchExchangeItems,
  createAgentDispatchFailureItems,
  createAgentDispatchRepositoryItems,
  createAgentDispatchSentItems,
  createAgentDispatchItems,
  parseAgentDispatch,
  parseAgentDispatchClaim,
} from './agent-dispatch-rows'
import { isTransientDynamoDbFailure } from './transient-failure'

/** How far before a run's start the lookup of one of its reports begins, in milliseconds. */
const reportLookupStartMarginMilliseconds = 60_000

/** One item of a DynamoDB write transaction. */
export type AgentRunTransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Index that lists one Work Item's runs by start time. */
export const AGENT_RUN_WORK_ITEM_INDEX_NAME = 'WorkItemRunIndex'

/** Sparse index that lists a Team's active runs by lease expiry. */
export const AGENT_RUN_ACTIVE_INDEX_NAME = 'ActiveRunIndex'

/**
 * Sparse index that lists a Team's finished runs by finish time. Failed runs have their own
 * partition, so the board reads every failure without reading the other finished runs.
 */
export const AGENT_RUN_FINISHED_INDEX_NAME = 'FinishedRunIndex'

/**
 * Sparse index of the Teams that file runs to Triage and of failed runs waiting to be filed. Both
 * partitions stay small, so neither is sharded.
 */
export const AGENT_RUN_TRIAGE_INDEX_NAME = 'AgentRunTriageIndex'

/** Triage index partition of the settings rows of Teams that file failed or stalled runs. */
const triageTeamPartition = 'triage-filing-team'

/** Triage index partition of failed runs not yet filed, oldest finish first. */
export const triageFailedRunPartition = 'triage-failed-run'

/** Sort key of a Team's stall sweep watermark: the last active run the sweep passed. */
export const stallWatermarkRecordKey = 'agent-run-triage-stall-watermark'

/** Partition and sort key of the Team where the last bounded stall sweep stopped. */
export const triageSweepResumeKey = { directoryTeamId: 'agent-run-triage-sweep', recordKey: 'resume-team' }

/** Largest page a list query returns. */
const maximumPageSize = 100

/** Keys one `BatchGetItem` request of a history page's strong re-read names; DynamoDB allows 100. */
const runsPerBatchGet = 100

/** Batch reads of one key chunk before a history page gives up for the caller to retry. */
const runRereadAttempts = 3

/** First wait before reading unprocessed run keys again; it doubles on each attempt. */
const runRereadBackoffMs = 50

/**
 * Waits for a backoff, and no longer than the caller's deadline. A wait that is not watched would hold
 * the caller until it ran out even though the reads it leads to can no longer be made, so the wait ends
 * as soon as the signal fires and reports the signal's own reason, like every read the deadline stopped.
 *
 * @param delayMs - Milliseconds of the backoff.
 * @param signal - Deadline of the caller, if any.
 * @returns A promise that resolves once the backoff passed.
 * @throws The signal's reason when it is or becomes aborted, with the timer cleared.
 */
async function waitUnlessAborted(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted()
  if (signal === undefined) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Ends the wait with the deadline's reason once it fires. */
  let abort = (): void => undefined
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, delayMs)
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
  } finally {
    // Neither the timer nor the listener outlives the wait, however it ended.
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

/** Minimal DynamoDB command boundary used by the Agent Run store. */
export type AgentRunDocumentClient = {
  /**
   * Sends one read, query, update, or transaction. The options carry the caller's `abortSignal` to the
   * SDK, which gives up on a request in flight once it fires.
   */
  send(command: BatchGetCommand | GetCommand | QueryCommand | UpdateCommand | TransactWriteCommand, options?: {
    /** Stops the request, in flight included, once it is aborted. */
    abortSignal?: AbortSignal
  }): Promise<{
    /** Strongly read item. */
    Item?: Record<string, unknown>
    /** Query page. */
    Items?: Record<string, unknown>[]
    /** Key of the last evaluated item when more items remain. */
    LastEvaluatedKey?: Record<string, unknown>
    /** Items a batch read returned, by table name; a key with no item is left out. */
    Responses?: Record<string, Record<string, unknown>[]>
    /** Keys a batch read did not reach, by table name, to ask for again. */
    UnprocessedKeys?: Record<string, {
      /** Keys of the table that were not read. */
      Keys?: Record<string, unknown>[]
    }>
  }>
}

/** One page of runs and the opaque continuation for the next page. */
export type AgentRunPage = {
  /** Runs in index order. */
  runs: StoredAgentRun[]
  /** Continuation for the next page; absent on the last page. */
  nextCursor?: string
}

/** Which finished runs a finished-run index query reads. */
export type AgentRunFinishedGroup = 'failed' | 'other'

/** A finished run as the finished-run index projects it. */
export type AgentRunFinishedEntry = {
  /** Run ID. */
  runId: string
  /** Work Item of the run. */
  workItemId: string
  /** How the run finished. */
  outcome: AgentRunOutcome
  /** Finish time. */
  finishedAt: string
}

/** One page of the finished-run index and the opaque continuation for the next page. */
export type AgentRunFinishedPage = {
  /** Finished runs, newest finish first. */
  runs: AgentRunFinishedEntry[]
  /** Continuation for the next page; absent on the last page. */
  nextCursor?: string
}

/** A Team whose Agent settings file failed or stalled runs to Triage. */
export type AgentRunTriageTeam = {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
}

/** A failed run waiting in the Triage outbox. */
export type AgentRunTriageOutboxEntry = {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Run ID. */
  runId: string
}

/** Where the stall sweep of a Team continues. */
export type AgentRunStallPosition = {
  /** Last run every later sweep may skip: passed, and long enough past its lease for the index to have settled. */
  watermark?: string
  /** Last run a pass that stopped at its read bound passed; the next sweep continues after it. */
  resume?: string
}

/** One page of Teams that file runs to Triage. */
export type AgentRunTriageTeamPage = {
  /** Teams in index order. */
  teams: AgentRunTriageTeam[]
  /** Continuation for the next page; absent on the last page. */
  nextCursor?: string
}

/** Persistence port of the worker that files failed and stalled runs to Triage. */
export interface AgentRunTriageStore {
  /**
   * Lists the Teams whose settings file failed or stalled runs. The index is eventually
   * consistent, so the worker reads each Team's settings again before acting.
   * @param cursor - Continuation from a previous page.
   * @param limit - Page size from 1 to 100.
   * @param from - Team the first page starts at, inclusive; ignored with a cursor.
   * @returns One page of Teams.
   */
  listTriageTeams(cursor: string | undefined, limit: number, from?: AgentRunTriageTeam): Promise<AgentRunTriageTeamPage>
  /**
   * Reads the Team where the previous stall sweep stopped at its bound.
   * @returns The Team to resume from, or undefined to start from the first Team.
   */
  readTriageSweepResumeTeam(): Promise<AgentRunTriageTeam | undefined>
  /**
   * Saves the Team the next stall sweep resumes from, or clears it after a sweep reached the last Team.
   * @param team - Team to resume from, or undefined.
   */
  saveTriageSweepResumeTeam(team: AgentRunTriageTeam | undefined): Promise<void>
  /**
   * Reads where the stall sweep continues in a Team.
   * @param team - Team.
   * @returns Opaque watermark and resume positions; both are absent before the first pass.
   */
  readStallPosition(team: AgentRunTriageTeam): Promise<AgentRunStallPosition>
  /**
   * Lists a Team's active runs after a watermark, soonest lease expiry first. A lease only moves
   * later, so a run before the watermark was already passed.
   * @param team - Team.
   * @param after - Position from {@link AgentRunTriageStore.readStallPosition}.
   * @param cursor - Continuation from a previous page.
   * @param limit - Page size from 1 to 100.
   * @returns One page of runs.
   */
  listStallCandidates(team: AgentRunTriageTeam, after: string | undefined, cursor: string | undefined, limit: number): Promise<AgentRunPage>
  /**
   * Moves a Team's watermark past a run as it was listed; the watermark never moves back.
   * @param run - Last run the sweep passed, as listed.
   */
  saveStallWatermark(run: StoredAgentRun): Promise<void>
  /**
   * Saves the run a pass stopped after at its read bound, or clears it once a pass read to the end.
   * @param team - Team.
   * @param run - Last run the pass passed, as listed, or undefined to clear.
   */
  saveStallResume(team: AgentRunTriageTeam, run: StoredAgentRun | undefined): Promise<void>
  /**
   * Lists failed runs not yet filed, oldest finish first.
   * @param limit - Largest number of entries, from 1 to 100.
   * @returns Outbox entries; the worker reads each run again before acting.
   */
  listFailedRunsToTriage(limit: number): Promise<AgentRunTriageOutboxEntry[]>
  /**
   * Removes a run from the Triage outbox after it was filed or deliberately skipped.
   * @param entry - Outbox entry.
   */
  clearFailedRunTriage(entry: AgentRunTriageOutboxEntry): Promise<void>
  /**
   * Moves a run whose filing failed to the back of the Triage outbox, so it is retried after the
   * runs behind it instead of holding them back.
   * @param entry - Outbox entry.
   * @param now - Failure time; later than the finish of every run already in the outbox.
   */
  deferFailedRunTriage(entry: AgentRunTriageOutboxEntry, now: Date): Promise<void>
  /**
   * Records that a stalled run was filed, while it is still active with the lease that was read.
   * @param run - Stalled run as read.
   * @param now - Filing time.
   * @returns False when the run changed since it was read, such as a heartbeat or a finish.
   */
  markStallTriaged(run: StoredAgentRun, now: Date): Promise<boolean>
}

/** Read bounds of one page of a Work Item's reports. */
export type ListWorkItemReportsOptions = {
  /**
   * Whether the page is read with one Query. A Query that stops at 1 MB then ends the page early,
   * and the page still carries a cursor, so the caller can report the read as incomplete.
   */
  singleQuery?: boolean
}

/** Persistence port for Agent Runs, claims, and Team Agent settings. */
export interface AgentRunStore {
  /**
   * Strongly reads one run.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param runId - Run ID.
   * @param signal - Deadline of the caller; the read is given up, in flight included, once it fires.
   * @returns The run, or undefined when it does not exist.
   * @throws The signal's reason once it stopped the read.
   * @throws AgentRunError `temporarily_unavailable` when the read failed for a reason that may pass on retry.
   */
  getRun(directoryId: string, teamId: string, runId: string, signal?: AbortSignal): Promise<StoredAgentRun | undefined>
  /**
   * Strongly reads the claim of one Work Item.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns The claim, or undefined when no run holds the Work Item.
   */
  getClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentRunClaim | undefined>
  /**
   * Strongly reads the ID of the newest run started on one Work Item. Every start, take over, and
   * resume records it in the same transaction as the run, unlike the eventually consistent history index.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param signal - Deadline of the caller; the read is given up, in flight included, once it fires.
   * @returns The run ID, or undefined when no run has been recorded since the record was introduced.
   * @throws The signal's reason once it stopped the read.
   * @throws AgentRunError `temporarily_unavailable` when the read failed for a reason that may pass on retry.
   */
  getLatestRunId(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<string | undefined>
  /**
   * Strongly reads whether a person released, or another instance took over, a run of this member
   * and instance on the Work Item since the instance last started one there.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param revocation - Work Item, member, and instance hash.
   * @returns True when the instance must start a new run before acting on the Work Item.
   */
  isInstanceRevoked(directoryId: string, teamId: string, revocation: AgentRunRevocation): Promise<boolean>
  /**
   * Strongly reads Team Agent settings with the Workspace defaults applied.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns Saved settings, or the Workspace defaults at revision 0, with the Workspace brief.
   */
  getSettings(directoryId: string, teamId: string): Promise<ResolvedAgentSettings>
  /**
   * Strongly reads the Workspace agent defaults.
   * @param directoryId - Workspace ID.
   * @returns Saved defaults or the built-in ones at revision 0.
   */
  getWorkspaceAgentDefaults(directoryId: string): Promise<WorkspaceAgentDefaults>
  /**
   * Replaces the Workspace agent defaults with revision CAS. Like Team settings, every committed key
   * keeps a receipt, so a retry with the same key and values returns what that save committed.
   * @param directoryId - Workspace ID.
   * @param update - Validated update including the expected revision.
   * @param actorMemberKey - Editor.
   * @param now - Save time.
   * @param mutationKey - Opaque key of this save.
   * @param extraItems - Audit writes committed with the defaults.
   * @returns The saved defaults.
   */
  saveWorkspaceAgentDefaults(
    directoryId: string,
    update: ValidatedWorkspaceAgentDefaultsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<WorkspaceAgentDefaults>
  /**
   * Replaces Team Agent settings with revision CAS.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param update - Validated update including the expected revision.
   * @param actorMemberKey - Editor.
   * @param now - Save time.
   * @param mutationKey - Opaque key of this save. Every committed key keeps a receipt: a retry with the
   * same key and values returns the settings that save committed, and any other reuse is a conflict.
   * @param extraItems - Audit writes committed with the settings.
   * @returns The saved settings.
   */
  saveSettings(
    directoryId: string,
    teamId: string,
    update: ValidatedAgentSettingsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<AgentSettings>
  /**
   * Strongly reads one Project's agent runtime policy (ADR 0137).
   * @param directoryId - Workspace ID.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @returns The saved policy, or the default at revision 0 that allows every runtime.
   */
  getProjectAgentPolicy(directoryId: string, teamId: string, projectId: string): Promise<ProjectAgentPolicy>
  /**
   * Strongly reads every saved Project agent runtime policy of one Team, reading every page.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns Saved policies, one per Project that has one, in sort key order.
   */
  listProjectAgentPolicies(directoryId: string, teamId: string): Promise<ProjectAgentPolicy[]>
  /**
   * Replaces one Project's agent runtime policy with revision CAS.
   * @param directoryId - Workspace ID.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @param update - Validated update including the expected revision.
   * @param actorMemberKey - Editor.
   * @param now - Save time.
   * @param mutationKey - Opaque key of this save. Every committed key keeps a receipt: a retry with
   * the same key and values returns the policy that save committed, and any other reuse is a conflict.
   * @param extraItems - Audit writes committed with the policy.
   * @returns The saved policy.
   */
  saveProjectAgentPolicy(
    directoryId: string,
    teamId: string,
    projectId: string,
    update: UpdateProjectAgentPolicyRequest,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<ProjectAgentPolicy>
  /**
   * Builds the check that a Project's agent runtime policy is still at the revision a run read, so a
   * policy saved after the read fails the run's transaction instead of being missed.
   * @param directoryId - Workspace ID.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @param revision - Revision that was read; `0` means no policy row exists.
   * @returns ConditionCheck on the policy row.
   */
  createProjectAgentPolicyRevisionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
    revision: number,
  ): AgentRunTransactItem
  /**
   * Strongly reads one Work Item's AI cost limit row (ADR 0149).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param signal - Deadline of the caller; the read is given up, in flight included, once it fires.
   * @returns The row, or undefined when neither a limit nor a reached mark was ever saved.
   * @throws The signal's reason once it stopped the read.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   */
  getWorkItemCostLimit(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostLimit | undefined>
  /**
   * Strongly reads every Work Item AI cost limit row of one Team, reading every page.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns Rows in sort key order.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   */
  listWorkItemCostLimits(directoryId: string, teamId: string): Promise<WorkItemAgentCostLimit[]>
  /**
   * Marks a Work Item's AI cost as having reached a limit, creating its row when absent. The mark is a
   * compare-and-set on the generation the caller read from the row: a row read without a mark is marked
   * while it still has none, the generation the caller read as its own only moves the mark up, so
   * concurrent and repeated calls converge on the highest limit reached, and any other generation it read
   * is replaced, which is how a Work Item created under the ID of a deleted one takes over its
   * predecessor's mark. Nothing compares the two creation times, so the mark does not depend on the
   * order of the clocks that stamped them; a write of an earlier generation that lands late read no mark,
   * its own generation, or a still earlier one, so it writes nothing once the successor's mark is there
   * (ADR 0149). A new mark also records the Work Item's current Project. Only the mark's own fields are
   * written, so a manager's limit saved meanwhile is kept.
   *
   * A caller that announces the mark, and a caller that replaces the mark of another generation, also
   * passes a `ConditionCheck` on the canonical Work Item row, so a Work Item deleted and created again
   * while the check ran keeps this write out of its successor's row. The mark, that check, and the
   * writes that announce a new mark commit as one transaction, so nobody is told of a mark that was not
   * placed. Without `extraItems`, without that check, and without `activeRunIds` the mark is a single
   * conditional update, which a mark of another generation that lands on a successor's row leaves inert:
   * it limits nobody and the successor's own check replaces it. A mark of a Work Item whose runs have all
   * finished, or whose finished runs reached the limit on their own, announcing nothing and replacing no
   * other generation's mark, therefore stays that single conditional update.
   *
   * The runs the cost was added up for while they had not finished are fenced as well: each of them is
   * committed with a `ConditionCheck` that the run row is still `active`, so a run closed before its
   * lease between the count and this write, whose range then ends at its finish instead of at the lease
   * the count read it to, leaves the mark out, and its announcement with it. The next check adds the cost
   * up over the narrower ranges and marks the Work Item if it still reaches the limit, instead of a mark
   * standing on usage that is no longer the Work Item's and being trusted ahead of every later count
   * (ADR 0149).
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param generation - Creation generation of the Work Item, recorded with the mark.
   * @param expectedGeneration - Generation of the mark the caller read, or undefined when it read
   * no row or a row without a mark.
   * @param projectId - Project the Work Item is assigned to, or undefined when it has none.
   * @param limitMicroUsd - Effective limit the cost reached.
   * @param now - Time of the finding.
   * @param workItemGenerationCheck - Condition check on the canonical Work Item row, committed with the
   * mark, that asserts the Work Item still carries `generation`. Built by the caller, which owns the Work
   * Item table name and key, as the condition checks of a run commit are.
   * @param extraItems - Writes that commit only with a new mark, such as the event that announces it.
   * @param activeRunIds - Runs the cost was added up for while they had not finished, each of which the
   * mark requires to be `active` still. The store owns the run rows, so it builds these checks itself.
   * At most {@link WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS}, which keeps the transaction within
   * DynamoDB's item limit, `extraItems` included.
   * @param announcementPending - Whether the mark still owes its announcement, because the caller could
   * not read whom to tell. The flag is written with the mark and removed by every mark that owes
   * nothing, so it belongs to the mark the row carries and never outlives it
   * ({@link announceWorkItemCostLimitMark}).
   * @returns `written` when the mark is new: the row still had no mark, a lower one of this generation,
   * or still the generation the caller read as another one. `rejected` when the row's own condition did
   * not hold. `generation-not-confirmed` when the Work Item no longer carries `generation`, which leaves
   * the mark unplaced and its announcement unwritten. `active-run-not-confirmed` when one of
   * `activeRunIds` has finished since it was counted, which leaves both unwritten as well.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   * @throws The transaction's cancellation unchanged when one of `extraItems` caused it.
   * @throws RangeError when more than {@link WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS} runs are
   * fenced, which the caller bounds before it writes.
   */
  markWorkItemCostLimitReached(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    expectedGeneration: WorkItemGeneration | undefined,
    projectId: string | undefined,
    limitMicroUsd: number,
    now: Date,
    workItemGenerationCheck?: AgentRunTransactItem,
    extraItems?: readonly AgentRunTransactItem[],
    activeRunIds?: readonly string[],
    announcementPending?: boolean,
  ): Promise<WorkItemAgentCostMarkResult>
  /**
   * Announces a mark that was placed without its announcement, and clears what it owes in the same
   * transaction (ADR 0149). The update removes the owed flag while the row still carries that very mark:
   * the same creation generation, the same limit, and the same `reachedAt`. So exactly one caller clears
   * it, and the notification its transaction carries is written exactly once, whatever number of checks
   * find the mark owing. A mark that was replaced, raised, or re-placed since carries another time or
   * limit, and the write holds nothing then.
   *
   * A caller that announces also passes the `ConditionCheck` on the canonical Work Item row, as the mark
   * that announces does, so a Work Item deleted and created again since the mark was placed is not
   * announced to its successor's assignee and managers. With neither that check nor `extraItems`, which is
   * how a mark that turns out to tell nobody gives up what it owes, the write is a single conditional
   * update.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param generation - Creation generation the mark was placed on.
   * @param reachedLimitMicroUsd - Limit of the mark as it was read.
   * @param reachedAt - Time of the mark as it was read, which also names its notification.
   * @param workItemGenerationCheck - Condition check on the canonical Work Item row, committed with the
   * announcement, that asserts the Work Item still carries `generation`.
   * @param extraItems - Writes that commit only with the clearing, namely the event that announces the
   * mark.
   * @returns `written` when this call cleared what the mark owed, so its `extraItems` were written.
   * `rejected` when the row owes nothing any more or no longer carries that mark, which leaves them
   * unwritten. `generation-not-confirmed` when the Work Item no longer carries `generation`.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   * @throws The transaction's cancellation unchanged when one of `extraItems` caused it, as a second
   * announcement of the same mark does.
   */
  announceWorkItemCostLimitMark(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    reachedLimitMicroUsd: number,
    reachedAt: string,
    workItemGenerationCheck?: AgentRunTransactItem,
    extraItems?: readonly AgentRunTransactItem[],
  ): Promise<WorkItemAgentCostWriteResult>
  /**
   * Saves or removes the limit a manager set for one Work Item alone, with revision CAS. Only the
   * manager's fields are written, so the reached mark is kept; it stops applying by itself once the
   * effective limit rises above it.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param update - Validated change; revision `0` matches a Work Item without a row or with a row
   * that only a mark created.
   * @param actorMemberKey - Manager who saves.
   * @param now - Save time.
   * @param mutationKey - Opaque key of this save. Every committed key keeps a receipt: a retry with
   * the same key and change replays the save, and any other reuse is a conflict.
   * @param extraItems - Checks that what authorized the save still holds, such as the caller's
   * membership, the Work Item's Project and creation generation, and the Team Agent settings revision a
   * saved limit was read against, with the audit write committed alongside them.
   * @returns The Work Item's row as it is after the save or its replay.
   * @throws AgentRunError `conflict` when the row's revision moved, the key was used for another change,
   * or one of `extraItems` no longer holds, which asks the caller to reload the limit. This key had not
   * committed a save when it is thrown, except one for another change.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on
   * retry, or while another transaction that may be this same save holds the row or the receipt.
   */
  saveWorkItemCostLimit(
    directoryId: string,
    teamId: string,
    workItemId: string,
    update: UpdateWorkItemAgentCostLimitRequest,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<WorkItemAgentCostLimit>
  /**
   * Reads what an earlier save of one Work Item's own limit committed under this key, so a retry is told
   * apart from a new save before the guards only a new save must pass (ADR 0149).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param mutationKey - Opaque key of the save, as {@link saveWorkItemCostLimit} received it.
   * @returns The committed save, or undefined when no save used the key.
   * @throws AgentRunError `temporarily_unavailable` when the read failed for a reason that may pass on retry.
   */
  getWorkItemCostLimitReceipt(
    directoryId: string,
    teamId: string,
    mutationKey: string,
  ): Promise<WorkItemAgentCostLimitSave | undefined>
  /**
   * Replaces the Project recorded with a mark that is still at the given limit, still belongs to the
   * same creation generation, and still records the Project the caller read, so the record follows a
   * Work Item that moved after it was marked. Visibility never reads this record. Nothing is written
   * when the mark, its generation, or the recorded Project has moved since it was read, which keeps a
   * write the caller stopped waiting for from setting a Project that a later check recorded back to the
   * one before the move, and from touching a successor's mark under the same ID (ADR 0149).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param generation - Creation generation of the mark as it was read.
   * @param reachedLimitMicroUsd - Limit of the mark as it was read.
   * @param expectedProjectId - Project the row recorded when it was read, or undefined when it recorded none.
   * @param projectId - Project the Work Item is assigned to now, or undefined when it has none.
   * @returns Resolves once the Project is recorded or the row is found to have moved.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   */
  recordWorkItemCostLimitProject(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    reachedLimitMicroUsd: number,
    expectedProjectId: string | undefined,
    projectId: string | undefined,
  ): Promise<void>
  /**
   * Strongly reads how far the checks of one Work Item's AI cost read its runs' usage (ADR 0149).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param signal - Deadline of the caller; the read is given up, in flight included, once it fires.
   * @returns The saved progress, or undefined when no check saved any.
   * @throws The signal's reason once it stopped the read.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on
   * retry, or the stored row is malformed.
   */
  getWorkItemCostReadProgress(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostReadProgress | undefined>
  /**
   * Replaces the saved progress of one Work Item's AI cost reads while it is still at the revision the
   * check read, so a concurrent check that saved first keeps its progress and this one writes nothing.
   * The same revision check keeps a save of an earlier creation generation that lands late from
   * replacing a successor's progress, since that save carries the revision it read (ADR 0149).
   *
   * A caller that saves over the progress row of another generation also passes a `ConditionCheck` on the
   * canonical Work Item row, which the save commits with as one transaction, so a Work Item deleted and
   * created again while the check ran keeps this save out of its successor's row. Without one the save is
   * a single conditional update, which is the same-generation path every ordinary check takes.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param generation - Creation generation of the Work Item the checkpoints were read for.
   * @param runs - Checkpoints to save, one per run.
   * @param expectedRevision - Revision the check read; `0` when no progress was saved.
   * @param now - Time of the check.
   * @param workItemGenerationCheck - Condition check on the canonical Work Item row, committed with the
   * save, that asserts the Work Item still carries `generation`.
   * @returns `written` when the progress was saved at the next revision, `rejected` when another check
   * saved first, and `generation-not-confirmed` when the Work Item no longer carries `generation`.
   * @throws AgentRunError `temporarily_unavailable` when the request failed for a reason that may pass on retry.
   */
  saveWorkItemCostReadProgress(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    runs: readonly WorkItemAgentCostRunCheckpoint[],
    expectedRevision: number,
    now: Date,
    workItemGenerationCheck?: AgentRunTransactItem,
  ): Promise<WorkItemAgentCostWriteResult>
  /**
   * Strongly reads one hand-off of a Work Item to a GitHub Actions agent (ADR 0147).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param dispatchId - Dispatch ID.
   * @returns The dispatch, or undefined when it does not exist or TTL removed it.
   */
  getDispatch(directoryId: string, teamId: string, dispatchId: string): Promise<StoredAgentDispatch | undefined>
  /**
   * Strongly reads the dispatch claim of one Work Item, expired or not.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns The claim, or undefined when no dispatch claimed the Work Item or TTL removed the claim.
   */
  getDispatchClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentDispatchClaim | undefined>
  /**
   * Builds the writes that record a new dispatch and claim its Work Item while it is pending.
   * @param dispatch - New dispatch in the `dispatched` state.
   * @returns The dispatch put, which fails when the dispatch exists, then the claim put, which fails
   * while the claim of another dispatch has not expired.
   */
  createDispatchItems(dispatch: StoredAgentDispatch): AgentRunTransactItem[]
  /**
   * Builds the writes that mark a dispatch GitHub refused, or never confirmed, as failed and release its claim.
   * @param dispatch - Dispatch as recorded.
   * @param releaseClaim - Whether the claim names the dispatch as read.
   * @returns The state update conditioned on the dispatch still being `sending`, then, when
   * releasing, the claim delete conditioned on the claim still naming the dispatch.
   */
  createDispatchFailureItems(dispatch: StoredAgentDispatch, releaseClaim: boolean): AgentRunTransactItem[]
  /**
   * Builds the writes that consume a dispatch once for the agent's credential.
   * @param dispatch - Dispatch as read.
   * @param now - Exchange time.
   * @returns The state update conditioned on the dispatch still being `dispatched` before its
   *   deadline, then a check that the Work Item's claim still names this reservation.
   */
  createDispatchExchangeItems(dispatch: StoredAgentDispatch, now: Date): AgentRunTransactItem[]
  /**
   * Builds the write that marks a dispatch GitHub took as `dispatched`, with the name the event went to.
   * @param dispatch - Dispatch as recorded.
   * @param repository - `owner/repo` the event went to.
   * @returns The update, conditioned on the dispatch still being `sending`.
   */
  createDispatchSentItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[]
  /**
   * Builds the write that records the current name of a dispatch's repository.
   * @param dispatch - Dispatch as recorded.
   * @param repository - `owner/repo` the event went to.
   * @returns The update, conditioned on the row still holding the name recorded in `dispatch`.
   */
  createDispatchRepositoryItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[]
  /**
   * Lists one Work Item's runs, newest first.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Page size from 1 to 100.
   * @param signal - Deadline of the caller; the index query and the strong reads of the page's runs are
   * given up, in flight included, once it fires.
   * @returns One page of runs.
   * @throws The signal's reason once it stopped a read of the page.
   * @throws AgentRunError `temporarily_unavailable` when a read failed for a reason that may pass on retry.
   */
  listWorkItemRuns(directoryId: string, teamId: string, workItemId: string, cursor: string | undefined, limit: number, signal?: AbortSignal): Promise<AgentRunPage>
  /**
   * Lists a Team's active runs, soonest lease expiry first.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Page size from 1 to 100.
   * @returns One page of active runs.
   */
  listActiveRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage>
  /**
   * Lists a Team's finished runs in storage order.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Evaluated items per page from 1 to 100; a page can be empty and still continue.
   * @returns One page of finished runs.
   */
  listFinishedRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage>
  /**
   * Lists a Team's finished runs from the finished-run index, newest finish first. The index is
   * eventually consistent and projects only the run's identity, outcome, and finish time.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param group - `failed` for failed runs, `other` for runs that finished any other way.
   * @param since - When given, only runs that finished at or after this ISO time.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Page size from 1 to 100.
   * @param until - When given, only runs that finished at or before this ISO time; the query skips
   *   later runs instead of reading them.
   * @returns One page of finished runs.
   */
  listFinishedRunsByTime(
    directoryId: string,
    teamId: string,
    group: AgentRunFinishedGroup,
    since: string | undefined,
    cursor: string | undefined,
    limit: number,
    until?: string,
  ): Promise<AgentRunFinishedPage>
  /**
   * Builds the writes that create a run, claim its Work Item, clear an earlier revocation of the
   * same member and instance on it, and record the run as the Work Item's newest run.
   * @param run - New active run.
   * @param latest - When given, the newest run the caller read; the record must still name it, or be absent when undefined.
   * @param latest.runId - Newest run ID the caller read, or undefined when it read none.
   * @returns Run and claim puts that fail when either already exists, the revocation delete, then the newest-run put.
   */
  createStartItems(run: StoredAgentRun, latest?: {
    /** Newest run ID the caller read, or undefined when it read none. */
    runId: string | undefined
  }): AgentRunTransactItem[]
  /**
   * Builds the checks that fence a Work Item mutation with the caller's claim and run. The lease is
   * extended after the mutation commits, so an older mutation never overwrites a newer heartbeat.
   * @param input - Scope, current run, instance hash, and time.
   * @returns Run and claim condition checks, or, without a run, claim and revocation checks that
   * reject an instance whose run a person released or another instance took over.
   */
  createMutationFenceConditionChecks(input: AgentRunFenceInput): AgentRunTransactItem[]
  /**
   * Builds a check that no run holds a Work Item, for writes that must not race a start.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns ConditionCheck that the claim row does not exist.
   */
  createClaimAbsentCheck(directoryId: string, teamId: string, workItemId: string): AgentRunTransactItem
  /**
   * Builds checks that the Agent settings a start read are still current. A Team that never saved
   * settings uses the Workspace defaults, so its check also covers the defaults revision.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param settings - Revisions the start read; Team revision `0` means the Team never saved settings.
   * @returns ConditionChecks on the settings row and, for an unsaved Team, the Workspace defaults row.
   */
  createSettingsRevisionChecks(
    directoryId: string,
    teamId: string,
    settings: Pick<ResolvedAgentSettings, 'revision' | 'workspaceDefaultsRevision'>,
  ): AgentRunTransactItem[]
  /**
   * Builds the writes that finish an active run, remove its claim, and, for a release or take over,
   * revoke the run's instance on the Work Item.
   * @param run - Finished form of the run.
   * @param expectedInstanceIdHash - Instance that must still own the run, when an agent closes it.
   * @param fenceProgress - Also require the report count and last heartbeat that were read, so a
   *   response built from the read run describes the committed row; a concurrent report or
   *   heartbeat then fails the close like a run that is no longer active.
   * @returns Run update and claim delete conditioned on the run still being active, then any revocation put.
   */
  createCloseItems(run: StoredAgentRun, expectedInstanceIdHash?: string, fenceProgress?: boolean): AgentRunTransactItem[]
  /**
   * Builds the writes that hand a stalled run's Work Item to another instance: the stalled run is
   * superseded and its instance revoked, and the successor takes over the claim in place.
   * @param superseded - Superseded form of the stalled run.
   * @param successor - New active run of another instance on the same Work Item.
   * @returns Run update and claim replacement conditioned on the stalled run still holding an expired
   * lease, then the revocation put, the successor run put, and the successor's revocation delete.
   */
  createTakeOverItems(superseded: StoredAgentRun, successor: StoredAgentRun): AgentRunTransactItem[]
  /**
   * Builds the writes that save a structured report of an active run and renew its lease.
   * @param run - Active run as read; its `reportCount` is the sequence of its previous report.
   * @param report - Report numbered `run.reportCount + 1`, created at `now`.
   * @param now - Report time the lease is renewed from.
   * @returns Run update conditioned on the run still being active for the same instance and report
   * count with no newer heartbeat, the check that the run still holds its claim, the report put, and,
   * for a report that names a pull request, the update of the Work Item's pull request report generation.
   */
  createReportItems(run: StoredAgentRun, report: StoredAgentRunReport, now: Date): AgentRunTransactItem[]
  /**
   * Reads how many reports named a pull request on a Work Item, with a strongly consistent read. A
   * completion Gate reads it before the reports, so a report written after the Gate read them changes
   * it (ADR 0146).
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns The generation, `0` when no report named a pull request.
   */
  getPullRequestReportGeneration(directoryId: string, teamId: string, workItemId: string): Promise<number>
  /**
   * Builds a check that no report named a pull request on a Work Item since its generation was read.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param generation - Generation as read.
   * @returns ConditionCheck on the generation row.
   */
  createPullRequestReportGenerationCheck(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: number,
  ): AgentRunTransactItem
  /**
   * Builds the write that records a person's answer on a `blocker` or `handoff` report. It fails when
   * the report is gone or its answer changed since it was read, so two people never overwrite each
   * other's answer. A report read with an answer is answered again only in place of that answer, whose
   * comment the caller found deleted.
   * @param report - Report as read.
   * @param answer - Answer to record.
   * @returns The conditional report update.
   */
  createReportAnswerItems(report: StoredAgentRunReport, answer: AgentRunReportAnswer): AgentRunTransactItem[]
  /**
   * Lists one Work Item's structured reports, newest first, with strongly consistent reads.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Page size from 1 to 100.
   * @param options - Read bounds of the page; by default the store queries until the page is full.
   * @returns One page of reports.
   */
  listWorkItemReports(
    directoryId: string,
    teamId: string,
    workItemId: string,
    cursor: string | undefined,
    limit: number,
    options?: ListWorkItemReportsOptions,
  ): Promise<AgentRunReportPage>
  /**
   * Reads one report of a run with a strongly consistent read. Only the reports written while the run
   * held its Work Item are searched, so the read does not depend on how many reports the Work Item has.
   * @param run - Run the report belongs to.
   * @param sequence - Position of the report within the run.
   * @returns The report, or undefined when the run has no such report.
   */
  getRunReport(run: StoredAgentRun, sequence: number): Promise<StoredAgentRunReport | undefined>
  /**
   * Commits a standalone transaction of Agent Run writes and caller items.
   * @param items - Agent Run writes first, then audit or receipt writes.
   * @param fenceItemCount - Number of leading Agent Run writes whose failure means the run changed.
   */
  commit(items: readonly AgentRunTransactItem[], fenceItemCount: number): Promise<void>
  /**
   * Extends a lease in response to an explicit heartbeat, at most once per interval, while the run
   * still holds its Work Item's claim.
   * @param run - Active run.
   * @param instanceIdHash - Instance that must own the run.
   * @param now - Heartbeat time.
   * @param conditionChecks - Checks on other tables that must still hold, such as the Work Item's assignment.
   * @returns The run with the extended lease.
   */
  heartbeat(run: StoredAgentRun, instanceIdHash: string, now: Date, conditionChecks?: readonly AgentRunTransactItem[]): Promise<StoredAgentRun>
  /**
   * Extends a lease after a mutation that could only check the run; a finished run is left as is.
   * @param run - Run that fenced the mutation.
   * @param now - Mutation time.
   */
  extendLeaseAfterMutation(run: StoredAgentRun, now: Date): Promise<void>
}

/** One page of structured reports. */
export type AgentRunReportPage = {
  /** Reports in page order. */
  reports: StoredAgentRunReport[]
  /** Opaque continuation, present when more reports may exist. */
  nextCursor?: string
}

/** Input for building a mutation fence. */
export type AgentRunFenceInput = {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Mutated Work Item ID. */
  workItemId: string
  /** Hash of the caller's instance ID. */
  instanceIdHash: string
  /** Member the caller's credential acts for; an instance ID only counts together with its member. */
  assigneeUserId: string
  /** Active run the caller holds for the Work Item, when it sent one. */
  run?: StoredAgentRun
  /** Mutation time. */
  now: Date
}

/**
 * Builds the Team partition key shared with canonical Work Items.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @returns Partition key.
 */
export function createAgentRunPartition(directoryId: string, teamId: string): string {
  return `${directoryId}#team#${teamId}`
}

/**
 * Builds a run row key.
 *
 * @param runId - Run ID.
 * @returns Sort key.
 */
export function runRecordKey(runId: string): string {
  return `agent-run#${runId}`
}

/**
 * Builds a claim row key.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function claimRecordKey(workItemId: string): string {
  return `agent-run-claim#${workItemId}`
}

/**
 * Builds the key of the row that names a Work Item's newest run.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function latestRunRecordKey(workItemId: string): string {
  return `agent-run-latest#${workItemId}`
}

/**
 * Builds the key of the row that counts a Work Item's reports naming a pull request.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function pullRequestReportGenerationRecordKey(workItemId: string): string {
  return `agent-run-pr-reports#${workItemId}`
}

/**
 * Sort key of a run in the Work Item history index: start time, then run ID.
 * @param run - Run to place.
 * @returns The sort key.
 */
export function workItemRunSortKey(run: Pick<StoredAgentRun, 'startedAt' | 'runId'>): string {
  return `${run.startedAt}#${run.runId}`
}

/**
 * Builds the sort key of an instance revocation. The member and instance are hashed together so
 * neither can contain the key separator.
 *
 * @param revocation - Work Item, member, and instance hash.
 * @returns Sort key.
 */
export function revocationRecordKey(revocation: AgentRunRevocation): string {
  const subject = createHash('sha256').update(`${revocation.assigneeUserId}\u0000${revocation.instanceIdHash}`).digest('hex')
  return `agent-run-revoked#${revocation.workItemId}#${subject}`
}

/** Sort key of the Team Agent settings row. */
const settingsRecordKey = 'agent-settings'

/**
 * Builds the sort key of a settings save receipt.
 *
 * @param mutationKey - Opaque key of the save.
 * @returns Sort key.
 */
function settingsMutationRecordKey(mutationKey: string): string {
  return `agent-settings-mutation#${mutationKey}`
}

/** Sort key of the Workspace agent defaults row. */
const workspaceDefaultsRecordKey = 'agent-defaults'

/**
 * Builds the partition of a Workspace's own agent rows. Team partitions add `#team#`, so the two
 * never meet.
 *
 * @param directoryId - Workspace ID.
 * @returns Partition key value.
 */
function createWorkspaceAgentPartition(directoryId: string): string {
  return `${directoryId}${workspaceAgentPartitionSuffix}`
}

/** Suffix of the partition that holds a Workspace's own agent rows. */
const workspaceAgentPartitionSuffix = '#workspace'

/**
 * Tells whether a partition holds a Workspace's own agent rows, such as its agent defaults.
 *
 * @param partition - Partition key value.
 * @returns Whether it is a Workspace agent partition.
 */
export function isWorkspaceAgentPartition(partition: string): boolean {
  return partition.endsWith(workspaceAgentPartitionSuffix) &&
    partition.length > workspaceAgentPartitionSuffix.length &&
    !partition.includes('#team#')
}

/**
 * Builds the sort key of a Workspace defaults save receipt.
 *
 * @param mutationKey - Opaque key of the save.
 * @returns Sort key value.
 */
function workspaceDefaultsMutationRecordKey(mutationKey: string): string {
  return `agent-defaults-mutation#${mutationKey}`
}

/**
 * Reads stored Workspace defaults from the defaults row or a save receipt.
 *
 * @param item - Stored row.
 * @param directoryId - Expected Workspace ID.
 * @returns The defaults.
 */
function readStoredWorkspaceDefaults(item: Record<string, unknown>, directoryId: string): WorkspaceAgentDefaults {
  if (
    item.schemaVersion !== AGENT_SETTINGS_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    typeof item.allowTakeoverAfterLeaseExpiry !== 'boolean' ||
    typeof item.requireAcceptanceCriteria !== 'boolean' ||
    (item.brief !== undefined && (typeof item.brief !== 'string' || item.brief === ''))
  ) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  const leaseMinutes = storedInteger(item, 'leaseMinutes')
  if (revision < 1 || leaseMinutes < 1) throw createAgentRunIntegrityError()
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    revision,
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry: item.allowTakeoverAfterLeaseExpiry,
    requireAcceptanceCriteria: item.requireAcceptanceCriteria,
    ...(typeof item.brief === 'string' ? { brief: item.brief } : {}),
    updatedAt: storedTimestamp(item, 'updatedAt'),
    updatedBy: storedString(item, 'updatedBy'),
  }
}

/**
 * Tells whether a committed Workspace defaults save carried the same values as a retry.
 *
 * @param saved - Defaults the earlier save committed.
 * @param update - Retried update.
 * @returns Whether the retry replays that save.
 */
export function isSameWorkspaceDefaultsSave(
  saved: WorkspaceAgentDefaults,
  update: ValidatedWorkspaceAgentDefaultsUpdate,
): boolean {
  return saved.revision === update.expectedRevision + 1 &&
    saved.leaseMinutes === update.leaseMinutes &&
    saved.allowTakeoverAfterLeaseExpiry === update.allowTakeoverAfterLeaseExpiry &&
    saved.requireAcceptanceCriteria === update.requireAcceptanceCriteria &&
    saved.brief === update.brief
}

/**
 * Sort key prefix of the per-Project agent runtime policy rows of a Team (ADR 0137). The receipt
 * prefix separates the two with `-`, so a `begins_with` query on this prefix never reads a receipt.
 */
const projectAgentPolicyKeyPrefix = 'project-agent-policy#'

/**
 * Builds the sort key of one Project's agent runtime policy.
 *
 * @param projectId - Project ID.
 * @returns Sort key.
 */
export function projectAgentPolicyRecordKey(projectId: string): string {
  return `${projectAgentPolicyKeyPrefix}${projectId}`
}

/**
 * Builds the sort key of a Project agent policy save receipt.
 *
 * @param mutationKey - Opaque key of the save.
 * @returns Sort key.
 */
function projectAgentPolicyMutationRecordKey(mutationKey: string): string {
  return `project-agent-policy-mutation#${mutationKey}`
}

/**
 * Reads a stored Project agent policy from the policy row or a save receipt.
 *
 * @param item - Stored row.
 * @param directoryId - Expected Workspace ID.
 * @param teamId - Expected Team ID.
 * @param projectId - Expected Project ID, or undefined to read it from the row.
 * @returns The policy.
 */
function readStoredProjectAgentPolicy(
  item: Record<string, unknown>,
  directoryId: string,
  teamId: string,
  projectId?: string,
): ProjectAgentPolicy {
  if (
    item.schemaVersion !== PROJECT_AGENT_POLICY_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    item.teamId !== teamId ||
    !Array.isArray(item.allowedRuntimes)
  ) {
    throw createAgentRunIntegrityError()
  }
  const storedProjectId = storedString(item, 'projectId')
  if (projectId !== undefined && storedProjectId !== projectId) throw createAgentRunIntegrityError()
  // A policy row must sit under its own Project's key; a save receipt has its own key shape and is not checked.
  if (item.entityType === 'project-agent-policy' && item.recordKey !== projectAgentPolicyRecordKey(storedProjectId)) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  if (revision < 1) throw createAgentRunIntegrityError()
  const allowedRuntimes = item.allowedRuntimes
  if (
    allowedRuntimes.length > AGENT_RUN_RUNTIMES.length ||
    !allowedRuntimes.every(isAgentRunRuntime) ||
    new Set(allowedRuntimes).size !== allowedRuntimes.length
  ) {
    throw createAgentRunIntegrityError()
  }
  return {
    schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
    teamId,
    projectId: storedProjectId,
    revision,
    // A row saved in another order still reads in contract order, so responses stay comparable.
    allowedRuntimes: AGENT_RUN_RUNTIMES.filter((runtime) => allowedRuntimes.includes(runtime)),
    updatedAt: storedTimestamp(item, 'updatedAt'),
    updatedBy: storedString(item, 'updatedBy'),
  }
}

/**
 * Sort key prefix of the per-Work-Item AI cost limit rows of a Team (ADR 0149). The receipt prefix
 * separates the two with `-`, so a `begins_with` query on this prefix never reads a receipt.
 */
const workItemCostLimitKeyPrefix = 'work-item-cost-limit#'

/** Update parts that give a Work Item AI cost limit row its identity when the update creates it. */
type WorkItemCostLimitRowIdentity = {
  /** `SET` clauses that write each identity field only when it is absent. */
  set: string[]
  /** Attribute names the clauses use. */
  names: Record<string, string>
  /** Attribute values the clauses use. */
  values: Record<string, string | number>
}

/**
 * Builds the update parts that create a Work Item AI cost limit row with its identity, so either the
 * mark or a manager's save can create the row while each writes only its own fields.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The `SET` clauses with their names and values.
 */
function createWorkItemCostLimitRowIdentity(directoryId: string, teamId: string, workItemId: string): WorkItemCostLimitRowIdentity {
  return {
    set: [
      'SET #entityType = if_not_exists(#entityType, :entityType)',
      '#schemaVersion = if_not_exists(#schemaVersion, :schemaVersion)',
      '#workspaceId = if_not_exists(#workspaceId, :workspaceId)',
      '#teamId = if_not_exists(#teamId, :teamId)',
      '#workItemId = if_not_exists(#workItemId, :workItemId)',
    ],
    names: {
      '#entityType': 'entityType',
      '#schemaVersion': 'schemaVersion',
      '#workspaceId': 'workspaceId',
      '#teamId': 'teamId',
      '#workItemId': 'workItemId',
    },
    values: {
      ':entityType': 'work-item-cost-limit',
      ':schemaVersion': WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION,
      ':workspaceId': directoryId,
      ':teamId': teamId,
      ':workItemId': workItemId,
    },
  }
}

/**
 * Builds the sort key of a receipt of a manager's Work Item AI cost limit save.
 *
 * @param mutationKey - Opaque key of the save.
 * @returns Sort key.
 */
function workItemCostLimitMutationRecordKey(mutationKey: string): string {
  return `work-item-cost-limit-mutation#${mutationKey}`
}

/**
 * Reads a stored receipt of a manager's Work Item AI cost limit save and fails closed on any
 * unexpected shape.
 *
 * @param item - Stored receipt.
 * @param directoryId - Expected Workspace ID.
 * @param teamId - Expected Team ID.
 * @returns What the save committed.
 */
function readStoredWorkItemCostLimitReceipt(
  item: Record<string, unknown>,
  directoryId: string,
  teamId: string,
): WorkItemAgentCostLimitSave {
  const limit = item.limitMicroUsd
  if (
    item.entityType !== 'work-item-cost-limit-mutation' ||
    item.schemaVersion !== WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    item.teamId !== teamId ||
    (limit !== undefined && !isWorkItemCostLimitMicroUsd(limit))
  ) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  if (revision < 1) throw createAgentRunIntegrityError()
  return {
    workItemId: storedString(item, 'workItemId'),
    workItemGeneration: storedWorkItemGeneration(item),
    revision,
    ...(isWorkItemCostLimitMicroUsd(limit) ? { limitMicroUsd: limit } : {}),
  }
}

/**
 * Builds the sort key of one Work Item's AI cost limit row.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function workItemCostLimitRecordKey(workItemId: string): string {
  return `${workItemCostLimitKeyPrefix}${workItemId}`
}

/**
 * Reads a stored Work Item AI cost limit row and fails closed on any unexpected shape.
 *
 * @param item - Stored row.
 * @param directoryId - Expected Workspace ID.
 * @param teamId - Expected Team ID.
 * @param workItemId - Expected Work Item ID, or undefined to read it from the row.
 * @returns The row.
 */
function readStoredWorkItemCostLimit(
  item: Record<string, unknown>,
  directoryId: string,
  teamId: string,
  workItemId?: string,
): WorkItemAgentCostLimit {
  if (
    item.entityType !== 'work-item-cost-limit' ||
    item.schemaVersion !== WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    item.teamId !== teamId
  ) {
    throw createAgentRunIntegrityError()
  }
  const storedWorkItemId = storedString(item, 'workItemId')
  if (item.recordKey !== workItemCostLimitRecordKey(storedWorkItemId) || (workItemId !== undefined && storedWorkItemId !== workItemId)) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  const limit = item.limitMicroUsd
  const reached = item.reachedLimitMicroUsd
  const projectId = item.projectId
  const announcementPending = item.announcementPending
  if (
    (limit !== undefined && !isWorkItemCostLimitMicroUsd(limit)) ||
    (reached !== undefined && !isWorkItemCostLimitMicroUsd(reached)) ||
    // Only a mark can owe an announcement, and the flag is stored only while it owes one, so `false` is
    // never written (ADR 0149).
    (announcementPending !== undefined && (announcementPending !== true || reached === undefined)) ||
    (reached === undefined) !== (item.reachedAt === undefined) ||
    // A mark names the Work Item generation it was placed on, and only a mark does. Only a mark of a
    // Work Item created before keys existed names a generation without a key.
    (reached === undefined) !== (item.workItemCreatedAt === undefined) ||
    (reached === undefined && item.workItemKey !== undefined) ||
    // Only a mark records the Project.
    (projectId !== undefined && (typeof projectId !== 'string' || projectId === '' || reached === undefined)) ||
    // A manager's save raises the revision and names the manager; a row that was only marked has neither.
    (revision === 0) !== (item.updatedAt === undefined) ||
    (item.updatedAt === undefined) !== (item.updatedBy === undefined) ||
    (revision === 0 && limit !== undefined)
  ) {
    throw createAgentRunIntegrityError()
  }
  return {
    teamId,
    workItemId: storedWorkItemId,
    revision,
    ...(isWorkItemCostLimitMicroUsd(limit) ? { limitMicroUsd: limit } : {}),
    ...(isWorkItemCostLimitMicroUsd(reached)
      ? {
        reachedLimitMicroUsd: reached,
        reachedAt: storedTimestamp(item, 'reachedAt'),
        workItemGeneration: storedWorkItemGeneration(item),
      }
      : {}),
    ...(typeof projectId === 'string' ? { projectId } : {}),
    ...(announcementPending === true ? { announcementPending } : {}),
    ...(revision === 0 ? {} : { updatedAt: storedTimestamp(item, 'updatedAt'), updatedBy: storedString(item, 'updatedBy') }),
  }
}

/**
 * Builds the sort key of the row that saves how far one Work Item's AI cost reads got (ADR 0149). Its
 * prefix differs from {@link workItemCostLimitRecordKey}'s, so the Team's limit rows are listed without it.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function workItemCostReadRecordKey(workItemId: string): string {
  return `work-item-cost-read#${workItemId}`
}

/**
 * Reads a stored AI cost read progress row and fails closed on any unexpected shape. A checkpoint
 * without a late usage sequence that is a non-negative integer is left out, so its run is read from
 * its start, as after a late write. The Work Item generation the row was saved for is returned as it
 * stands; the check compares it with the Work Item as it is now and reads the checkpoints only when
 * they match (ADR 0149).
 *
 * @param item - Stored row.
 * @param directoryId - Expected Workspace ID.
 * @param teamId - Expected Team ID.
 * @param workItemId - Expected Work Item ID.
 * @returns The progress.
 */
function readStoredWorkItemCostReadProgress(
  item: Record<string, unknown>,
  directoryId: string,
  teamId: string,
  workItemId: string,
): WorkItemAgentCostReadProgress {
  if (
    item.entityType !== 'work-item-cost-read' ||
    item.schemaVersion !== WORK_ITEM_AGENT_COST_READ_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    item.teamId !== teamId ||
    item.workItemId !== workItemId ||
    item.recordKey !== workItemCostReadRecordKey(workItemId) ||
    !Array.isArray(item.runs)
  ) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  storedTimestamp(item, 'updatedAt')
  const entries = item.runs.map((entry: unknown): { runId: string; checkpoint?: WorkItemAgentCostRunCheckpoint } => {
    if (!isRecord(entry) || typeof entry.runId !== 'string' || !isAgentRunId(entry.runId)) throw createAgentRunIntegrityError()
    const { runId, bucketStart, recordKey, lateUsageSequence } = entry
    if (!isUsageBucketStart(bucketStart)) throw createAgentRunIntegrityError()
    if (recordKey !== undefined && !isCheckpointRecordKey(recordKey, bucketStart)) throw createAgentRunIntegrityError()
    const costMicroUsd = storedInteger(entry, 'costMicroUsd')
    if (typeof lateUsageSequence !== 'number' || !Number.isSafeInteger(lateUsageSequence) || lateUsageSequence < 0) return { runId }
    return {
      runId,
      checkpoint: {
        runId, bucketStart, ...(typeof recordKey === 'string' ? { recordKey } : {}), costMicroUsd, lateUsageSequence,
      },
    }
  })
  if (revision < 1 || new Set(entries.map((entry) => entry.runId)).size !== entries.length) throw createAgentRunIntegrityError()
  return {
    revision,
    workItemGeneration: storedWorkItemGeneration(item),
    runs: entries.flatMap((entry) => entry.checkpoint ?? []),
  }
}

/**
 * Checks that a stored value is the usage sort key a checkpoint resumes its bucket after: a key of
 * that bucket, within the length the progress row keeps (ADR 0149).
 *
 * @param value - Untrusted value.
 * @param bucketStart - Bucket start of the checkpoint.
 * @returns True for a sort key of the bucket within the bound.
 */
function isCheckpointRecordKey(value: unknown, bucketStart: string): value is string {
  return typeof value === 'string' && value.startsWith(`${bucketStart}#`) && fitsWorkItemAgentCostCheckpointRecordKey(value)
}

/**
 * Checks that a value is a record.
 *
 * @param value - Untrusted value.
 * @returns True for a plain object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads a required non-empty string from a stored row.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The value.
 */
function storedString(item: Record<string, unknown>, name: string): string {
  const value = item[name]
  if (typeof value !== 'string' || value.length === 0) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads an optional string from a stored row.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The value or undefined.
 */
function optionalStoredString(item: Record<string, unknown>, name: string): string | undefined {
  const value = item[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads a required non-negative integer from a stored row.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The value.
 */
function storedInteger(item: Record<string, unknown>, name: string): number {
  const value = item[name]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads a required UTC timestamp from a stored row.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The timestamp.
 */
function storedTimestamp(item: Record<string, unknown>, name: string): string {
  const value = storedString(item, name)
  if (!Number.isFinite(Date.parse(value))) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads a required UTC timestamp that is compared as text, so it must be stored exactly as the canonical
 * reader writes it: a millisecond-precision UTC ISO 8601 string that serializes back to itself.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The timestamp.
 */
function storedCanonicalTimestamp(item: Record<string, unknown>, name: string): string {
  const value = storedString(item, name)
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads the Work Item generation of a stored AI cost row: a run, a mark, or saved reading progress
 * (ADR 0149). A key is kept only when it is a canonical Work Item key, so a malformed one fails the row
 * closed instead of being read as a generation of its own; only a row of a Work Item created before keys
 * existed has none.
 *
 * The creation time is compared with the canonical Work Item's as text, so a value that parses but is
 * not the canonical form, such as one without milliseconds, could never match the generation it was
 * meant to name and would read as a deleted Work Item. Such a row is malformed rather than normalized
 * here, which would hide the row that wrote it.
 *
 * @param item - Stored row.
 * @returns The generation the row names.
 */
function storedWorkItemGeneration(item: Record<string, unknown>): WorkItemGeneration {
  const key = item.workItemKey
  if (key !== undefined && !isCanonicalWorkItemKey(key)) throw createAgentRunIntegrityError()
  return {
    createdAt: storedCanonicalTimestamp(item, 'workItemCreatedAt'),
    ...(typeof key === 'string' ? { key } : {}),
  }
}

/**
 * Parses a stored run row and fails closed on any unexpected shape.
 *
 * @param item - Stored row.
 * @param expected - Partition and Team the row must belong to.
 * @returns The run.
 */
export function parseRun(
  item: Record<string, unknown>,
  expected: {
    /** Expected Workspace ID. */
    directoryId: string
    /** Expected Team ID. */
    teamId: string
  },
): StoredAgentRun {
  if (item.schemaVersion !== AGENT_RUN_SCHEMA_VERSION || item.entityType !== 'agent-run') {
    throw createAgentRunIntegrityError()
  }
  const runId = storedString(item, 'runId')
  if (
    item.directoryTeamId !== createAgentRunPartition(expected.directoryId, expected.teamId) ||
    item.recordKey !== runRecordKey(runId) ||
    item.workspaceId !== expected.directoryId ||
    item.teamId !== expected.teamId
  ) {
    throw createAgentRunIntegrityError()
  }
  const runtime = AGENT_RUN_RUNTIMES.find((candidate) => candidate === item.runtime)
  const state = item.state === 'active' || item.state === 'finished' ? item.state : undefined
  const outcome = item.outcome === undefined ? undefined : storedOutcomes.find((candidate) => candidate === item.outcome)
  if (!runtime || !state || (item.outcome !== undefined && !outcome) || (state === 'finished') !== (outcome !== undefined)) {
    throw createAgentRunIntegrityError()
  }
  const startRevision = storedInteger(item, 'startRevision')
  const leaseMinutes = storedInteger(item, 'leaseMinutes')
  if (startRevision < 1 || leaseMinutes < 1) throw createAgentRunIntegrityError()
  const finishedAt = item.finishedAt === undefined ? undefined : storedTimestamp(item, 'finishedAt')
  const lastHeartbeatRequestAt = item.lastHeartbeatRequestAt === undefined
    ? undefined
    : storedTimestamp(item, 'lastHeartbeatRequestAt')
  if ((state === 'finished') !== (finishedAt !== undefined)) throw createAgentRunIntegrityError()
  return {
    schemaVersion: AGENT_RUN_SCHEMA_VERSION,
    runId,
    directoryId: expected.directoryId,
    teamId: expected.teamId,
    workItemId: storedString(item, 'workItemId'),
    // The generation decides which Work Item under a reusable ID the run's cost belongs to (ADR 0149),
    // so a row without it is malformed rather than read as belonging to every generation.
    workItemGeneration: storedWorkItemGeneration(item),
    assigneeUserId: storedString(item, 'assigneeUserId'),
    runtime,
    agentName: storedString(item, 'agentName'),
    instanceIdHash: storedString(item, 'instanceIdHash'),
    credentialId: storedString(item, 'credentialId'),
    state,
    ...(outcome === undefined ? {} : { outcome }),
    startRevision,
    leaseMinutes,
    startedAt: storedTimestamp(item, 'startedAt'),
    lastHeartbeatAt: storedTimestamp(item, 'lastHeartbeatAt'),
    leaseExpiresAt: storedTimestamp(item, 'leaseExpiresAt'),
    ...(lastHeartbeatRequestAt === undefined ? {} : { lastHeartbeatRequestAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(optionalStoredString(item, 'finishedBy') === undefined ? {} : { finishedBy: storedString(item, 'finishedBy') }),
    reportCount: storedInteger(item, 'reportCount'),
    ...readLastReport(item),
    ...(item.stallTriagedAt === undefined ? {} : { stallTriagedAt: storedTimestamp(item, 'stallTriagedAt') }),
    ...readResumedFromRunId(item, runId),
    ...(item.startWorkflowStatusId === undefined ? {} : { startWorkflowStatusId: storedString(item, 'startWorkflowStatusId') }),
  }
}

/**
 * Reads the earlier run a resumed run links to.
 *
 * @param item - Stored run row.
 * @param runId - ID of the run the row stores.
 * @returns The linked run ID, or nothing when the run was not started by a resume.
 */
function readResumedFromRunId(item: Record<string, unknown>, runId: string): Pick<StoredAgentRun, 'resumedFromRunId'> {
  if (item.resumedFromRunId === undefined) return {}
  const resumedFromRunId = storedString(item, 'resumedFromRunId')
  // A run resumes an earlier run of the same Work Item, never itself.
  if (!isAgentRunId(resumedFromRunId) || resumedFromRunId === runId) throw createAgentRunIntegrityError()
  return { resumedFromRunId }
}

/**
 * Reads the latest report summary a run row carries.
 *
 * @param item - Stored run row.
 * @returns Kind and time of the latest report, or nothing before the first report.
 */
function readLastReport(item: Record<string, unknown>): Pick<StoredAgentRun, 'lastReportKind' | 'lastReportAt'> {
  if (item.lastReportKind === undefined && item.lastReportAt === undefined) return {}
  const lastReportKind = AGENT_RUN_REPORT_KINDS.find((candidate) => candidate === item.lastReportKind)
  if (!lastReportKind) throw createAgentRunIntegrityError()
  return { lastReportKind, lastReportAt: storedTimestamp(item, 'lastReportAt') }
}

/**
 * Builds the sort-key prefix shared by one Work Item's reports from a digest of the Work Item ID.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort-key prefix ending with the separator.
 */
function reportRecordKeyPrefix(workItemId: string): string {
  // A Work Item ID can hold many multi-byte letters; a fixed-length digest keeps the key far below
  // DynamoDB's 1,024-byte sort key limit and free of the separator. Rows also store the ID itself.
  return `agent-run-report#${createHash('sha256').update(workItemId).digest('base64url')}#`
}

/**
 * Builds a report row key that sorts a Work Item's reports by creation time.
 *
 * @param report - Report.
 * @returns Sort key.
 */
function reportRecordKey(report: Pick<StoredAgentRunReport, 'workItemId' | 'createdAt' | 'runId' | 'sequence'>): string {
  return `${reportRecordKeyPrefix(report.workItemId)}${report.createdAt}#${report.runId}#${String(report.sequence).padStart(6, '0')}`
}

/**
 * Serializes a report row.
 *
 * @param report - Report.
 * @returns Stored item.
 */
function serializeReport(report: StoredAgentRunReport): Record<string, unknown> {
  const { directoryId, ...fields } = report
  return {
    directoryTeamId: createAgentRunPartition(directoryId, report.teamId),
    recordKey: reportRecordKey(report),
    entityType: 'agent-run-report',
    workspaceId: directoryId,
    ...fields,
  }
}

/**
 * Re-applies the request rules to a stored row's structured fields, so a row written outside the
 * validator never reaches viewers.
 *
 * @param item - Stored row.
 * @returns The validated fields.
 */
function parseReportDetails(item: Record<string, unknown>): AgentRunReportDetails {
  // A list is optional in a request but always written on a row.
  if (!Array.isArray(item.verifications) || !Array.isArray(item.artifacts)) throw createAgentRunIntegrityError()
  try {
    return readAgentRunReportDetails(item)
  } catch {
    throw createAgentRunIntegrityError()
  }
}

/**
 * Parses the answer stored on a report row and fails closed on any unexpected shape.
 *
 * @param value - Stored answer.
 * @returns The answer.
 */
function parseReportAnswer(value: unknown): AgentRunReportAnswer {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw createAgentRunIntegrityError()
  const record: Record<string, unknown> = { ...value }
  const answer = {
    body: storedString(record, 'body'),
    answeredBy: storedString(record, 'answeredBy'),
    answeredAt: storedTimestamp(record, 'answeredAt'),
    commentId: storedString(record, 'commentId'),
  }
  if (Object.keys(record).length !== 4) throw createAgentRunIntegrityError()
  return answer
}

/**
 * Parses a stored report row and fails closed on any unexpected shape.
 *
 * @param item - Stored row.
 * @param expected - Workspace, Team, and Work Item the row must belong to.
 * @returns The report.
 */
function parseReport(
  item: Record<string, unknown>,
  expected: {
    /** Expected Workspace ID. */
    directoryId: string
    /** Expected Team ID. */
    teamId: string
    /** Expected Work Item ID. */
    workItemId: string
  },
): StoredAgentRunReport {
  if (item.schemaVersion !== AGENT_RUN_SCHEMA_VERSION || item.entityType !== 'agent-run-report') throw createAgentRunIntegrityError()
  const kind = AGENT_RUN_REPORT_KINDS.find((candidate) => candidate === item.kind)
  const sequence = storedInteger(item, 'sequence')
  const report: StoredAgentRunReport = {
    schemaVersion: AGENT_RUN_SCHEMA_VERSION,
    runId: storedString(item, 'runId'),
    directoryId: expected.directoryId,
    teamId: expected.teamId,
    workItemId: storedString(item, 'workItemId'),
    sequence,
    kind: kind ?? 'progress',
    commentId: storedString(item, 'commentId'),
    ...parseReportDetails(item),
    createdAt: storedTimestamp(item, 'createdAt'),
    createdBy: storedString(item, 'createdBy'),
    ...(item.answer === undefined ? {} : { answer: parseReportAnswer(item.answer) }),
  }
  if (
    !kind ||
    (report.answer !== undefined && !isAgentRunQuestionReport(report)) ||
    sequence < 1 ||
    item.directoryTeamId !== createAgentRunPartition(expected.directoryId, expected.teamId) ||
    item.workspaceId !== expected.directoryId ||
    item.teamId !== expected.teamId ||
    report.workItemId !== expected.workItemId ||
    item.recordKey !== reportRecordKey(report)
  ) {
    throw createAgentRunIntegrityError()
  }
  return report
}

/** Every outcome a stored run can carry. */
const storedOutcomes: readonly AgentRunOutcome[] = ['completed', 'paused', 'failed', 'released', 'superseded']

/**
 * Builds the finished-run index partition of a Team's runs in one group.
 *
 * @param partition - Team partition of the run table.
 * @param group - Failed runs or the other finished runs.
 * @returns Index partition.
 */
function finishedRunPartition(partition: string, group: AgentRunFinishedGroup): string {
  return `${partition}#${group === 'failed' ? 'failed-run' : 'finished-run'}`
}

/**
 * Builds the finished-run index keys of a finished run.
 *
 * @param run - Finished run with its outcome and finish time.
 * @param run.directoryId - Workspace ID.
 * @param run.teamId - Team ID.
 * @param run.runId - Run ID.
 * @param run.outcome - How the run finished.
 * @param run.finishedAt - Finish time.
 * @returns Index partition and sort key.
 */
export function finishedRunIndexKeys(run: {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Run ID. */
  runId: string
  /** How the run finished. */
  outcome: AgentRunOutcome
  /** Finish time. */
  finishedAt: string
}): { finishedRunPartition: string; finishedRunSortKey: string } {
  const partition = createAgentRunPartition(run.directoryId, run.teamId)
  return {
    finishedRunPartition: finishedRunPartition(partition, run.outcome === 'failed' ? 'failed' : 'other'),
    finishedRunSortKey: `${run.finishedAt}#${run.runId}`,
  }
}

/**
 * Parses one finished-run index item and fails closed on any unexpected shape.
 *
 * @param item - Projected index item.
 * @param partition - Index partition the query read.
 * @param group - Group the partition holds.
 * @returns Finished-run entry.
 */
function parseFinishedEntry(item: Record<string, unknown>, partition: string, group: AgentRunFinishedGroup): AgentRunFinishedEntry {
  const runId = storedString(item, 'runId')
  const finishedAt = storedTimestamp(item, 'finishedAt')
  const outcome = storedOutcomes.find((candidate) => candidate === item.outcome)
  if (
    item.finishedRunPartition !== partition ||
    item.finishedRunSortKey !== `${finishedAt}#${runId}` ||
    item.recordKey !== runRecordKey(runId) ||
    !outcome ||
    (outcome === 'failed') !== (group === 'failed')
  ) {
    throw createAgentRunIntegrityError()
  }
  return { runId, workItemId: storedString(item, 'workItemId'), outcome, finishedAt }
}

/**
 * Serializes a run row with its index keys.
 *
 * @param run - Run to store.
 * @returns DynamoDB item.
 */
export function serializeRun(run: StoredAgentRun): Record<string, unknown> {
  const partition = createAgentRunPartition(run.directoryId, run.teamId)
  const { directoryId, workItemGeneration, ...fields } = run
  return {
    directoryTeamId: partition,
    recordKey: runRecordKey(run.runId),
    entityType: 'agent-run',
    workspaceId: directoryId,
    ...fields,
    // The generation is stored as the attributes the cost rows use, so every row of ADR 0149 names it
    // the same way; a run of a Work Item created before keys existed stores no key.
    workItemCreatedAt: workItemGeneration.createdAt,
    ...(workItemGeneration.key === undefined ? {} : { workItemKey: workItemGeneration.key }),
    workItemRunKey: `${partition}#${run.workItemId}`,
    workItemRunSortKey: workItemRunSortKey(run),
    ...(run.state === 'active'
      ? { activeRunPartition: partition, activeRunSortKey: `${run.leaseExpiresAt}#${run.runId}` }
      : {}),
    ...(run.state === 'finished' && run.outcome !== undefined && run.finishedAt !== undefined
      ? finishedRunIndexKeys({ ...run, outcome: run.outcome, finishedAt: run.finishedAt })
      : {}),
  }
}

/**
 * Encodes a DynamoDB continuation key as an opaque cursor.
 *
 * @param key - LastEvaluatedKey.
 * @returns Base64url cursor or undefined.
 */
function encodeCursor(key: Record<string, unknown> | undefined): string | undefined {
  return key === undefined ? undefined : Buffer.from(JSON.stringify(key), 'utf8').toString('base64url')
}

/**
 * Decodes a cursor and checks that it continues the same partition.
 *
 * @param cursor - Opaque cursor from a previous page.
 * @param partitionAttribute - Index partition attribute name.
 * @param partition - Expected partition value.
 * @returns ExclusiveStartKey, or undefined for the first page.
 */
function decodeCursor(cursor: string | undefined, partitionAttribute: string, partition: string): Record<string, unknown> | undefined {
  if (cursor === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
  }
  if (
    !isRecord(parsed) ||
    parsed[partitionAttribute] !== partition ||
    !Object.values(parsed).every((value) => typeof value === 'string')
  ) {
    throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
  }
  return parsed
}

/** Receipt of a committed settings save: what it saved and which values it kept rather than sent. */
export type AgentSettingsReceipt = {
  /** Settings the save committed. */
  settings: AgentSettings
  /** Whether the save omitted the AI cost limit, so the limit was kept from the saved settings. */
  workItemCostLimitKept: boolean
}

/**
 * Checks whether a receipt is exactly what a save with these values committed.
 * @param receipt - Receipt of the save that used the key.
 * @param update - Values of the save.
 * @returns True when the save produced the receipt's revision and values.
 */
export function isSameSettingsSave(receipt: AgentSettingsReceipt, update: ValidatedAgentSettingsUpdate): boolean {
  const saved = receipt.settings
  // Briefs the editor could not see were copied from the settings, not sent, so a retry is matched
  // on what the editor sent even if another save changed those briefs since. An omitted cost limit
  // was copied the same way, so only whether the save omitted it is compared.
  const limitKept = update.keptWorkItemCostLimit === true
  const kept = new Set(update.keptProjectIds ?? [])
  const savedProjects = Object.keys(saved.projectBriefs).filter((projectId) => !kept.has(projectId))
  const updateProjects = Object.keys(update.projectBriefs).filter((projectId) => !kept.has(projectId))
  return saved.revision === update.expectedRevision + 1 &&
    saved.leaseMinutes === update.leaseMinutes &&
    saved.allowTakeoverAfterLeaseExpiry === update.allowTakeoverAfterLeaseExpiry &&
    saved.readyStatusIds.length === update.readyStatusIds.length &&
    saved.readyStatusIds.every((id, index) => id === update.readyStatusIds[index]) &&
    saved.resumableStatusIds.length === update.resumableStatusIds.length &&
    saved.resumableStatusIds.every((id, index) => id === update.resumableStatusIds[index]) &&
    saved.requireAcceptanceCriteria === update.requireAcceptanceCriteria &&
    saved.requireOriginReview === update.requireOriginReview &&
    saved.fileFailedRunsToTriage === update.fileFailedRunsToTriage &&
    saved.fileStalledRunsToTriage === update.fileStalledRunsToTriage &&
    saved.notifyAssigneeOfRunEvents === update.notifyAssigneeOfRunEvents &&
    saved.acceptNewRuns === update.acceptNewRuns &&
    saved.artifactRepositories.length === update.artifactRepositories.length &&
    saved.artifactRepositories.every((repository, index) => repository === update.artifactRepositories[index]) &&
    receipt.workItemCostLimitKept === limitKept &&
    (limitKept || saved.workItemCostLimitMicroUsd === update.workItemCostLimitMicroUsd) &&
    saved.acceptanceCriteriaFieldId === update.acceptanceCriteriaFieldId &&
    saved.brief === update.brief &&
    savedProjects.length === updateProjects.length &&
    savedProjects.every((projectId) =>
      Object.hasOwn(update.projectBriefs, projectId) && saved.projectBriefs[projectId] === update.projectBriefs[projectId])
}

/**
 * Validates a page size.
 *
 * @param limit - Requested size.
 * @returns The size.
 */
function readLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumPageSize) {
    throw new AgentRunError('validation_failed', `limit must be an integer from 1 to ${maximumPageSize}.`, { pointer: '/limit' })
  }
  return limit
}

/**
 * Checks whether a DynamoDB error has a given name.
 *
 * @param error - Thrown value.
 * @param name - Exception name.
 * @returns True when the names match.
 */
function isAwsNamedError(error: unknown, name: string): boolean {
  return isRecord(error) && error.name === name
}

/**
 * Checks whether a transaction was cancelled by a conditional failure within the leading items.
 *
 * @param error - Thrown value.
 * @param count - Number of leading items to inspect.
 * @returns True when one of them failed its condition.
 */
function isLeadingConditionalFailure(error: unknown, count: number): boolean {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) return false
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  return reasons.slice(0, count).some((reason) => isRecord(reason) && reason.Code === 'ConditionalCheckFailed')
}

/**
 * Checks whether a competing transaction held one of the first items of a cancelled transaction, so what
 * that transaction leaves in those items is not known yet.
 *
 * @param error - Thrown value.
 * @param count - Number of leading items to look at.
 * @returns True when a competing transaction held one of them.
 */
function isLeadingTransactionConflict(error: unknown, count: number): boolean {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) return false
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  return reasons.slice(0, count).some((reason) => isRecord(reason) && reason.Code === 'TransactionConflict')
}

/**
 * Builds the condition fragment that holds while an AI cost row names one Work Item generation
 * (ADR 0149). Both halves of the generation are compared, and a generation without a key, which only a
 * Work Item created before keys existed has, requires the row to carry none either, so the fragment
 * never matches a keyed generation of the same creation time.
 *
 * @param generation - Generation the row must name.
 * @param role - Placeholder prefix: the generation the write records, or the one the caller read.
 * @returns The condition fragment, over `#workItemCreatedAt` and `#workItemKey`.
 */
function storedWorkItemGenerationCondition(generation: WorkItemGeneration, role: 'own' | 'expected'): string {
  const createdAt = `#workItemCreatedAt = :${role}CreatedAt`
  return generation.key === undefined
    ? `${createdAt} AND attribute_not_exists(#workItemKey)`
    : `${createdAt} AND #workItemKey = :${role}Key`
}

/**
 * Builds the expression values {@link storedWorkItemGenerationCondition} reads, leaving out the key of a
 * Work Item that has none, since DynamoDB rejects a value no expression uses.
 *
 * @param generation - Generation the condition names.
 * @param role - Placeholder prefix used by the same fragment.
 * @returns The values by placeholder.
 */
function workItemGenerationValues(generation: WorkItemGeneration, role: 'own' | 'expected'): Record<string, string> {
  return {
    [`:${role}CreatedAt`]: generation.createdAt,
    ...(generation.key === undefined ? {} : { [`:${role}Key`]: generation.key }),
  }
}

/**
 * Builds the `REMOVE` clause of an update expression, which DynamoDB rejects when it is empty.
 *
 * @param names - Attribute name placeholders to remove; none leaves the clause out.
 * @returns The clause with its leading space, or an empty string.
 */
function removeClause(names: readonly string[]): string {
  return names.length === 0 ? '' : ` REMOVE ${names.join(', ')}`
}

/**
 * Classifies the cancellation of a transaction that writes an AI cost row behind the condition check on
 * the canonical Work Item row (ADR 0149): the row's own conditional update first, then that check, then
 * whatever else commits with it. A reading position saved over the row of another Work Item generation
 * carries nothing further; the announcement a mark owed carries its event. A cancellation the Work Item's
 * check caused means the Work Item no longer carries the generation the cost check counted for, so the
 * write was left out rather than refused; the caller treats it as a write it skipped, and the next check
 * writes the row instead. A cancellation an item past the check caused is raised, as it is for a mark.
 * Marks are classified by `classifyWorkItemCostMarkFailure`, which also knows the items a mark carries.
 *
 * @param error - Value the command threw.
 * @param workItemGenerationCheck - The check sent with the write, if any, which is always its item at
 * index 1.
 * @returns How the write ended.
 * @throws The error unchanged when it was not one of these cancellations.
 */
function classifyWorkItemCostTransactionFailure(
  error: unknown,
  workItemGenerationCheck: AgentRunTransactItem | undefined,
): WorkItemAgentCostWriteResult {
  if (workItemGenerationCheck !== undefined && isConditionCheckFailure(error, 1, [workItemGenerationCheck])) {
    return 'generation-not-confirmed'
  }
  if (isLeadingConditionalFailure(error, 1)) return 'rejected'
  throw error
}

/**
 * Classifies the cancellation of the transaction that writes a Work Item's AI cost mark (ADR 0149). The
 * items are the row's own conditional update, then the condition check on the canonical Work Item row
 * when the mark announces or replaces another generation's, then whatever the caller commits with a new
 * mark, such as the event that announces it, then one check per run the cost was added up for while it
 * had not finished. Each group is told apart by its own index, counted from the groups before it, so an
 * item added between them keeps the classification right. A cancellation one of `extraItems` caused is
 * raised, since nothing was written and the caller decides what an announcement that failed means.
 *
 * @param error - Value the command threw.
 * @param workItemGenerationCheck - The Work Item check sent with the mark, if any.
 * @param extraItems - The writes sent with the mark, in transaction order.
 * @param activeRunChecks - The run checks sent with the mark, in transaction order.
 * @returns How the write ended.
 * @throws The error unchanged when it was not one of these cancellations.
 */
function classifyWorkItemCostMarkFailure(
  error: unknown,
  workItemGenerationCheck: AgentRunTransactItem | undefined,
  extraItems: readonly AgentRunTransactItem[],
  activeRunChecks: readonly AgentRunTransactItem[],
): WorkItemAgentCostMarkResult {
  const generationItems = workItemGenerationCheck === undefined ? [] : [workItemGenerationCheck]
  if (isConditionCheckFailure(error, 1, generationItems)) return 'generation-not-confirmed'
  const activeRunOffset = 1 + generationItems.length + extraItems.length
  if (isConditionCheckFailure(error, activeRunOffset, activeRunChecks)) return 'active-run-not-confirmed'
  if (activeRunOffset + activeRunChecks.length > 1 && isLeadingConditionalFailure(error, 1)) return 'rejected'
  throw error
}

/**
 * Checks whether a transaction was cancelled by one of the caller-supplied condition checks.
 *
 * @param error - Thrown value.
 * @param offset - Index of the first caller-supplied item in the transaction.
 * @param items - Caller-supplied items, in transaction order.
 * @returns True when a ConditionCheck item among them failed its condition.
 */
function isConditionCheckFailure(error: unknown, offset: number, items: readonly AgentRunTransactItem[]): boolean {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) return false
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  return items.some((item, index) => {
    const reason: unknown = reasons[offset + index]
    return item.ConditionCheck !== undefined && isRecord(reason) && reason.Code === 'ConditionalCheckFailed'
  })
}

/**
 * Reads stored settings values from a settings row or a save receipt.
 *
 * @param item - Stored row.
 * @param directoryId - Expected Workspace ID.
 * @param teamId - Expected Team ID.
 * @returns The settings.
 */
function readStoredSettings(item: Record<string, unknown>, directoryId: string, teamId: string): AgentSettings {
  if (
    item.schemaVersion !== AGENT_SETTINGS_SCHEMA_VERSION ||
    item.workspaceId !== directoryId ||
    item.teamId !== teamId ||
    typeof item.allowTakeoverAfterLeaseExpiry !== 'boolean'
  ) {
    throw createAgentRunIntegrityError()
  }
  const revision = storedInteger(item, 'revision')
  const leaseMinutes = storedInteger(item, 'leaseMinutes')
  if (revision < 1 || leaseMinutes < 1) throw createAgentRunIntegrityError()
  // Rows saved before Ready statuses and briefs existed lack them; any other value, null included, is corrupt.
  const readyStatusIds = item.readyStatusIds === undefined ? [] : item.readyStatusIds
  const resumableStatusIds = item.resumableStatusIds === undefined ? [] : item.resumableStatusIds
  const projectBriefs = item.projectBriefs === undefined ? {} : item.projectBriefs
  // Rows saved before the allowlist existed list no repository.
  const artifactRepositories = item.artifactRepositories === undefined ? [] : item.artifactRepositories
  if (
    !Array.isArray(artifactRepositories) ||
    artifactRepositories.length > AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX ||
    !artifactRepositories.every(isArtifactRepositoryPath) ||
    new Set(artifactRepositories).size !== artifactRepositories.length ||
    !Array.isArray(readyStatusIds) ||
    !readyStatusIds.every((id): id is string => typeof id === 'string' && id !== '') ||
    !Array.isArray(resumableStatusIds) ||
    !resumableStatusIds.every((id): id is string => typeof id === 'string' && id !== '') ||
    (item.brief !== undefined && (typeof item.brief !== 'string' || item.brief === '')) ||
    (item.requireAcceptanceCriteria !== undefined && typeof item.requireAcceptanceCriteria !== 'boolean') ||
    (item.requireOriginReview !== undefined && typeof item.requireOriginReview !== 'boolean') ||
    (item.fileFailedRunsToTriage !== undefined && typeof item.fileFailedRunsToTriage !== 'boolean') ||
    (item.fileStalledRunsToTriage !== undefined && typeof item.fileStalledRunsToTriage !== 'boolean') ||
    (item.notifyAssigneeOfRunEvents !== undefined && typeof item.notifyAssigneeOfRunEvents !== 'boolean') ||
    (item.acceptNewRuns !== undefined && typeof item.acceptNewRuns !== 'boolean') ||
    (item.workItemCostLimitMicroUsd !== undefined && !isWorkItemCostLimitMicroUsd(item.workItemCostLimitMicroUsd)) ||
    (item.acceptanceCriteriaFieldId !== undefined &&
      (typeof item.acceptanceCriteriaFieldId !== 'string' || item.acceptanceCriteriaFieldId === '')) ||
    !isRecord(projectBriefs)
  ) {
    throw createAgentRunIntegrityError()
  }
  const briefEntries = Object.entries(projectBriefs)
  if (!briefEntries.every(([, brief]) => typeof brief === 'string' && brief !== '')) throw createAgentRunIntegrityError()
  const briefs: Record<string, string> = Object.fromEntries(
    briefEntries.flatMap(([projectId, brief]) => typeof brief === 'string' ? [[projectId, brief]] : []),
  )
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    teamId,
    revision,
    leaseMinutes,
    // Rows saved before the switch existed accept new runs.
    acceptNewRuns: item.acceptNewRuns !== false,
    artifactRepositories,
    // Rows saved before the limit existed, or without one, limit nothing.
    ...(typeof item.workItemCostLimitMicroUsd === 'number' ? { workItemCostLimitMicroUsd: item.workItemCostLimitMicroUsd } : {}),
    allowTakeoverAfterLeaseExpiry: item.allowTakeoverAfterLeaseExpiry,
    readyStatusIds,
    resumableStatusIds,
    requireAcceptanceCriteria: item.requireAcceptanceCriteria === true,
    ...(typeof item.acceptanceCriteriaFieldId === 'string' ? { acceptanceCriteriaFieldId: item.acceptanceCriteriaFieldId } : {}),
    requireOriginReview: item.requireOriginReview === true,
    ...(typeof item.brief === 'string' ? { brief: item.brief } : {}),
    projectBriefs: briefs,
    fileFailedRunsToTriage: item.fileFailedRunsToTriage === true,
    fileStalledRunsToTriage: item.fileStalledRunsToTriage === true,
    notifyAssigneeOfRunEvents: item.notifyAssigneeOfRunEvents === true,
    updatedAt: storedTimestamp(item, 'updatedAt'),
    updatedBy: storedString(item, 'updatedBy'),
  }
}

/** DynamoDB-backed Agent Run store. */
export class DynamoDbAgentRunStore implements AgentRunStore, AgentRunTriageStore {
  /** Document client configured by the composition root. */
  readonly #client: AgentRunDocumentClient
  /** Agent Runs table name. */
  readonly #tableName: string

  /**
   * Creates the store.
   *
   * @param client - DynamoDB document client.
   * @param tableName - Agent Runs table name.
   */
  constructor(client: AgentRunDocumentClient, tableName: string) {
    this.#client = client
    this.#tableName = tableName
  }

  /** @inheritdoc */
  async getRun(directoryId: string, teamId: string, runId: string, signal?: AbortSignal): Promise<StoredAgentRun | undefined> {
    const response = await this.#sendRead(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: runRecordKey(runId) },
      ConsistentRead: true,
    }), signal)
    return response.Item === undefined ? undefined : parseRun(response.Item, { directoryId, teamId })
  }

  /**
   * Sends one read a caller's deadline may stop, and reports a stopped read as the signal's own reason,
   * which tells it apart from a failure of the read itself. A failure that may pass on retry, such as
   * throttling or a dropped connection, becomes a retryable `temporarily_unavailable` error, so a reader
   * such as the Work Item AI cost check (ADR 0149) answers `503` instead of letting a raw SDK error reach
   * the caller as a `500`; any other failure reaches the caller unchanged.
   *
   * @param command - Read or query to send.
   * @param signal - Deadline of the caller; the request is given up, in flight included, once it fires.
   * @returns The response.
   * @throws The signal's reason once it stopped the read, before the transient mapping, so a stopped
   * read is not mistaken for a failure of the read itself.
   * @throws AgentRunError `temporarily_unavailable` for a transient failure, and any other failure unchanged.
   */
  async #sendRead(command: BatchGetCommand | GetCommand | QueryCommand, signal: AbortSignal | undefined): ReturnType<AgentRunDocumentClient['send']> {
    try {
      return await this.#client.send(command, signal === undefined ? undefined : { abortSignal: signal })
    } catch (error) {
      signal?.throwIfAborted()
      if (isTransientDynamoDbFailure(error)) throw createAgentRunStorageUnavailableError()
      throw error
    }
  }

  /** @inheritdoc */
  async getClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentRunClaim | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: claimRecordKey(workItemId) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return undefined
    if (item.entityType !== 'agent-run-claim' || item.workItemId !== workItemId || item.workspaceId !== directoryId) {
      throw createAgentRunIntegrityError()
    }
    return {
      workItemId,
      runId: storedString(item, 'runId'),
      instanceIdHash: storedString(item, 'instanceIdHash'),
      assigneeUserId: storedString(item, 'assigneeUserId'),
    }
  }

  /** @inheritdoc */
  async getLatestRunId(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<string | undefined> {
    const response = await this.#sendRead(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: latestRunRecordKey(workItemId) },
      ConsistentRead: true,
    }), signal)
    const item = response.Item
    if (item === undefined) return undefined
    const runId = item.runId
    if (
      item.entityType !== 'agent-run-latest' || item.workItemId !== workItemId || item.workspaceId !== directoryId ||
      typeof runId !== 'string' || !isAgentRunId(runId)
    ) {
      throw createAgentRunIntegrityError()
    }
    return runId
  }

  /** @inheritdoc */
  async isInstanceRevoked(directoryId: string, teamId: string, revocation: AgentRunRevocation): Promise<boolean> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: revocationRecordKey(revocation) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return false
    if (
      item.entityType !== 'agent-run-revocation' ||
      item.workItemId !== revocation.workItemId ||
      item.workspaceId !== directoryId ||
      item.assigneeUserId !== revocation.assigneeUserId ||
      item.instanceIdHash !== revocation.instanceIdHash
    ) {
      throw createAgentRunIntegrityError()
    }
    return true
  }

  /** @inheritdoc */
  async getSettings(directoryId: string, teamId: string): Promise<ResolvedAgentSettings> {
    const [response, defaults] = await Promise.all([
      this.#client.send(new GetCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: settingsRecordKey },
        ConsistentRead: true,
      })),
      this.getWorkspaceAgentDefaults(directoryId),
    ])
    const item = response.Item
    if (item !== undefined && item.entityType !== 'agent-settings') throw createAgentRunIntegrityError()
    const settings = item === undefined ? createDefaultAgentSettings(teamId) : readStoredSettings(item, directoryId, teamId)
    return applyWorkspaceAgentDefaults(settings, defaults)
  }

  /** @inheritdoc */
  async getWorkspaceAgentDefaults(directoryId: string): Promise<WorkspaceAgentDefaults> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createWorkspaceAgentPartition(directoryId), recordKey: workspaceDefaultsRecordKey },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return createDefaultWorkspaceAgentDefaults()
    if (item.entityType !== 'agent-defaults') throw createAgentRunIntegrityError()
    return readStoredWorkspaceDefaults(item, directoryId)
  }

  /** @inheritdoc */
  async saveWorkspaceAgentDefaults(
    directoryId: string,
    update: ValidatedWorkspaceAgentDefaultsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<WorkspaceAgentDefaults> {
    const defaults = createSavedWorkspaceAgentDefaults(update, actorMemberKey, now)
    const partition = createWorkspaceAgentPartition(directoryId)
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: workspaceDefaultsRecordKey,
                entityType: 'agent-defaults',
                workspaceId: directoryId,
                ...defaults,
              },
              ConditionExpression: update.expectedRevision === 0 ? 'attribute_not_exists(recordKey)' : '#revision = :expectedRevision',
              ...(update.expectedRevision === 0
                ? {}
                : {
                    ExpressionAttributeNames: { '#revision': 'revision' },
                    ExpressionAttributeValues: { ':expectedRevision': update.expectedRevision },
                  }),
            },
          },
          {
            // A durable receipt per key: a committed key may only ever replay the save that used it.
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: workspaceDefaultsMutationRecordKey(mutationKey),
                entityType: 'agent-defaults-mutation',
                workspaceId: directoryId,
                ...defaults,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          ...extraItems,
        ],
      }))
    } catch (error) {
      if (isLeadingConditionalFailure(error, 2)) {
        const receipt = await this.#readWorkspaceDefaultsReceipt(directoryId, mutationKey)
        if (receipt === undefined) {
          throw new AgentRunError('conflict', 'Workspace agent defaults changed. Reload them before saving.', {
            pointer: '/expectedRevision',
          })
        }
        if (isSameWorkspaceDefaultsSave(receipt, update)) return receipt
        throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different defaults save.')
      }
      throw error
    }
    return defaults
  }

  /**
   * Reads the Workspace defaults an earlier save with this key committed.
   * @param directoryId - Workspace ID.
   * @param mutationKey - Opaque key of the save.
   * @returns The defaults that save committed, or undefined when no save used the key.
   */
  async #readWorkspaceDefaultsReceipt(directoryId: string, mutationKey: string): Promise<WorkspaceAgentDefaults | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createWorkspaceAgentPartition(directoryId), recordKey: workspaceDefaultsMutationRecordKey(mutationKey) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return undefined
    if (item.entityType !== 'agent-defaults-mutation') throw createAgentRunIntegrityError()
    return readStoredWorkspaceDefaults(item, directoryId)
  }

  /** @inheritdoc */
  async saveSettings(
    directoryId: string,
    teamId: string,
    update: ValidatedAgentSettingsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<AgentSettings> {
    const settings = createSavedAgentSettings(teamId, update, actorMemberKey, now)
    const partition = createAgentRunPartition(directoryId, teamId)
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: settingsRecordKey,
                entityType: 'agent-settings',
                workspaceId: directoryId,
                ...settings,
                // Lists the Team for the Triage worker only while it files runs or notifies of stalls.
                ...(settings.fileFailedRunsToTriage || settings.fileStalledRunsToTriage || settings.notifyAssigneeOfRunEvents
                  ? { triageIndexPartition: triageTeamPartition, triageIndexSortKey: partition }
                  : {}),
              },
              ConditionExpression: update.expectedRevision === 0 ? 'attribute_not_exists(recordKey)' : '#revision = :expectedRevision',
              ...(update.expectedRevision === 0
                ? {}
                : {
                    ExpressionAttributeNames: { '#revision': 'revision' },
                    ExpressionAttributeValues: { ':expectedRevision': update.expectedRevision },
                  }),
            },
          },
          {
            // A durable receipt per key: a committed key may only ever replay the save that used it.
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: settingsMutationRecordKey(mutationKey),
                entityType: 'agent-settings-mutation',
                workspaceId: directoryId,
                ...settings,
                workItemCostLimitKept: update.keptWorkItemCostLimit === true,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          ...extraItems,
        ],
      }))
    } catch (error) {
      if (isLeadingConditionalFailure(error, 2)) {
        const receipt = await this.#readSettingsReceipt(directoryId, teamId, mutationKey)
        if (receipt === undefined) {
          throw new AgentRunError('conflict', 'Agent settings changed. Reload them before saving.', { pointer: '/expectedRevision' })
        }
        if (isSameSettingsSave(receipt, update)) return receipt.settings
        throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different settings save.')
      }
      throw error
    }
    return settings
  }

  /**
   * Reads the settings an earlier save with this key committed.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param mutationKey - Opaque key of the save.
   * @returns Receipt of that save, or undefined when no save used the key.
   */
  async #readSettingsReceipt(directoryId: string, teamId: string, mutationKey: string): Promise<AgentSettingsReceipt | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: settingsMutationRecordKey(mutationKey) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return undefined
    if (item.entityType !== 'agent-settings-mutation') throw createAgentRunIntegrityError()
    // A receipt saved before the limit existed has no flag; such a save could not send a limit.
    const workItemCostLimitKept = item.workItemCostLimitKept === undefined ? true : item.workItemCostLimitKept
    if (typeof workItemCostLimitKept !== 'boolean') throw createAgentRunIntegrityError()
    return { settings: readStoredSettings(item, directoryId, teamId), workItemCostLimitKept }
  }

  /** @inheritdoc */
  async getProjectAgentPolicy(directoryId: string, teamId: string, projectId: string): Promise<ProjectAgentPolicy> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: projectAgentPolicyRecordKey(projectId) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return createDefaultProjectAgentPolicy(teamId, projectId)
    if (item.entityType !== 'project-agent-policy') throw createAgentRunIntegrityError()
    return readStoredProjectAgentPolicy(item, directoryId, teamId, projectId)
  }

  /** @inheritdoc */
  async listProjectAgentPolicies(directoryId: string, teamId: string): Promise<ProjectAgentPolicy[]> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const policies: ProjectAgentPolicy[] = []
    let startKey: Record<string, unknown> | undefined
    // One row per Project with a saved policy, so every page is read instead of stopping at a bound.
    do {
      const response = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#partition = :partition AND begins_with(#recordKey, :prefix)',
        ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':partition': partition, ':prefix': projectAgentPolicyKeyPrefix },
        ConsistentRead: true,
        ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
      }))
      for (const item of response.Items ?? []) {
        if (item.entityType !== 'project-agent-policy') throw createAgentRunIntegrityError()
        policies.push(readStoredProjectAgentPolicy(item, directoryId, teamId))
      }
      startKey = response.LastEvaluatedKey
    } while (startKey !== undefined)
    return policies
  }

  /** @inheritdoc */
  async saveProjectAgentPolicy(
    directoryId: string,
    teamId: string,
    projectId: string,
    update: UpdateProjectAgentPolicyRequest,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<ProjectAgentPolicy> {
    const policy = createSavedProjectAgentPolicy(teamId, projectId, update, actorMemberKey, now)
    const partition = createAgentRunPartition(directoryId, teamId)
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: projectAgentPolicyRecordKey(projectId),
                entityType: 'project-agent-policy',
                workspaceId: directoryId,
                ...policy,
              },
              ConditionExpression: update.expectedRevision === 0 ? 'attribute_not_exists(recordKey)' : '#revision = :expectedRevision',
              ...(update.expectedRevision === 0
                ? {}
                : {
                    ExpressionAttributeNames: { '#revision': 'revision' },
                    ExpressionAttributeValues: { ':expectedRevision': update.expectedRevision },
                  }),
            },
          },
          {
            // A durable receipt per key: a committed key may only ever replay the save that used it.
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: projectAgentPolicyMutationRecordKey(mutationKey),
                entityType: 'project-agent-policy-mutation',
                workspaceId: directoryId,
                ...policy,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          ...extraItems,
        ],
      }))
    } catch (error) {
      if (isLeadingConditionalFailure(error, 2)) {
        const receipt = await this.#readProjectAgentPolicyReceipt(directoryId, teamId, mutationKey)
        if (receipt === undefined) {
          throw new AgentRunError('conflict', 'The Project agent policy changed. Reload it before saving.', {
            pointer: '/expectedRevision',
          })
        }
        if (receipt.projectId === projectId && isSameProjectAgentPolicySave(receipt, update)) return receipt
        throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different Project agent policy save.')
      }
      if (isConditionCheckFailure(error, 2, extraItems)) {
        // The caller's membership or Enterprise control changed before the save committed.
        throw new AgentRunError('conflict', 'Your access to this Project changed during the save. Reload it and try again.')
      }
      throw error
    }
    return policy
  }

  /**
   * Reads the Project agent policy an earlier save with this key committed.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param mutationKey - Opaque key of the save.
   * @returns The policy that save committed, with the Project it named, or undefined when no save
   * used the key.
   */
  async #readProjectAgentPolicyReceipt(
    directoryId: string,
    teamId: string,
    mutationKey: string,
  ): Promise<ProjectAgentPolicy | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: {
        directoryTeamId: createAgentRunPartition(directoryId, teamId),
        recordKey: projectAgentPolicyMutationRecordKey(mutationKey),
      },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return undefined
    if (item.entityType !== 'project-agent-policy-mutation') throw createAgentRunIntegrityError()
    return readStoredProjectAgentPolicy(item, directoryId, teamId)
  }

  /** @inheritdoc */
  async getWorkItemCostLimit(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostLimit | undefined> {
    const response = await this.#sendCostLimitCommand(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostLimitRecordKey(workItemId) },
      ConsistentRead: true,
    }), signal)
    return response.Item === undefined ? undefined : readStoredWorkItemCostLimit(response.Item, directoryId, teamId, workItemId)
  }

  /** @inheritdoc */
  async listWorkItemCostLimits(directoryId: string, teamId: string): Promise<WorkItemAgentCostLimit[]> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const rows: WorkItemAgentCostLimit[] = []
    let startKey: Record<string, unknown> | undefined
    // One row per Work Item that has a limit or a mark, so every page is read instead of stopping at a bound.
    do {
      const response = await this.#sendCostLimitCommand(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#partition = :partition AND begins_with(#recordKey, :prefix)',
        ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':partition': partition, ':prefix': workItemCostLimitKeyPrefix },
        ConsistentRead: true,
        ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
      }))
      for (const item of response.Items ?? []) rows.push(readStoredWorkItemCostLimit(item, directoryId, teamId))
      startKey = response.LastEvaluatedKey
    } while (startKey !== undefined)
    return rows
  }

  /** @inheritdoc */
  async markWorkItemCostLimitReached(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    expectedGeneration: WorkItemGeneration | undefined,
    projectId: string | undefined,
    limitMicroUsd: number,
    now: Date,
    workItemGenerationCheck?: AgentRunTransactItem,
    extraItems: readonly AgentRunTransactItem[] = [],
    activeRunIds: readonly string[] = [],
    announcementPending = false,
  ): Promise<WorkItemAgentCostMarkResult> {
    if (activeRunIds.length > WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS) {
      throw new RangeError('More runs are fenced with a Work Item AI cost mark than one transaction holds.')
    }
    const identity = createWorkItemCostLimitRowIdentity(directoryId, teamId, workItemId)
    // The mark is a compare-and-set on the generation the caller read, so no condition compares the two
    // creation times: a check that read no mark of its own generation marks the row while it still has
    // none or still carries a lower mark of that generation, and any other generation read is replaced.
    // A successor whose creation time sorts lower, because the clock went backwards across the two
    // creates, therefore still replaces its predecessor's mark, and a predecessor's write that lands
    // late, having read no mark or its own generation, writes nothing once the successor's mark is there
    // (ADR 0149).
    //
    // A check that read no mark takes the same condition as one that read its own, because two checks of
    // one generation can both read no mark: the lower limit's mark lands first, and the higher one must
    // still raise it. Were it refused, the row would keep a mark below the limit in effect, which is not
    // in effect at all, so the agent context would leave the Work Item out of its cost-limited list while
    // every start on it was refused.
    const replacesAnotherGeneration = expectedGeneration !== undefined &&
      !isSameWorkItemGeneration(expectedGeneration, generation)
    // A check that read another generation's mark may also find this generation's own mark in the row:
    // a concurrent check that read the same predecessor and found a lower limit reached wrote first.
    // Raising it is allowed, as it is for a check that read no mark, or the row would keep a mark below
    // the limit in effect, which is not in effect at all, and the agent context would leave the Work Item
    // out of its cost-limited list while every start on it was refused.
    const raisesOwnGeneration = `${storedWorkItemGenerationCondition(generation, 'own')} AND #reached < :limit`
    const markCondition = replacesAnotherGeneration
      ? `(${storedWorkItemGenerationCondition(expectedGeneration, 'expected')}) OR (${raisesOwnGeneration})`
      : `attribute_not_exists(#reached) OR (${raisesOwnGeneration})`
    const update = {
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostLimitRecordKey(workItemId) },
      // A row the mark creates has no manager limit, so its revision starts at 0; an existing row keeps its own.
      // Each new mark records the Work Item's current Project, or removes the one a moved Work Item left,
      // and the key of a Work Item created before keys existed, which has none.
      UpdateExpression: [
        ...identity.set,
        '#revision = if_not_exists(#revision, :zero)',
        '#reached = :limit',
        '#reachedAt = :reachedAt',
        '#workItemCreatedAt = :ownCreatedAt',
        ...(projectId === undefined ? [] : ['#projectId = :projectId']),
        ...(generation.key === undefined ? [] : ['#workItemKey = :ownKey']),
        // A mark that owes its announcement records that it does; one that owes nothing removes the
        // flag below, so what the row owes always belongs to the mark it carries.
        ...(announcementPending ? ['#announcementPending = :pending'] : []),
      ].join(', ') + removeClause([
        ...(projectId === undefined ? ['#projectId'] : []),
        ...(generation.key === undefined ? ['#workItemKey'] : []),
        ...(announcementPending ? [] : ['#announcementPending']),
      ]),
      // Within the Work Item's own generation the mark only moves up, so a repeated or concurrent
      // finding of the same or a lower limit writes nothing and is not new.
      ConditionExpression: markCondition,
      ExpressionAttributeNames: {
        ...identity.names,
        '#revision': 'revision',
        '#reached': 'reachedLimitMicroUsd',
        '#reachedAt': 'reachedAt',
        '#workItemCreatedAt': 'workItemCreatedAt',
        '#workItemKey': 'workItemKey',
        '#projectId': 'projectId',
        '#announcementPending': 'announcementPending',
      },
      ExpressionAttributeValues: {
        ...identity.values,
        ':zero': 0,
        ':limit': limitMicroUsd,
        ':reachedAt': now.toISOString(),
        ':ownCreatedAt': generation.createdAt,
        ...(generation.key === undefined ? {} : { ':ownKey': generation.key }),
        // DynamoDB rejects a value the expressions never use, so the flag's value is sent only with it.
        ...(announcementPending ? { ':pending': true } : {}),
        // Only the condition that replaces another generation reads these, and DynamoDB rejects a value
        // the expressions never use.
        ...(replacesAnotherGeneration ? workItemGenerationValues(expectedGeneration, 'expected') : {}),
        ...(projectId === undefined ? {} : { ':projectId': projectId }),
      },
    }
    // The row's own write leads, the generation check keeps the place it has always had, the writes that
    // tell people follow it, and the run checks come last, so a cancellation names which group failed by
    // its own index.
    const activeRunChecks = activeRunIds.map((runId) => this.#activeRunCheck(directoryId, teamId, runId))
    const items: AgentRunTransactItem[] = [
      { Update: update },
      ...(workItemGenerationCheck === undefined ? [] : [workItemGenerationCheck]),
      ...extraItems,
      ...activeRunChecks,
    ]
    try {
      if (items.length === 1) {
        await this.#sendCostLimitCommand(new UpdateCommand(update))
      } else {
        await this.#sendCostLimitCommand(new TransactWriteCommand({ TransactItems: items }))
      }
      return 'written'
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) return 'rejected'
      return classifyWorkItemCostMarkFailure(error, workItemGenerationCheck, extraItems, activeRunChecks)
    }
  }

  /** @inheritdoc */
  async announceWorkItemCostLimitMark(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    reachedLimitMicroUsd: number,
    reachedAt: string,
    workItemGenerationCheck?: AgentRunTransactItem,
    extraItems: readonly AgentRunTransactItem[] = [],
  ): Promise<WorkItemAgentCostWriteResult> {
    const update = {
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostLimitRecordKey(workItemId) },
      UpdateExpression: 'REMOVE #announcementPending',
      // The row must still owe the announcement of this very mark: the flag is stored only while one is
      // owed, and the limit, the time, and the generation together name the mark it was stored with. So
      // the clearing and the notification commit for exactly one caller, however many checks find the
      // mark owing, and a mark raised or replaced since, whose own write cleared or re-owed the flag,
      // holds nothing here (ADR 0149).
      ConditionExpression: 'attribute_exists(#announcementPending) AND #reached = :limit AND #reachedAt = :reachedAt AND ' +
        storedWorkItemGenerationCondition(generation, 'own'),
      ExpressionAttributeNames: {
        '#announcementPending': 'announcementPending',
        '#reached': 'reachedLimitMicroUsd',
        '#reachedAt': 'reachedAt',
        '#workItemCreatedAt': 'workItemCreatedAt',
        '#workItemKey': 'workItemKey',
      },
      ExpressionAttributeValues: {
        ':limit': reachedLimitMicroUsd,
        ':reachedAt': reachedAt,
        ...workItemGenerationValues(generation, 'own'),
      },
    }
    // The row's own write leads and the generation check keeps the place it has with a mark, so a
    // cancellation names which of them failed by its own index, as it does for the mark.
    const items: AgentRunTransactItem[] = [
      { Update: update },
      ...(workItemGenerationCheck === undefined ? [] : [workItemGenerationCheck]),
      ...extraItems,
    ]
    try {
      if (items.length === 1) {
        await this.#sendCostLimitCommand(new UpdateCommand(update))
      } else {
        await this.#sendCostLimitCommand(new TransactWriteCommand({ TransactItems: items }))
      }
      return 'written'
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) return 'rejected'
      return classifyWorkItemCostTransactionFailure(error, workItemGenerationCheck)
    }
  }

  /**
   * Builds the check that a run is still `active`, which a mark of a cost added up over that run's open
   * range commits with (ADR 0149). A finished run's row never changes again, so the range of a run this
   * check finds active still ends no earlier than the count read it to: only a heartbeat moves its lease,
   * and only forward.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param runId - Run that must still be active.
   * @returns ConditionCheck on the run row.
   */
  #activeRunCheck(directoryId: string, teamId: string, runId: string): AgentRunTransactItem {
    return {
      ConditionCheck: {
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: runRecordKey(runId) },
        ConditionExpression: '#state = :active',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':active': 'active' },
      },
    }
  }

  /** @inheritdoc */
  async saveWorkItemCostLimit(
    directoryId: string,
    teamId: string,
    workItemId: string,
    update: UpdateWorkItemAgentCostLimitRequest,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
    extraItems: readonly AgentRunTransactItem[],
  ): Promise<WorkItemAgentCostLimit> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const identity = createWorkItemCostLimitRowIdentity(directoryId, teamId, workItemId)
    const revision = update.expectedRevision + 1
    const limit = update.limitMicroUsd
    try {
      await this.#sendCostLimitCommand(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.#tableName,
              Key: { directoryTeamId: partition, recordKey: workItemCostLimitRecordKey(workItemId) },
              // Only the manager's fields change, so a mark placed meanwhile is kept.
              UpdateExpression: [
                ...identity.set,
                '#revision = :revision',
                '#updatedAt = :updatedAt',
                '#updatedBy = :updatedBy',
                ...(limit === null ? [] : ['#limit = :limit']),
              ].join(', ') + (limit === null ? ' REMOVE #limit' : ''),
              // Revision 0 matches a Work Item without a row, or with a row that only a mark created.
              ConditionExpression: update.expectedRevision === 0
                ? 'attribute_not_exists(#revision) OR #revision = :expectedRevision'
                : '#revision = :expectedRevision',
              ExpressionAttributeNames: {
                ...identity.names,
                '#revision': 'revision',
                '#updatedAt': 'updatedAt',
                '#updatedBy': 'updatedBy',
                '#limit': 'limitMicroUsd',
              },
              ExpressionAttributeValues: {
                ...identity.values,
                ':expectedRevision': update.expectedRevision,
                ':revision': revision,
                ':updatedAt': now.toISOString(),
                ':updatedBy': actorMemberKey,
                ...(limit === null ? {} : { ':limit': limit }),
              },
            },
          },
          {
            // A durable receipt per key: a committed key may only ever replay the save that used it.
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: workItemCostLimitMutationRecordKey(mutationKey),
                entityType: 'work-item-cost-limit-mutation',
                schemaVersion: WORK_ITEM_AGENT_COST_LIMIT_SCHEMA_VERSION,
                workspaceId: directoryId,
                teamId,
                workItemId,
                // The change is bound to the creation it was made for, like the rest of the body.
                workItemCreatedAt: update.expectedWorkItemGeneration.createdAt,
                ...(update.expectedWorkItemGeneration.key === undefined ? {} : { workItemKey: update.expectedWorkItemGeneration.key }),
                revision,
                ...(limit === null ? {} : { limitMicroUsd: limit }),
                updatedAt: now.toISOString(),
                updatedBy: actorMemberKey,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          ...extraItems,
        ],
      }))
    } catch (error) {
      if (isLeadingConditionalFailure(error, 2)) {
        const receipt = await this.#readWorkItemCostLimitReceipt(directoryId, teamId, mutationKey)
        if (receipt === undefined) {
          if (isLeadingTransactionConflict(error, 2)) throw createAgentRunStorageUnavailableError()
          throw new AgentRunError('conflict', 'The Work Item AI cost limit changed. Reload it before saving.', {
            pointer: '/expectedRevision',
          })
        }
        if (!isSameWorkItemCostLimitSave(receipt, workItemId, update)) {
          throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different Work Item AI cost limit save.')
        }
      } else if (isConditionCheckFailure(error, 2, extraItems)) {
        // Another transaction holds the limit row or the receipt, which may be the first send of this same
        // save committing, so whether the key committed is not known yet and only a retry can tell.
        if (isLeadingTransactionConflict(error, 2)) throw createAgentRunStorageUnavailableError()
        // The caller's membership or Enterprise control, the Work Item's Team or Project being active,
        // the Work Item's Project or creation generation, or the Team Agent settings the Team limit was
        // read from changed before the save committed.
        throw new AgentRunError(
          'conflict',
          'Your access to this Work Item, the Work Item itself, or the Team AI cost limit changed during the save. Reload it and try again.',
        )
      } else {
        throw error
      }
    }
    // A replay answers with the row as it is now, since a mark or a later save may have changed it.
    const saved = await this.getWorkItemCostLimit(directoryId, teamId, workItemId)
    if (saved === undefined) throw createAgentRunIntegrityError()
    return saved
  }

  /** @inheritdoc */
  async getWorkItemCostLimitReceipt(
    directoryId: string,
    teamId: string,
    mutationKey: string,
  ): Promise<WorkItemAgentCostLimitSave | undefined> {
    return await this.#readWorkItemCostLimitReceipt(directoryId, teamId, mutationKey)
  }

  /**
   * Reads what an earlier save of a Work Item's own AI cost limit with this key committed.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param mutationKey - Opaque key of the save.
   * @returns The committed save, or undefined when no save used the key.
   */
  async #readWorkItemCostLimitReceipt(
    directoryId: string,
    teamId: string,
    mutationKey: string,
  ): Promise<WorkItemAgentCostLimitSave | undefined> {
    const response = await this.#sendCostLimitCommand(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostLimitMutationRecordKey(mutationKey) },
      ConsistentRead: true,
    }))
    return response.Item === undefined ? undefined : readStoredWorkItemCostLimitReceipt(response.Item, directoryId, teamId)
  }

  /** @inheritdoc */
  async recordWorkItemCostLimitProject(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    reachedLimitMicroUsd: number,
    expectedProjectId: string | undefined,
    projectId: string | undefined,
  ): Promise<void> {
    try {
      await this.#sendCostLimitCommand(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostLimitRecordKey(workItemId) },
        UpdateExpression: projectId === undefined ? 'REMOVE #projectId' : 'SET #projectId = :projectId',
        // A mark placed meanwhile records the Project itself, so this write gives way to it. The
        // recorded Project must also still be the one this caller read: the write carries no deadline,
        // so a caller that stopped waiting for it may leave it in flight while a later check records the
        // Work Item's newer Project, and without this it could land afterwards with the older one. The
        // generation must still be the one read too, so such a write never touches the mark of a Work
        // Item created under the same ID after the marked one was deleted (ADR 0149).
        ConditionExpression: `#reached = :limit AND ${storedWorkItemGenerationCondition(generation, 'own')} AND ` +
          (expectedProjectId === undefined ? 'attribute_not_exists(#projectId)' : '#projectId = :expectedProjectId'),
        ExpressionAttributeNames: {
          '#reached': 'reachedLimitMicroUsd',
          '#workItemCreatedAt': 'workItemCreatedAt',
          '#workItemKey': 'workItemKey',
          '#projectId': 'projectId',
        },
        ExpressionAttributeValues: {
          ':limit': reachedLimitMicroUsd,
          ...workItemGenerationValues(generation, 'own'),
          ...(expectedProjectId === undefined ? {} : { ':expectedProjectId': expectedProjectId }),
          ...(projectId === undefined ? {} : { ':projectId': projectId }),
        },
      }))
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) return
      throw error
    }
  }

  /** @inheritdoc */
  async getWorkItemCostReadProgress(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostReadProgress | undefined> {
    const response = await this.#sendCostLimitCommand(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostReadRecordKey(workItemId) },
      ConsistentRead: true,
    }), signal)
    return response.Item === undefined ? undefined : readStoredWorkItemCostReadProgress(response.Item, directoryId, teamId, workItemId)
  }

  /** @inheritdoc */
  async saveWorkItemCostReadProgress(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: WorkItemGeneration,
    runs: readonly WorkItemAgentCostRunCheckpoint[],
    expectedRevision: number,
    now: Date,
    workItemGenerationCheck?: AgentRunTransactItem,
  ): Promise<WorkItemAgentCostWriteResult> {
    const update = {
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: workItemCostReadRecordKey(workItemId) },
      // The key of a Work Item created before keys existed is removed, so progress of a keyed generation
      // is replaced whole rather than leaving its key behind.
      UpdateExpression: [
        'SET #entityType = :entityType',
        '#schemaVersion = :schemaVersion',
        '#workspaceId = :workspaceId',
        '#teamId = :teamId',
        '#workItemId = :workItemId',
        '#workItemCreatedAt = :ownCreatedAt',
        '#revision = :revision',
        '#runs = :runs',
        '#updatedAt = :updatedAt',
        ...(generation.key === undefined ? [] : ['#workItemKey = :ownKey']),
      ].join(', ') + removeClause(generation.key === undefined ? ['#workItemKey'] : []),
      // Each checkpoint pairs a bucket with the cost before it, so a save that loses this race only leaves
      // older progress for the next check to read on from; nothing is counted twice.
      ConditionExpression: expectedRevision === 0 ? 'attribute_not_exists(#revision)' : '#revision = :expectedRevision',
      ExpressionAttributeNames: {
        '#entityType': 'entityType',
        '#schemaVersion': 'schemaVersion',
        '#workspaceId': 'workspaceId',
        '#teamId': 'teamId',
        '#workItemId': 'workItemId',
        '#workItemCreatedAt': 'workItemCreatedAt',
        '#workItemKey': 'workItemKey',
        '#revision': 'revision',
        '#runs': 'runs',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':entityType': 'work-item-cost-read',
        ':schemaVersion': WORK_ITEM_AGENT_COST_READ_SCHEMA_VERSION,
        ':workspaceId': directoryId,
        ':teamId': teamId,
        ':workItemId': workItemId,
        ...workItemGenerationValues(generation, 'own'),
        ':revision': expectedRevision + 1,
        ':runs': runs.map(({ runId, bucketStart, recordKey, costMicroUsd, lateUsageSequence }) => ({
          runId, bucketStart, ...(recordKey === undefined ? {} : { recordKey }), costMicroUsd, lateUsageSequence,
        })),
        ':updatedAt': now.toISOString(),
        ...(expectedRevision === 0 ? {} : { ':expectedRevision': expectedRevision }),
      },
    }
    try {
      if (workItemGenerationCheck === undefined) {
        await this.#sendCostLimitCommand(new UpdateCommand(update))
      } else {
        await this.#sendCostLimitCommand(new TransactWriteCommand({ TransactItems: [{ Update: update }, workItemGenerationCheck] }))
      }
      return 'written'
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) return 'rejected'
      return classifyWorkItemCostTransactionFailure(error, workItemGenerationCheck)
    }
  }

  /**
   * Sends one command of the Work Item AI cost limit rows (ADR 0149). A failure that may pass on retry,
   * such as throttling or a dropped connection, becomes a retryable `temporarily_unavailable` error;
   * any other failure, a failed condition included, reaches the caller unchanged.
   *
   * @param command - Read, query, or update of cost limit rows and their save receipts, or the
   * transaction that commits an update with a condition check on the canonical Work Item row and the
   * writes that announce a new mark.
   * @param signal - Deadline of a reading caller; the request is given up, in flight included, once it
   * fires. A write passes none, so the progress a check saved is not lost to its own deadline.
   * @returns The response.
   * @throws The signal's reason once it stopped the request, before the transient mapping, so a stopped
   * read is not mistaken for a failure of the read itself.
   * @throws AgentRunError `temporarily_unavailable` for a transient failure.
   */
  async #sendCostLimitCommand(
    command: GetCommand | QueryCommand | UpdateCommand | TransactWriteCommand,
    signal?: AbortSignal,
  ): ReturnType<AgentRunDocumentClient['send']> {
    try {
      return await this.#client.send(command, signal === undefined ? undefined : { abortSignal: signal })
    } catch (error) {
      signal?.throwIfAborted()
      if (isTransientDynamoDbFailure(error)) throw createAgentRunStorageUnavailableError()
      throw error
    }
  }

  /** @inheritdoc */
  async listWorkItemRuns(directoryId: string, teamId: string, workItemId: string, cursor: string | undefined, limit: number, signal?: AbortSignal): Promise<AgentRunPage> {
    try {
      return await this.#readWorkItemRunPage(directoryId, teamId, workItemId, cursor, limit, signal)
    } catch (error) {
      // A read the caller's deadline stopped reports the signal's own reason, before the transient
      // mapping: a timeout reason would otherwise be reported as retryable storage trouble instead.
      signal?.throwIfAborted()
      // Like the cost limit rows, a failure that may pass on retry is reported as retryable; a failed
      // integrity check and any other failure reach the caller unchanged.
      if (isTransientDynamoDbFailure(error)) throw createAgentRunStorageUnavailableError()
      throw error
    }
  }

  /**
   * Reads one page of a Work Item's runs, newest first, for {@link listWorkItemRuns}.
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param cursor - Continuation from a previous page of the same query.
   * @param limit - Page size from 1 to 100.
   * @param signal - Deadline of the caller, carried to the index query, to the batch read that re-reads
   * the page's runs, and to the reads of the newest run.
   * @returns One page of runs.
   */
  async #readWorkItemRunPage(directoryId: string, teamId: string, workItemId: string, cursor: string | undefined, limit: number, signal?: AbortSignal): Promise<AgentRunPage> {
    const key = `${createAgentRunPartition(directoryId, teamId)}#${workItemId}`
    const response = await this.#sendRead(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_WORK_ITEM_INDEX_NAME,
      KeyConditionExpression: '#workItemRunKey = :workItemRunKey',
      ExpressionAttributeNames: { '#workItemRunKey': 'workItemRunKey' },
      ExpressionAttributeValues: { ':workItemRunKey': key },
      ScanIndexForward: false,
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'workItemRunKey', key),
    }), signal)
    const indexed = (response.Items ?? []).map((item) => parseRun(item, { directoryId, teamId }))
    if (indexed.some((run) => run.workItemId !== workItemId)) throw createAgentRunIntegrityError()
    // The index is eventually consistent, so a run that just finished can still look active there.
    const runs = await this.#rereadRunsStrongly(directoryId, teamId, workItemId, indexed, signal)
    if (cursor !== undefined) return this.#page(runs, response.LastEvaluatedKey)
    // The index can still miss a run that just started, so the first page also reads the newest run
    // strongly; readers such as the next-task selection judge the Work Item by that run.
    const latestRunId = await this.getLatestRunId(directoryId, teamId, workItemId, signal)
    if (latestRunId === undefined || runs.some((run) => run.runId === latestRunId)) return this.#page(runs, response.LastEvaluatedKey)
    const latest = await this.getRun(directoryId, teamId, latestRunId, signal)
    if (!latest || latest.workItemId !== workItemId) throw createAgentRunIntegrityError()
    // The run takes its place in the index order, newest start first, so the page and its cursor agree
    // with the pages after it. A resume starts after the run it resumes, so the newest run comes first.
    const latestSortKey = workItemRunSortKey(latest)
    const position = runs.findIndex((run) => workItemRunSortKey(run) < latestSortKey)
    runs.splice(position === -1 ? runs.length : position, 0, latest)
    if (runs.length <= readLimit(limit)) return this.#page(runs, response.LastEvaluatedKey)
    // The page keeps its size; the next page continues after the last run kept, so the one dropped here
    // is read there.
    runs.pop()
    const last = runs.at(-1)
    if (!last) throw createAgentRunIntegrityError()
    return this.#page(runs, {
      directoryTeamId: createAgentRunPartition(directoryId, teamId),
      recordKey: runRecordKey(last.runId),
      workItemRunKey: key,
      workItemRunSortKey: workItemRunSortKey(last),
    })
  }

  /**
   * Re-reads the runs of one history page strongly, in the order the index listed them.
   *
   * One `BatchGetItem` request reads a whole page, since a page holds at most {@link maximumPageSize}
   * runs and DynamoDB takes {@link runsPerBatchGet} keys a request, so a listing of the Work Item's
   * runs costs about one round trip a page instead of one for every ten runs. A key the request leaves
   * unprocessed, which DynamoDB does when the response reached its 16 MB limit or the table's
   * throughput was exceeded, is read again after a short wait; a chunk still unread after
   * {@link runRereadAttempts} attempts fails as retryable, since a run left unread cannot be judged
   * against the index. Every request carries the caller's deadline, and the wait between attempts is
   * watched by it as well, so a deadline that passes while the backoff runs ends the re-read at once
   * with the deadline's own reason instead of holding the caller for the rest of that wait.
   *
   * The checks are the ones the strong read of each run made: a key the batch answered with no item,
   * as a missing run row does, and a run row of another Work Item both fail the page's integrity, and
   * each item is parsed the same way.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param indexed - Runs as the index listed them, in the order the page keeps.
   * @param signal - Deadline of the caller, carried to each request of the re-read.
   * @returns The runs as the base table holds them, in the order of `indexed`.
   * @throws AgentRunError for a Work Item whose run is missing or belongs elsewhere, and retryable
   * `temporarily_unavailable` when keys stay unprocessed over every attempt.
   */
  async #rereadRunsStrongly(
    directoryId: string,
    teamId: string,
    workItemId: string,
    indexed: StoredAgentRun[],
    signal: AbortSignal | undefined,
  ): Promise<StoredAgentRun[]> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const current = new Map<string, StoredAgentRun>()
    for (let offset = 0; offset < indexed.length; offset += runsPerBatchGet) {
      let keys: Record<string, unknown>[] = indexed.slice(offset, offset + runsPerBatchGet)
        .map((run) => ({ directoryTeamId: partition, recordKey: runRecordKey(run.runId) }))
      for (let attempt = 0; keys.length > 0; attempt += 1) {
        if (attempt >= runRereadAttempts) throw createAgentRunStorageUnavailableError()
        if (attempt > 0) await waitUnlessAborted(runRereadBackoffMs * 2 ** (attempt - 1), signal)
        const response = await this.#sendRead(new BatchGetCommand({
          RequestItems: { [this.#tableName]: { Keys: keys, ConsistentRead: true } },
        }), signal)
        for (const item of response.Responses?.[this.#tableName] ?? []) {
          const run = parseRun(item, { directoryId, teamId })
          current.set(run.runId, run)
        }
        keys = response.UnprocessedKeys?.[this.#tableName]?.Keys ?? []
      }
    }
    return indexed.map((run) => {
      const read = current.get(run.runId)
      if (!read || read.workItemId !== workItemId) throw createAgentRunIntegrityError()
      return read
    })
  }

  /** @inheritdoc */
  async listActiveRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_ACTIVE_INDEX_NAME,
      KeyConditionExpression: '#activeRunPartition = :partition',
      ExpressionAttributeNames: { '#activeRunPartition': 'activeRunPartition' },
      ExpressionAttributeValues: { ':partition': partition },
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'activeRunPartition', partition),
    }))
    // The index is eventually consistent; a run that just finished can still appear once.
    const runs = (response.Items ?? [])
      .map((item) => parseRun(item, { directoryId, teamId }))
      .filter((run) => run.state === 'active')
    return this.#page(runs, response.LastEvaluatedKey)
  }

  /** @inheritdoc */
  async listTriageTeams(cursor: string | undefined, limit: number, from?: AgentRunTriageTeam): Promise<AgentRunTriageTeamPage> {
    const start = cursor === undefined && from !== undefined ? createAgentRunPartition(from.directoryId, from.teamId) : undefined
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_TRIAGE_INDEX_NAME,
      KeyConditionExpression: '#triageIndexPartition = :partition' + (start === undefined ? '' : ' AND #triageIndexSortKey >= :start'),
      ExpressionAttributeNames: {
        '#triageIndexPartition': 'triageIndexPartition',
        ...(start === undefined ? {} : { '#triageIndexSortKey': 'triageIndexSortKey' }),
      },
      ExpressionAttributeValues: { ':partition': triageTeamPartition, ...(start === undefined ? {} : { ':start': start }) },
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'triageIndexPartition', triageTeamPartition),
    }))
    const teams = (response.Items ?? []).map((item) => {
      const team = { directoryId: storedString(item, 'workspaceId'), teamId: storedString(item, 'teamId') }
      if (item.directoryTeamId !== createAgentRunPartition(team.directoryId, team.teamId)) throw createAgentRunIntegrityError()
      return team
    })
    const nextCursor = encodeCursor(response.LastEvaluatedKey)
    return { teams, ...(nextCursor === undefined ? {} : { nextCursor }) }
  }

  /** @inheritdoc */
  async readTriageSweepResumeTeam(): Promise<AgentRunTriageTeam | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: triageSweepResumeKey,
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined || item.workspaceId === undefined) return undefined
    return { directoryId: storedString(item, 'workspaceId'), teamId: storedString(item, 'teamId') }
  }

  /** @inheritdoc */
  async saveTriageSweepResumeTeam(team: AgentRunTriageTeam | undefined): Promise<void> {
    // The row carries the Workspace ID while it names a Team, so Workspace deletion removes it.
    await this.#client.send(new UpdateCommand({
      TableName: this.#tableName,
      Key: triageSweepResumeKey,
      ...(team === undefined
        ? {
            UpdateExpression: 'REMOVE #workspaceId, #teamId',
            ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#teamId': 'teamId' },
          }
        : {
            UpdateExpression: 'SET #workspaceId = :workspaceId, #teamId = :teamId',
            ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#teamId': 'teamId' },
            ExpressionAttributeValues: { ':workspaceId': team.directoryId, ':teamId': team.teamId },
          }),
    }))
  }

  /** @inheritdoc */
  async readStallPosition(team: AgentRunTriageTeam): Promise<AgentRunStallPosition> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(team.directoryId, team.teamId), recordKey: stallWatermarkRecordKey },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return {}
    if (storedString(item, 'workspaceId') !== team.directoryId || storedString(item, 'teamId') !== team.teamId) {
      throw createAgentRunIntegrityError()
    }
    return {
      ...(item.watermark === undefined ? {} : { watermark: storedString(item, 'watermark') }),
      ...(item.resume === undefined ? {} : { resume: storedString(item, 'resume') }),
    }
  }

  /** @inheritdoc */
  async listStallCandidates(team: AgentRunTriageTeam, after: string | undefined, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const partition = createAgentRunPartition(team.directoryId, team.teamId)
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_ACTIVE_INDEX_NAME,
      KeyConditionExpression: '#activeRunPartition = :partition' + (after === undefined ? '' : ' AND #activeRunSortKey > :after'),
      ExpressionAttributeNames: {
        '#activeRunPartition': 'activeRunPartition',
        ...(after === undefined ? {} : { '#activeRunSortKey': 'activeRunSortKey' }),
      },
      ExpressionAttributeValues: { ':partition': partition, ...(after === undefined ? {} : { ':after': after }) },
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'activeRunPartition', partition),
    }))
    const runs = (response.Items ?? [])
      .map((item) => parseRun(item, team))
      .filter((run) => run.state === 'active')
    return this.#page(runs, response.LastEvaluatedKey)
  }

  /** @inheritdoc */
  async saveStallWatermark(run: StoredAgentRun): Promise<void> {
    const watermark = `${run.leaseExpiresAt}#${run.runId}`
    try {
      await this.#client.send(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(run.directoryId, run.teamId), recordKey: stallWatermarkRecordKey },
        UpdateExpression: 'SET #workspaceId = :workspaceId, #teamId = :teamId, #watermark = :watermark',
        // Overlapping sweeps never move the watermark back over a run the other one passed.
        ConditionExpression: 'attribute_not_exists(#watermark) OR #watermark < :watermark',
        ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#teamId': 'teamId', '#watermark': 'watermark' },
        ExpressionAttributeValues: { ':workspaceId': run.directoryId, ':teamId': run.teamId, ':watermark': watermark },
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /** @inheritdoc */
  async saveStallResume(team: AgentRunTriageTeam, run: StoredAgentRun | undefined): Promise<void> {
    const key = { directoryTeamId: createAgentRunPartition(team.directoryId, team.teamId), recordKey: stallWatermarkRecordKey }
    try {
      await this.#client.send(new UpdateCommand(run === undefined
        ? {
            TableName: this.#tableName,
            Key: key,
            UpdateExpression: 'REMOVE #resume',
            // Clearing never creates a row.
            ConditionExpression: 'attribute_exists(#resume)',
            ExpressionAttributeNames: { '#resume': 'resume' },
          }
        : {
            TableName: this.#tableName,
            Key: key,
            UpdateExpression: 'SET #workspaceId = :workspaceId, #teamId = :teamId, #resume = :resume',
            ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#teamId': 'teamId', '#resume': 'resume' },
            ExpressionAttributeValues: { ':workspaceId': team.directoryId, ':teamId': team.teamId, ':resume': `${run.leaseExpiresAt}#${run.runId}` },
          }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /** @inheritdoc */
  async listFailedRunsToTriage(limit: number): Promise<AgentRunTriageOutboxEntry[]> {
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_TRIAGE_INDEX_NAME,
      KeyConditionExpression: '#triageIndexPartition = :partition',
      ExpressionAttributeNames: { '#triageIndexPartition': 'triageIndexPartition' },
      ExpressionAttributeValues: { ':partition': triageFailedRunPartition },
      Limit: readLimit(limit),
    }))
    return (response.Items ?? []).map((item) => {
      const entry = {
        directoryId: storedString(item, 'workspaceId'),
        teamId: storedString(item, 'teamId'),
        runId: storedString(item, 'runId'),
      }
      if (item.directoryTeamId !== createAgentRunPartition(entry.directoryId, entry.teamId) || item.recordKey !== runRecordKey(entry.runId)) {
        throw createAgentRunIntegrityError()
      }
      return entry
    })
  }

  /** @inheritdoc */
  async deferFailedRunTriage(entry: AgentRunTriageOutboxEntry, now: Date): Promise<void> {
    const partition = createAgentRunPartition(entry.directoryId, entry.teamId)
    try {
      await this.#client.send(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: partition, recordKey: runRecordKey(entry.runId) },
        UpdateExpression: 'SET #triageIndexSortKey = :triageIndexSortKey',
        // Never puts back an entry another sweep already cleared.
        ConditionExpression: '#triageIndexPartition = :triageIndexPartition',
        ExpressionAttributeNames: { '#triageIndexPartition': 'triageIndexPartition', '#triageIndexSortKey': 'triageIndexSortKey' },
        ExpressionAttributeValues: {
          ':triageIndexPartition': triageFailedRunPartition,
          ':triageIndexSortKey': `${now.toISOString()}#${partition}#${entry.runId}`,
        },
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /** @inheritdoc */
  async clearFailedRunTriage(entry: AgentRunTriageOutboxEntry): Promise<void> {
    try {
      await this.#client.send(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(entry.directoryId, entry.teamId), recordKey: runRecordKey(entry.runId) },
        UpdateExpression: 'REMOVE #triageIndexPartition, #triageIndexSortKey',
        // Never creates a row: a run deleted since it was listed has nothing left to clear.
        ConditionExpression: 'attribute_exists(#recordKey)',
        ExpressionAttributeNames: {
          '#triageIndexPartition': 'triageIndexPartition',
          '#triageIndexSortKey': 'triageIndexSortKey',
          '#recordKey': 'recordKey',
        },
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /** @inheritdoc */
  async markStallTriaged(run: StoredAgentRun, now: Date): Promise<boolean> {
    try {
      await this.#client.send(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(run.directoryId, run.teamId), recordKey: runRecordKey(run.runId) },
        UpdateExpression: 'SET #stallTriagedAt = :now',
        ConditionExpression: '#state = :active AND #leaseExpiresAt = :leaseExpiresAt',
        ExpressionAttributeNames: { '#stallTriagedAt': 'stallTriagedAt', '#state': 'state', '#leaseExpiresAt': 'leaseExpiresAt' },
        ExpressionAttributeValues: { ':now': now.toISOString(), ':active': 'active', ':leaseExpiresAt': run.leaseExpiresAt },
      }))
      return true
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) return false
      throw error
    }
  }

  /** @inheritdoc */
  async listFinishedRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      KeyConditionExpression: '#directoryTeamId = :partition AND begins_with(#recordKey, :prefix)',
      FilterExpression: '#state = :finished',
      ExpressionAttributeNames: { '#directoryTeamId': 'directoryTeamId', '#recordKey': 'recordKey', '#state': 'state' },
      ExpressionAttributeValues: { ':partition': partition, ':prefix': 'agent-run#', ':finished': 'finished' },
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'directoryTeamId', partition),
    }))
    return this.#page((response.Items ?? []).map((item) => parseRun(item, { directoryId, teamId })), response.LastEvaluatedKey)
  }

  /** @inheritdoc */
  async listFinishedRunsByTime(
    directoryId: string,
    teamId: string,
    group: AgentRunFinishedGroup,
    since: string | undefined,
    cursor: string | undefined,
    limit: number,
    until?: string,
  ): Promise<AgentRunFinishedPage> {
    if (since !== undefined && !Number.isFinite(Date.parse(since))) {
      throw new AgentRunError('validation_failed', 'since must be an ISO time.', { pointer: '/since' })
    }
    if (until !== undefined && !Number.isFinite(Date.parse(until))) {
      throw new AgentRunError('validation_failed', 'until must be an ISO time.', { pointer: '/until' })
    }
    const partition = finishedRunPartition(createAgentRunPartition(directoryId, teamId), group)
    // Sort keys are `finishedAt#runId`, and run IDs sort below `~`, so this bound keeps every run that finished at `until`.
    const upper = until === undefined ? undefined : `${until}#~`
    const rangeCondition = since !== undefined && upper !== undefined
      ? ' AND #finishedRunSortKey BETWEEN :since AND :until'
      : since !== undefined ? ' AND #finishedRunSortKey >= :since' : upper !== undefined ? ' AND #finishedRunSortKey <= :until' : ''
    const response = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      IndexName: AGENT_RUN_FINISHED_INDEX_NAME,
      KeyConditionExpression: '#finishedRunPartition = :partition' + rangeCondition,
      ExpressionAttributeNames: {
        '#finishedRunPartition': 'finishedRunPartition',
        ...(rangeCondition === '' ? {} : { '#finishedRunSortKey': 'finishedRunSortKey' }),
      },
      ExpressionAttributeValues: {
        ':partition': partition,
        ...(since === undefined ? {} : { ':since': since }),
        ...(upper === undefined ? {} : { ':until': upper }),
      },
      ScanIndexForward: false,
      Limit: readLimit(limit),
      ExclusiveStartKey: decodeCursor(cursor, 'finishedRunPartition', partition),
    }))
    const runs = (response.Items ?? []).map((item) => parseFinishedEntry(item, partition, group))
    const nextCursor = encodeCursor(response.LastEvaluatedKey)
    return { runs, ...(nextCursor === undefined ? {} : { nextCursor }) }
  }

  /** @inheritdoc */
  async listWorkItemReports(
    directoryId: string,
    teamId: string,
    workItemId: string,
    cursor: string | undefined,
    limit: number,
    options?: ListWorkItemReportsOptions,
  ): Promise<AgentRunReportPage> {
    const partition = createAgentRunPartition(directoryId, teamId)
    const prefix = reportRecordKeyPrefix(workItemId)
    const start = decodeCursor(cursor, 'directoryTeamId', partition)
    if (start !== undefined && (typeof start.recordKey !== 'string' || !start.recordKey.startsWith(prefix))) {
      throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
    }
    const pageSize = readLimit(limit)
    // A page can end at the item limit or at 1 MB with nothing left, so one more report is read to
    // know whether older ones exist, and the cursor continues after the last returned report.
    const items: Record<string, unknown>[] = []
    let next = start
    do {
      const response = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#directoryTeamId = :partition AND begins_with(#recordKey, :prefix)',
        ExpressionAttributeNames: { '#directoryTeamId': 'directoryTeamId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':partition': partition, ':prefix': prefix },
        ScanIndexForward: false,
        ConsistentRead: true,
        Limit: pageSize + 1 - items.length,
        ExclusiveStartKey: next,
      }))
      items.push(...(response.Items ?? []))
      next = response.LastEvaluatedKey
    } while (items.length <= pageSize && next !== undefined && options?.singleQuery !== true)
    const page = items.slice(0, pageSize)
    const reports = page.map((item) => parseReport(item, { directoryId, teamId, workItemId }))
    const last = page.at(-1)
    const lastKey = last === undefined ? undefined : { directoryTeamId: last.directoryTeamId, recordKey: last.recordKey }
    // A single Query that stopped at 1 MB still has older reports, so its page is not the last one.
    const nextCursor = items.length > pageSize || next !== undefined
      ? encodeCursor(lastKey ?? next)
      : undefined
    return { reports, ...(nextCursor === undefined ? {} : { nextCursor }) }
  }

  /** @inheritdoc */
  async getRunReport(run: StoredAgentRun, sequence: number): Promise<StoredAgentRunReport | undefined> {
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > run.reportCount) return undefined
    const partition = createAgentRunPartition(run.directoryId, run.teamId)
    const scope = { directoryId: run.directoryId, teamId: run.teamId, workItemId: run.workItemId }
    if (sequence === run.reportCount && run.lastReportAt !== undefined) {
      // The run row records when its last report was written, which fixes that report's key.
      const response = await this.#client.send(new GetCommand({
        TableName: this.#tableName,
        Key: {
          directoryTeamId: partition,
          recordKey: reportRecordKey({ workItemId: run.workItemId, createdAt: run.lastReportAt, runId: run.runId, sequence }),
        },
        ConsistentRead: true,
      }))
      if (response.Item !== undefined) {
        const report = parseReport(response.Item, scope)
        if (report.runId === run.runId && report.sequence === sequence) return report
      }
    }
    const prefix = reportRecordKeyPrefix(run.workItemId)
    // Report keys sort by creation time, and every report of the run was written between its start and
    // its last report, so only that range is read. '~' sorts after every run ID character.
    const lastReportAt = run.lastReportAt ?? run.startedAt
    // A resumed run's start can sit a few milliseconds after the clock when its predecessor started
    // late, so the range starts a margin earlier; the filter keeps only this run's report.
    const from = new Date(Date.parse(run.startedAt) - reportLookupStartMarginMilliseconds).toISOString()
    let next: Record<string, unknown> | undefined
    do {
      const response = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#directoryTeamId = :partition AND #recordKey BETWEEN :from AND :to',
        FilterExpression: '#runId = :runId AND #sequence = :sequence',
        ExpressionAttributeNames: {
          '#directoryTeamId': 'directoryTeamId',
          '#recordKey': 'recordKey',
          '#runId': 'runId',
          '#sequence': 'sequence',
        },
        ExpressionAttributeValues: {
          ':partition': partition,
          ':from': `${prefix}${from}`,
          ':to': `${prefix}${lastReportAt}#~`,
          ':runId': run.runId,
          ':sequence': sequence,
        },
        ConsistentRead: true,
        ExclusiveStartKey: next,
      }))
      const item = response.Items?.[0]
      if (item !== undefined) {
        return parseReport(item, scope)
      }
      next = response.LastEvaluatedKey
    } while (next !== undefined)
    return undefined
  }

  /** @inheritdoc */
  createReportAnswerItems(report: StoredAgentRunReport, answer: AgentRunReportAnswer): AgentRunTransactItem[] {
    if (!isAgentRunQuestionReport(report)) {
      throw new TypeError('createReportAnswerItems requires a blocker or handoff report.')
    }
    const previous = report.answer
    return [{
      Update: {
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(report.directoryId, report.teamId), recordKey: reportRecordKey(report) },
        UpdateExpression: 'SET #answer = :answer',
        ConditionExpression: previous === undefined
          ? 'attribute_exists(#recordKey) AND #commentId = :commentId AND attribute_not_exists(#answer)'
          : 'attribute_exists(#recordKey) AND #commentId = :commentId AND #answer.#commentId = :previousCommentId',
        ExpressionAttributeNames: { '#answer': 'answer', '#recordKey': 'recordKey', '#commentId': 'commentId' },
        ExpressionAttributeValues: {
          ':answer': { ...answer },
          ':commentId': report.commentId,
          ...(previous === undefined ? {} : { ':previousCommentId': previous.commentId }),
        },
      },
    }]
  }

  /** @inheritdoc */
  createReportItems(run: StoredAgentRun, report: StoredAgentRunReport, now: Date): AgentRunTransactItem[] {
    if (
      run.state !== 'active' ||
      report.runId !== run.runId ||
      report.workItemId !== run.workItemId ||
      report.sequence !== run.reportCount + 1 ||
      report.createdAt !== now.toISOString()
    ) {
      throw new TypeError('createReportItems requires the next report of an active run, created at the report time.')
    }
    const partition = createAgentRunPartition(run.directoryId, run.teamId)
    const leaseExpiresAt = calculateLeaseExpiry(now, run.leaseMinutes)
    return [
      {
        Update: {
          TableName: this.#tableName,
          Key: { directoryTeamId: partition, recordKey: runRecordKey(run.runId) },
          UpdateExpression: 'SET #reportCount = :sequence, #lastReportKind = :kind, #lastReportAt = :now, ' +
            '#lastHeartbeatAt = :now, #leaseExpiresAt = :leaseExpiresAt, #activeRunSortKey = :activeRunSortKey',
          // Reports are numbered by the run; a concurrent report or a closed run fails this write, and a
          // heartbeat newer than the report keeps its later lease.
          ConditionExpression: '#state = :active AND #instanceIdHash = :instanceIdHash AND #reportCount = :previous AND #lastHeartbeatAt <= :now',
          ExpressionAttributeNames: {
            '#reportCount': 'reportCount',
            '#lastReportKind': 'lastReportKind',
            '#lastReportAt': 'lastReportAt',
            '#lastHeartbeatAt': 'lastHeartbeatAt',
            '#leaseExpiresAt': 'leaseExpiresAt',
            '#activeRunSortKey': 'activeRunSortKey',
            '#state': 'state',
            '#instanceIdHash': 'instanceIdHash',
          },
          ExpressionAttributeValues: {
            ':sequence': report.sequence,
            ':kind': report.kind,
            ':now': report.createdAt,
            ':leaseExpiresAt': leaseExpiresAt,
            ':activeRunSortKey': `${leaseExpiresAt}#${run.runId}`,
            ':active': 'active',
            ':instanceIdHash': run.instanceIdHash,
            ':previous': run.reportCount,
          },
        },
      },
      this.#claimCheck({
        directoryId: run.directoryId,
        teamId: run.teamId,
        workItemId: run.workItemId,
        instanceIdHash: run.instanceIdHash,
        assigneeUserId: run.assigneeUserId,
        run,
        now,
      }),
      {
        Put: {
          TableName: this.#tableName,
          Item: serializeReport(report),
          ConditionExpression: 'attribute_not_exists(recordKey)',
        },
      },
      ...(report.artifacts.some((artifact) => artifact.type === 'pull-request')
        ? [{
            // A completion Gate commits only while this generation is the one it read (ADR 0146).
            Update: {
              TableName: this.#tableName,
              Key: { directoryTeamId: partition, recordKey: pullRequestReportGenerationRecordKey(run.workItemId) },
              UpdateExpression: 'SET #entityType = :entityType, #workspaceId = :workspaceId, #workItemId = :workItemId ADD #generation :one',
              ExpressionAttributeNames: {
                '#entityType': 'entityType',
                '#workspaceId': 'workspaceId',
                '#workItemId': 'workItemId',
                '#generation': 'generation',
              },
              ExpressionAttributeValues: {
                ':entityType': 'agent-run-pr-reports',
                ':workspaceId': run.directoryId,
                ':workItemId': run.workItemId,
                ':one': 1,
              },
            },
          }]
        : []),
    ]
  }

  /** @inheritdoc */
  async getPullRequestReportGeneration(directoryId: string, teamId: string, workItemId: string): Promise<number> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: pullRequestReportGenerationRecordKey(workItemId) },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (item === undefined) return 0
    if (item.entityType !== 'agent-run-pr-reports' || item.workItemId !== workItemId || item.workspaceId !== directoryId) {
      throw createAgentRunIntegrityError()
    }
    const generation = storedInteger(item, 'generation')
    if (generation < 1) throw createAgentRunIntegrityError()
    return generation
  }

  /** @inheritdoc */
  createPullRequestReportGenerationCheck(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: number,
  ): AgentRunTransactItem {
    const Key = { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: pullRequestReportGenerationRecordKey(workItemId) }
    return generation === 0
      ? {
          ConditionCheck: {
            TableName: this.#tableName,
            Key,
            ConditionExpression: 'attribute_not_exists(#recordKey)',
            ExpressionAttributeNames: { '#recordKey': 'recordKey' },
          },
        }
      : {
          ConditionCheck: {
            TableName: this.#tableName,
            Key,
            ConditionExpression: '#generation = :generation',
            ExpressionAttributeNames: { '#generation': 'generation' },
            ExpressionAttributeValues: { ':generation': generation },
          },
        }
  }

  /** @inheritdoc */
  createStartItems(run: StoredAgentRun, latest?: {
    /** Newest run ID the caller read, or undefined when it read none. */
    runId: string | undefined
  }): AgentRunTransactItem[] {
    const partition = createAgentRunPartition(run.directoryId, run.teamId)
    const latestCondition = latest === undefined
      ? {}
      : latest.runId === undefined
        ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
        : {
            ConditionExpression: '#runId = :latestRunId',
            ExpressionAttributeNames: { '#runId': 'runId' },
            ExpressionAttributeValues: { ':latestRunId': latest.runId },
          }
    return [
      {
        Put: {
          TableName: this.#tableName,
          Item: serializeRun(run),
          ConditionExpression: 'attribute_not_exists(recordKey)',
        },
      },
      {
        Put: {
          TableName: this.#tableName,
          Item: {
            directoryTeamId: partition,
            recordKey: claimRecordKey(run.workItemId),
            entityType: 'agent-run-claim',
            workspaceId: run.directoryId,
            workItemId: run.workItemId,
            runId: run.runId,
            instanceIdHash: run.instanceIdHash,
            assigneeUserId: run.assigneeUserId,
          },
          ConditionExpression: 'attribute_not_exists(recordKey)',
        },
      },
      {
        // Starting again is how a released instance resumes work on this Work Item.
        Delete: {
          TableName: this.#tableName,
          Key: { directoryTeamId: partition, recordKey: revocationRecordKey(run) },
        },
      },
      {
        // The newest run is read strongly from here, so a resume links the run that really came last.
        Put: {
          TableName: this.#tableName,
          Item: {
            directoryTeamId: partition,
            recordKey: latestRunRecordKey(run.workItemId),
            entityType: 'agent-run-latest',
            workspaceId: run.directoryId,
            workItemId: run.workItemId,
            runId: run.runId,
          },
          ...latestCondition,
        },
      },
    ]
  }

  /** @inheritdoc */
  createMutationFenceConditionChecks(input: AgentRunFenceInput): AgentRunTransactItem[] {
    if (!input.run) return [this.#claimCheck(input), this.#notRevokedCheck(input)]
    return [
      {
        ConditionCheck: {
          TableName: this.#tableName,
          Key: { directoryTeamId: createAgentRunPartition(input.directoryId, input.teamId), recordKey: runRecordKey(input.run.runId) },
          ConditionExpression: '#state = :active AND #workItemId = :workItemId AND #instanceIdHash = :instanceIdHash',
          ExpressionAttributeNames: { '#state': 'state', '#workItemId': 'workItemId', '#instanceIdHash': 'instanceIdHash' },
          ExpressionAttributeValues: { ':active': 'active', ':workItemId': input.workItemId, ':instanceIdHash': input.instanceIdHash },
        },
      },
      this.#claimCheck(input),
    ]
  }

  /** @inheritdoc */
  async getDispatch(directoryId: string, teamId: string, dispatchId: string): Promise<StoredAgentDispatch | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: agentDispatchRecordKey(dispatchId) },
      ConsistentRead: true,
    }))
    return response.Item === undefined ? undefined : parseAgentDispatch(response.Item, { directoryId, teamId, dispatchId })
  }

  /** @inheritdoc */
  async getDispatchClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentDispatchClaim | undefined> {
    const response = await this.#client.send(new GetCommand({
      TableName: this.#tableName,
      Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: agentDispatchClaimRecordKey(workItemId) },
      ConsistentRead: true,
    }))
    return response.Item === undefined ? undefined : parseAgentDispatchClaim(response.Item, { directoryId, teamId, workItemId })
  }

  /** @inheritdoc */
  createDispatchItems(dispatch: StoredAgentDispatch): AgentRunTransactItem[] {
    return createAgentDispatchItems(this.#tableName, createAgentRunPartition(dispatch.directoryId, dispatch.teamId), dispatch)
  }

  /** @inheritdoc */
  createDispatchFailureItems(dispatch: StoredAgentDispatch, releaseClaim: boolean): AgentRunTransactItem[] {
    return createAgentDispatchFailureItems(
      this.#tableName, createAgentRunPartition(dispatch.directoryId, dispatch.teamId), dispatch, releaseClaim,
    )
  }

  /** @inheritdoc */
  createDispatchExchangeItems(dispatch: StoredAgentDispatch, now: Date): AgentRunTransactItem[] {
    return createAgentDispatchExchangeItems(this.#tableName, createAgentRunPartition(dispatch.directoryId, dispatch.teamId), dispatch, now)
  }

  /** @inheritdoc */
  createDispatchSentItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[] {
    return createAgentDispatchSentItems(
      this.#tableName, createAgentRunPartition(dispatch.directoryId, dispatch.teamId), dispatch, repository,
    )
  }

  /** @inheritdoc */
  createDispatchRepositoryItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[] {
    return createAgentDispatchRepositoryItems(
      this.#tableName, createAgentRunPartition(dispatch.directoryId, dispatch.teamId), dispatch, repository,
    )
  }

  /** @inheritdoc */
  createClaimAbsentCheck(directoryId: string, teamId: string, workItemId: string): AgentRunTransactItem {
    return {
      ConditionCheck: {
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: claimRecordKey(workItemId) },
        ConditionExpression: 'attribute_not_exists(#recordKey)',
        ExpressionAttributeNames: { '#recordKey': 'recordKey' },
      },
    }
  }

  /** @inheritdoc */
  createSettingsRevisionChecks(
    directoryId: string,
    teamId: string,
    settings: Pick<ResolvedAgentSettings, 'revision' | 'workspaceDefaultsRevision'>,
  ): AgentRunTransactItem[] {
    const teamCheck = this.#createRevisionCheck(
      { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: settingsRecordKey },
      settings.revision,
    )
    if (settings.revision !== 0) return [teamCheck]
    // The Team inherits the Workspace lease, take over, and acceptance criteria values.
    return [
      teamCheck,
      this.#createRevisionCheck(
        { directoryTeamId: createWorkspaceAgentPartition(directoryId), recordKey: workspaceDefaultsRecordKey },
        settings.workspaceDefaultsRevision,
      ),
    ]
  }

  /** @inheritdoc */
  createProjectAgentPolicyRevisionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
    revision: number,
  ): AgentRunTransactItem {
    return this.#createRevisionCheck(
      { directoryTeamId: createAgentRunPartition(directoryId, teamId), recordKey: projectAgentPolicyRecordKey(projectId) },
      revision,
    )
  }

  /**
   * Builds a check that a revisioned row is still at a revision, where `0` means the row is absent.
   * @param key - Row key.
   * @param key.directoryTeamId - Partition key value.
   * @param key.recordKey - Sort key value.
   * @param revision - Revision that was read.
   * @returns ConditionCheck on the row.
   */
  #createRevisionCheck(key: { directoryTeamId: string, recordKey: string }, revision: number): AgentRunTransactItem {
    const conditionCheck = { TableName: this.#tableName, Key: key }
    return {
      ConditionCheck: revision === 0
        ? { ...conditionCheck, ConditionExpression: 'attribute_not_exists(#recordKey)', ExpressionAttributeNames: { '#recordKey': 'recordKey' } }
        : {
            ...conditionCheck,
            ConditionExpression: '#revision = :revision',
            ExpressionAttributeNames: { '#revision': 'revision' },
            ExpressionAttributeValues: { ':revision': revision },
          },
    }
  }

  /** @inheritdoc */
  createCloseItems(run: StoredAgentRun, expectedInstanceIdHash?: string, fenceProgress = false): AgentRunTransactItem[] {
    if (run.state !== 'finished' || !run.outcome || !run.finishedAt || !run.finishedBy) {
      throw new TypeError('createCloseItems requires the finished form of a run.')
    }
    const partition = createAgentRunPartition(run.directoryId, run.teamId)
    const failed = run.outcome === 'failed'
    const finishedIndexKeys = finishedRunIndexKeys({ ...run, outcome: run.outcome, finishedAt: run.finishedAt })
    const conditions = [
      '#state = :active',
      ...(expectedInstanceIdHash === undefined ? [] : ['#instanceIdHash = :instanceIdHash']),
      ...(fenceProgress ? ['#reportCount = :reportCount', '#lastHeartbeatAt = :lastHeartbeatAt'] : []),
    ]
    return [
      {
        Update: {
          TableName: this.#tableName,
          Key: { directoryTeamId: partition, recordKey: runRecordKey(run.runId) },
          // A failed run joins the Triage outbox in the same write, so the worker never misses it.
          UpdateExpression: 'SET #state = :finished, #outcome = :outcome, #finishedAt = :finishedAt, #finishedBy = :finishedBy' +
            ', #finishedRunPartition = :finishedRunPartition, #finishedRunSortKey = :finishedRunSortKey' +
            (failed ? ', #triageIndexPartition = :triageIndexPartition, #triageIndexSortKey = :triageIndexSortKey' : '') +
            ' REMOVE #activeRunPartition, #activeRunSortKey, #lastHeartbeatRequestAt',
          ConditionExpression: conditions.join(' AND '),
          ExpressionAttributeNames: {
            '#state': 'state',
            ...(expectedInstanceIdHash === undefined ? {} : { '#instanceIdHash': 'instanceIdHash' }),
            ...(fenceProgress ? { '#reportCount': 'reportCount', '#lastHeartbeatAt': 'lastHeartbeatAt' } : {}),
            '#outcome': 'outcome',
            '#finishedAt': 'finishedAt',
            '#finishedBy': 'finishedBy',
            '#activeRunPartition': 'activeRunPartition',
            '#activeRunSortKey': 'activeRunSortKey',
            '#lastHeartbeatRequestAt': 'lastHeartbeatRequestAt',
            '#finishedRunPartition': 'finishedRunPartition',
            '#finishedRunSortKey': 'finishedRunSortKey',
            ...(failed ? { '#triageIndexPartition': 'triageIndexPartition', '#triageIndexSortKey': 'triageIndexSortKey' } : {}),
          },
          ExpressionAttributeValues: {
            ':finished': 'finished',
            ...(failed
              ? { ':triageIndexPartition': triageFailedRunPartition, ':triageIndexSortKey': `${run.finishedAt}#${partition}#${run.runId}` }
              : {}),
            ':outcome': run.outcome,
            ':finishedAt': run.finishedAt,
            ':finishedBy': run.finishedBy,
            ':finishedRunPartition': finishedIndexKeys.finishedRunPartition,
            ':finishedRunSortKey': finishedIndexKeys.finishedRunSortKey,
            ':active': 'active',
            ...(expectedInstanceIdHash === undefined ? {} : { ':instanceIdHash': expectedInstanceIdHash }),
            ...(fenceProgress ? { ':reportCount': run.reportCount, ':lastHeartbeatAt': run.lastHeartbeatAt } : {}),
          },
        },
      },
      {
        Delete: {
          TableName: this.#tableName,
          Key: { directoryTeamId: partition, recordKey: claimRecordKey(run.workItemId) },
          ConditionExpression: '#runId = :runId',
          ExpressionAttributeNames: { '#runId': 'runId' },
          ExpressionAttributeValues: { ':runId': run.runId },
        },
      },
      ...(run.outcome === 'released' || run.outcome === 'superseded'
        ? [{
            Put: {
              TableName: this.#tableName,
              Item: {
                directoryTeamId: partition,
                recordKey: revocationRecordKey(run),
                entityType: 'agent-run-revocation',
                workspaceId: run.directoryId,
                workItemId: run.workItemId,
                assigneeUserId: run.assigneeUserId,
                instanceIdHash: run.instanceIdHash,
                runId: run.runId,
                revokedAt: run.finishedAt,
              },
            },
          }]
        : []),
    ]
  }

  /** @inheritdoc */
  createTakeOverItems(superseded: StoredAgentRun, successor: StoredAgentRun): AgentRunTransactItem[] {
    if (
      superseded.outcome !== 'superseded' ||
      successor.state !== 'active' ||
      successor.workItemId !== superseded.workItemId ||
      successor.instanceIdHash === superseded.instanceIdHash
    ) {
      throw new TypeError('createTakeOverItems requires a superseded run and an active successor of another instance.')
    }
    const [closeUpdate, , revocationPut] = this.createCloseItems(superseded, superseded.instanceIdHash)
    const [runPut, claimPut, revocationDelete, latestPut] = this.createStartItems(successor)
    if (!closeUpdate?.Update || !revocationPut || !runPut || !claimPut?.Put || !revocationDelete || !latestPut) {
      throw new TypeError('The close and start builders returned unexpected items.')
    }
    return [
      {
        Update: {
          ...closeUpdate.Update,
          // A heartbeat that renews the lease first wins; only a stalled run can be taken over. The lease is
          // compared with the time of the take over, which the successor's first heartbeat records; its start
          // time may be moved later to keep the history in order.
          ConditionExpression: `${closeUpdate.Update.ConditionExpression} AND #leaseExpiresAt < :takenOverAt`,
          ExpressionAttributeNames: { ...closeUpdate.Update.ExpressionAttributeNames, '#leaseExpiresAt': 'leaseExpiresAt' },
          ExpressionAttributeValues: { ...closeUpdate.Update.ExpressionAttributeValues, ':takenOverAt': successor.lastHeartbeatAt },
        },
      },
      {
        // The claim is replaced in place; a delete and a put of the same row cannot share a transaction.
        // Only a claim whose whole holder is the superseded run may be replaced.
        Put: {
          ...claimPut.Put,
          ConditionExpression: '#runId = :supersededRunId AND #instanceIdHash = :supersededInstanceIdHash AND #assigneeUserId = :supersededAssigneeUserId',
          ExpressionAttributeNames: { '#runId': 'runId', '#instanceIdHash': 'instanceIdHash', '#assigneeUserId': 'assigneeUserId' },
          ExpressionAttributeValues: {
            ':supersededRunId': superseded.runId,
            ':supersededInstanceIdHash': superseded.instanceIdHash,
            ':supersededAssigneeUserId': superseded.assigneeUserId,
          },
        },
      },
      revocationPut,
      runPut,
      revocationDelete,
      latestPut,
    ]
  }

  /** @inheritdoc */
  async commit(items: readonly AgentRunTransactItem[], fenceItemCount: number): Promise<void> {
    try {
      await this.#client.send(new TransactWriteCommand({ TransactItems: [...items] }))
    } catch (error) {
      if (isLeadingConditionalFailure(error, fenceItemCount)) throw createAgentRunNotActiveError()
      if (isAwsNamedError(error, 'TransactionCanceledException')) throw createAgentRunCommitConflictError()
      throw error
    }
  }

  /** @inheritdoc */
  async heartbeat(
    run: StoredAgentRun,
    instanceIdHash: string,
    now: Date,
    conditionChecks: readonly AgentRunTransactItem[] = [],
  ): Promise<StoredAgentRun> {
    const leaseExpiresAt = calculateLeaseExpiry(now, run.leaseMinutes)
    const threshold = new Date(now.getTime() - AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS * 1_000).toISOString()
    const partition = createAgentRunPartition(run.directoryId, run.teamId)
    try {
      await this.#client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.#tableName,
              Key: { directoryTeamId: partition, recordKey: runRecordKey(run.runId) },
              UpdateExpression: 'SET #lastHeartbeatAt = :now, #lastHeartbeatRequestAt = :now, #leaseExpiresAt = :leaseExpiresAt, #activeRunSortKey = :activeRunSortKey',
              ConditionExpression: '#state = :active AND #instanceIdHash = :instanceIdHash AND #lastHeartbeatAt < :now AND ' +
                '(attribute_not_exists(#lastHeartbeatRequestAt) OR #lastHeartbeatRequestAt <= :threshold)',
              ExpressionAttributeNames: {
                '#lastHeartbeatAt': 'lastHeartbeatAt',
                '#lastHeartbeatRequestAt': 'lastHeartbeatRequestAt',
                '#leaseExpiresAt': 'leaseExpiresAt',
                '#activeRunSortKey': 'activeRunSortKey',
                '#state': 'state',
                '#instanceIdHash': 'instanceIdHash',
              },
              ExpressionAttributeValues: {
                ':now': now.toISOString(),
                ':leaseExpiresAt': leaseExpiresAt,
                ':activeRunSortKey': `${leaseExpiresAt}#${run.runId}`,
                ':active': 'active',
                ':threshold': threshold,
                ':instanceIdHash': instanceIdHash,
              },
            },
          },
          {
            // An active run that no longer holds its claim is inconsistent and must not stay alive.
            ConditionCheck: {
              TableName: this.#tableName,
              Key: { directoryTeamId: partition, recordKey: claimRecordKey(run.workItemId) },
              ConditionExpression: '#runId = :runId AND #instanceIdHash = :instanceIdHash',
              ExpressionAttributeNames: { '#runId': 'runId', '#instanceIdHash': 'instanceIdHash' },
              ExpressionAttributeValues: { ':runId': run.runId, ':instanceIdHash': instanceIdHash },
            },
          },
          ...conditionChecks,
        ],
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'TransactionCanceledException')) throw error
      if (!isLeadingConditionalFailure(error, 2)) throw createAgentRunCommitConflictError()
      const current = await this.getRun(run.directoryId, run.teamId, run.runId)
      if (!current || current.state !== 'active' || current.instanceIdHash !== instanceIdHash) throw createAgentRunNotActiveError()
      const claim = await this.getClaim(run.directoryId, run.teamId, run.workItemId)
      if (claim?.runId !== run.runId || claim.instanceIdHash !== instanceIdHash) throw createAgentRunIntegrityError()
      const nextAllowedAt = current.lastHeartbeatRequestAt === undefined
        ? 0
        : Date.parse(current.lastHeartbeatRequestAt) + AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS * 1_000
      // Outside the rate window, only a newer lease renewal (a fenced mutation) can have failed the condition.
      if (nextAllowedAt <= now.getTime()) return current
      const retryAfterSeconds = Math.max(1, Math.ceil((nextAllowedAt - now.getTime()) / 1_000))
      throw new AgentRunError('rate_limited', `Send at most one heartbeat every ${AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS} seconds per run.`, { retryAfterSeconds })
    }
    return {
      ...run,
      lastHeartbeatAt: now.toISOString(),
      lastHeartbeatRequestAt: now.toISOString(),
      leaseExpiresAt,
    }
  }

  /** @inheritdoc */
  async extendLeaseAfterMutation(run: StoredAgentRun, now: Date): Promise<void> {
    const leaseExpiresAt = calculateLeaseExpiry(now, run.leaseMinutes)
    try {
      await this.#client.send(new UpdateCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: createAgentRunPartition(run.directoryId, run.teamId), recordKey: runRecordKey(run.runId) },
        UpdateExpression: 'SET #lastHeartbeatAt = :now, #leaseExpiresAt = :leaseExpiresAt, #activeRunSortKey = :activeRunSortKey',
        ConditionExpression: '#state = :active AND #lastHeartbeatAt < :now',
        ExpressionAttributeNames: {
          '#lastHeartbeatAt': 'lastHeartbeatAt',
          '#leaseExpiresAt': 'leaseExpiresAt',
          '#activeRunSortKey': 'activeRunSortKey',
          '#state': 'state',
        },
        ExpressionAttributeValues: {
          ':now': now.toISOString(),
          ':leaseExpiresAt': leaseExpiresAt,
          ':activeRunSortKey': `${leaseExpiresAt}#${run.runId}`,
          ':active': 'active',
        },
      }))
    } catch (error) {
      // The mutation already committed under the run fence; a run released since then keeps its state.
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /**
   * Builds the claim condition for a fenced mutation.
   *
   * @param input - Fence input.
   * @returns ConditionCheck on the claim row.
   */
  #claimCheck(input: AgentRunFenceInput): AgentRunTransactItem {
    const key = { directoryTeamId: createAgentRunPartition(input.directoryId, input.teamId), recordKey: claimRecordKey(input.workItemId) }
    return input.run
      ? {
          ConditionCheck: {
            TableName: this.#tableName,
            Key: key,
            ConditionExpression: '#runId = :runId AND #instanceIdHash = :instanceIdHash',
            ExpressionAttributeNames: { '#runId': 'runId', '#instanceIdHash': 'instanceIdHash' },
            ExpressionAttributeValues: { ':runId': input.run.runId, ':instanceIdHash': input.instanceIdHash },
          },
        }
      : {
          ConditionCheck: {
            TableName: this.#tableName,
            Key: key,
            ConditionExpression: 'attribute_not_exists(#recordKey) OR (#instanceIdHash = :instanceIdHash AND #assigneeUserId = :assigneeUserId)',
            ExpressionAttributeNames: { '#recordKey': 'recordKey', '#instanceIdHash': 'instanceIdHash', '#assigneeUserId': 'assigneeUserId' },
            ExpressionAttributeValues: { ':instanceIdHash': input.instanceIdHash, ':assigneeUserId': input.assigneeUserId },
          },
        }
  }

  /**
   * Builds the check that rejects an instance whose run on the Work Item a person released or
   * another instance took over. It reads committed state, unlike the run index.
   *
   * @param input - Fence input.
   * @returns ConditionCheck that no revocation exists for the caller's member and instance.
   */
  #notRevokedCheck(input: AgentRunFenceInput): AgentRunTransactItem {
    return {
      ConditionCheck: {
        TableName: this.#tableName,
        Key: {
          directoryTeamId: createAgentRunPartition(input.directoryId, input.teamId),
          recordKey: revocationRecordKey({
            workItemId: input.workItemId,
            assigneeUserId: input.assigneeUserId,
            instanceIdHash: input.instanceIdHash,
          }),
        },
        ConditionExpression: 'attribute_not_exists(#recordKey)',
        ExpressionAttributeNames: { '#recordKey': 'recordKey' },
      },
    }
  }

  /**
   * Builds a page from query results.
   *
   * @param runs - Parsed runs.
   * @param lastEvaluatedKey - Continuation key.
   * @returns Page.
   */
  #page(runs: StoredAgentRun[], lastEvaluatedKey: Record<string, unknown> | undefined): AgentRunPage {
    const nextCursor = encodeCursor(lastEvaluatedKey)
    return { runs, ...(nextCursor === undefined ? {} : { nextCursor }) }
  }
}
