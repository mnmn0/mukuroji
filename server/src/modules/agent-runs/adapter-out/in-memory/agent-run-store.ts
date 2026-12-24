import {
  AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS,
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
  isClaimHeldBy,
  type StoredAgentRun,
  type AgentRunRevocation,
  type StoredAgentRunClaim,
  type ResolvedAgentSettings,
  type ValidatedAgentSettingsUpdate,
  type ValidatedWorkspaceAgentDefaultsUpdate,
} from '../../domain/agent-run'
import type { StoredAgentRunReport } from '../../domain/agent-run-report'
import type { StoredAgentDispatch, StoredAgentDispatchClaim } from '../../domain/agent-dispatch'
import {
  isSameWorkItemCostLimitSave,
  WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS,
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
} from '../../domain/agent-run-error'
import {
  DynamoDbAgentRunStore,
  isSameSettingsSave,
  isSameWorkspaceDefaultsSave,
  type AgentRunFenceInput,
  type AgentRunFinishedGroup,
  type AgentRunFinishedPage,
  type AgentRunPage,
  type AgentRunReportPage,
  type AgentSettingsReceipt,
  type AgentRunStore,
  type AgentRunTransactItem,
  type AgentRunTriageOutboxEntry,
  type AgentRunStallPosition,
  type AgentRunTriageStore,
  type AgentRunTriageTeam,
  type AgentRunTriageTeamPage,
  type ListWorkItemReportsOptions,
} from '../dynamodb/agent-run-store'

/** In-memory state of one store. */
type InMemoryAgentRunState = {
  /** Runs by `<directoryId>|<teamId>|<runId>`. */
  runs: Map<string, StoredAgentRun>
  /** Claims by `<directoryId>|<teamId>|<workItemId>`. */
  claims: Map<string, StoredAgentRunClaim>
  /** Newest run ID by `<directoryId>|<teamId>|<workItemId>`. */
  latestRuns: Map<string, string>
  /** Revoked instances by `<directoryId>|<teamId>|<workItemId>|<assigneeUserId>|<instanceIdHash>`. */
  revocations: Set<string>
  /** Settings by `<directoryId>|<teamId>`. */
  settings: Map<string, AgentSettings>
  /** Project agent runtime policies by `<directoryId>|<teamId>|<projectId>`. */
  projectAgentPolicies: Map<string, ProjectAgentPolicy>
  /** Work Item AI cost limit rows by `<directoryId>|<teamId>|<workItemId>`. */
  workItemCostLimits: Map<string, WorkItemAgentCostLimit>
  /** Progress of the Work Item AI cost reads by `<directoryId>|<teamId>|<workItemId>`. */
  workItemCostReads: Map<string, WorkItemAgentCostReadProgress>
  /** Workspace agent defaults by `<directoryId>`. */
  workspaceDefaults: Map<string, WorkspaceAgentDefaults>
  /** Structured reports by `<directoryId>|<teamId>|<runId>|<sequence>`. */
  reports: Map<string, StoredAgentRunReport>
  /** Count of reports naming a pull request by `<directoryId>|<teamId>|<workItemId>`. */
  pullRequestReportGenerations: Map<string, number>
  /** Failed runs waiting to be filed to Triage, by `<directoryId>|<teamId>|<runId>`. */
  triageOutbox: Set<string>
  /** Outbox order of failed runs whose filing failed, by `<directoryId>|<teamId>|<runId>`. */
  triageOutboxDeferrals: Map<string, string>
  /** Stall sweep watermarks by `<directoryId>|<teamId>`. */
  stallWatermarks: Map<string, string>
  /** Stall sweep resume positions by `<directoryId>|<teamId>`. */
  stallResumes: Map<string, string>
  /** Team the next stall sweep resumes from. */
  triageSweepResumeTeam?: AgentRunTriageTeam
  /** Dispatches to GitHub Actions agents by `<directoryId>|<teamId>|<dispatchId>` (ADR 0147). */
  dispatches: Map<string, StoredAgentDispatch>
  /** Dispatch claims by `<directoryId>|<teamId>|<workItemId>`. */
  dispatchClaims: Map<string, StoredAgentDispatchClaim>
}

/** Condition and effect of one transaction item, evaluated against in-memory state. */
type InMemoryEffect = {
  /**
   * Checks the item's condition.
   * @param state - Current state.
   * @returns True when the condition holds.
   */
  check(state: InMemoryAgentRunState): boolean
  /**
   * Applies the item's write.
   * @param state - State to mutate.
   */
  apply(state: InMemoryAgentRunState): void
}

/** Transaction cancellation shaped like the DynamoDB error the real store classifies. */
export class InMemoryTransactionCanceledError extends Error {
  /** Per-item cancellation reasons in transaction order. */
  readonly CancellationReasons: { Code: string }[]

  /**
   * Creates the error.
   * @param reasons - Per-item reasons.
   */
  constructor(reasons: { Code: string }[]) {
    super('Transaction cancelled.')
    this.name = 'TransactionCanceledException'
    this.CancellationReasons = reasons
  }
}

/**
 * Builds a run map key.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param id - Run or Work Item ID.
 * @returns Map key.
 */
function key(directoryId: string, teamId: string, id: string): string {
  return `${directoryId}|${teamId}|${id}`
}

/**
 * Builds a revocation set key.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param revocation - Work Item, member, and instance hash.
 * @returns Set key.
 */
function revocationKey(directoryId: string, teamId: string, revocation: AgentRunRevocation): string {
  return `${directoryId}|${teamId}|${revocation.workItemId}|${revocation.assigneeUserId}|${revocation.instanceIdHash}`
}

/**
 * Agent Run store for tests and local composition without DynamoDB. It produces the same
 * transaction items as the DynamoDB store and evaluates their conditions in memory, so code that
 * commits Agent Run items with another writer can call {@link InMemoryAgentRunStore.applyTransactItems}.
 */
export class InMemoryAgentRunStore implements AgentRunStore, AgentRunTriageStore {
  /** Current state. */
  readonly state: InMemoryAgentRunState = {
    runs: new Map(), claims: new Map(), latestRuns: new Map(), revocations: new Set(), settings: new Map(), workspaceDefaults: new Map(), reports: new Map(),
    pullRequestReportGenerations: new Map(), triageOutbox: new Set(), triageOutboxDeferrals: new Map(), stallWatermarks: new Map(), stallResumes: new Map(), projectAgentPolicies: new Map(),
    workItemCostLimits: new Map(), workItemCostReads: new Map(),
    dispatches: new Map(), dispatchClaims: new Map(),
  }
  /** Builder that produces DynamoDB-shaped items. */
  readonly #builder = new DynamoDbAgentRunStore({
    send: async () => {
      throw new Error('The in-memory Agent Run store does not send DynamoDB commands.')
    },
  }, 'in-memory-agent-runs')
  /** Effects of the items this store produced. */
  readonly #effects = new WeakMap<AgentRunTransactItem, InMemoryEffect>()
  /** Receipt of each committed settings save key: the settings it produced and whether it omitted the limit, by Team and key. */
  readonly #settingsReceipts = new Map<string, AgentSettingsReceipt>()
  /** Workspace defaults each committed save key produced, by Workspace and key. */
  readonly #workspaceDefaultsReceipts = new Map<string, WorkspaceAgentDefaults>()
  /** Project agent policy each committed save key produced, by Team and key. */
  readonly #projectAgentPolicyReceipts = new Map<string, ProjectAgentPolicy>()
  /** Work Item AI cost limit save each committed save key produced, by Team and key. */
  readonly #workItemCostLimitReceipts = new Map<string, WorkItemAgentCostLimitSave>()

  /**
   * Seeds a run as the Work Item's newest run and, for an active run, its claim.
   * @param run - Run to store.
   */
  seed(run: StoredAgentRun): void {
    this.state.runs.set(key(run.directoryId, run.teamId, run.runId), structuredClone(run))
    this.state.latestRuns.set(key(run.directoryId, run.teamId, run.workItemId), run.runId)
    if (run.outcome === 'released' || run.outcome === 'superseded') {
      this.state.revocations.add(revocationKey(run.directoryId, run.teamId, run))
    }
    if (run.state === 'active') {
      this.state.claims.set(key(run.directoryId, run.teamId, run.workItemId), {
        workItemId: run.workItemId,
        runId: run.runId,
        instanceIdHash: run.instanceIdHash,
        assigneeUserId: run.assigneeUserId,
      })
    }
  }

  /** @inheritdoc */
  async getRun(directoryId: string, teamId: string, runId: string, signal?: AbortSignal): Promise<StoredAgentRun | undefined> {
    // Like the DynamoDB store, a read the caller's deadline stopped reports the signal's own reason.
    signal?.throwIfAborted()
    const run = this.state.runs.get(key(directoryId, teamId, runId))
    return run ? structuredClone(run) : undefined
  }

  /** @inheritdoc */
  async getClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentRunClaim | undefined> {
    const claim = this.state.claims.get(key(directoryId, teamId, workItemId))
    return claim ? { ...claim } : undefined
  }

  /** @inheritdoc */
  async getLatestRunId(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    return this.state.latestRuns.get(key(directoryId, teamId, workItemId))
  }

  /** @inheritdoc */
  async isInstanceRevoked(directoryId: string, teamId: string, revocation: AgentRunRevocation): Promise<boolean> {
    return this.state.revocations.has(revocationKey(directoryId, teamId, revocation))
  }

  /** @inheritdoc */
  async getSettings(directoryId: string, teamId: string): Promise<ResolvedAgentSettings> {
    const settings = this.state.settings.get(`${directoryId}|${teamId}`) ?? createDefaultAgentSettings(teamId)
    return structuredClone(applyWorkspaceAgentDefaults(settings, await this.getWorkspaceAgentDefaults(directoryId)))
  }

  /** @inheritdoc */
  async getWorkspaceAgentDefaults(directoryId: string): Promise<WorkspaceAgentDefaults> {
    return structuredClone(this.state.workspaceDefaults.get(directoryId) ?? createDefaultWorkspaceAgentDefaults())
  }

  /** @inheritdoc */
  async saveWorkspaceAgentDefaults(
    directoryId: string,
    update: ValidatedWorkspaceAgentDefaultsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
  ): Promise<WorkspaceAgentDefaults> {
    const receiptKey = `${directoryId}|${mutationKey}`
    const receipt = this.#workspaceDefaultsReceipts.get(receiptKey)
    if (receipt) {
      if (isSameWorkspaceDefaultsSave(receipt, update)) return structuredClone(receipt)
      throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different defaults save.')
    }
    // No await between the receipt and revision checks and the write, so concurrent saves see each other.
    const currentRevision = this.state.workspaceDefaults.get(directoryId)?.revision ?? 0
    if (currentRevision !== update.expectedRevision) {
      throw new AgentRunError('conflict', 'Workspace agent defaults changed. Reload them before saving.', {
        pointer: '/expectedRevision',
      })
    }
    const defaults = createSavedWorkspaceAgentDefaults(update, actorMemberKey, now)
    this.state.workspaceDefaults.set(directoryId, defaults)
    this.#workspaceDefaultsReceipts.set(receiptKey, defaults)
    return structuredClone(defaults)
  }

  /** @inheritdoc */
  async saveSettings(
    directoryId: string,
    teamId: string,
    update: ValidatedAgentSettingsUpdate,
    actorMemberKey: string,
    now: Date,
    mutationKey: string,
  ): Promise<AgentSettings> {
    const settingsKey = `${directoryId}|${teamId}`
    const receiptKey = `${settingsKey}|${mutationKey}`
    const receipt = this.#settingsReceipts.get(receiptKey)
    if (receipt) {
      if (isSameSettingsSave(receipt, update)) return structuredClone(receipt.settings)
      throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different settings save.')
    }
    // No await between the receipt and revision checks and the write, so concurrent saves see each
    // other, as the conditional update of the DynamoDB store does. The Workspace defaults the resolved
    // settings apply do not change the revision, so the saved row's own revision decides.
    const currentRevision = this.state.settings.get(settingsKey)?.revision ?? 0
    if (currentRevision !== update.expectedRevision) {
      throw new AgentRunError('conflict', 'Agent settings changed. Reload them before saving.', { pointer: '/expectedRevision' })
    }
    const settings = createSavedAgentSettings(teamId, update, actorMemberKey, now)
    this.state.settings.set(settingsKey, settings)
    this.#settingsReceipts.set(receiptKey, { settings, workItemCostLimitKept: update.keptWorkItemCostLimit === true })
    return structuredClone(settings)
  }

  /** @inheritdoc */
  async getProjectAgentPolicy(directoryId: string, teamId: string, projectId: string): Promise<ProjectAgentPolicy> {
    const policy = this.state.projectAgentPolicies.get(key(directoryId, teamId, projectId))
    return structuredClone(policy ?? createDefaultProjectAgentPolicy(teamId, projectId))
  }

  /** @inheritdoc */
  async listProjectAgentPolicies(directoryId: string, teamId: string): Promise<ProjectAgentPolicy[]> {
    const prefix = `${key(directoryId, teamId, '')}`
    return [...this.state.projectAgentPolicies.entries()]
      .filter(([policyKey]) => policyKey.startsWith(prefix))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, policy]) => structuredClone(policy))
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
  ): Promise<ProjectAgentPolicy> {
    const receiptKey = `${directoryId}|${teamId}|${mutationKey}`
    const receipt = this.#projectAgentPolicyReceipts.get(receiptKey)
    if (receipt) {
      if (receipt.projectId === projectId && isSameProjectAgentPolicySave(receipt, update)) return structuredClone(receipt)
      throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different Project agent policy save.')
    }
    // No await between the receipt and revision checks and the write, so concurrent saves see each other.
    const policyKey = key(directoryId, teamId, projectId)
    const currentRevision = this.state.projectAgentPolicies.get(policyKey)?.revision ?? 0
    if (currentRevision !== update.expectedRevision) {
      throw new AgentRunError('conflict', 'The Project agent policy changed. Reload it before saving.', {
        pointer: '/expectedRevision',
      })
    }
    const policy = createSavedProjectAgentPolicy(teamId, projectId, update, actorMemberKey, now)
    this.state.projectAgentPolicies.set(policyKey, policy)
    this.#projectAgentPolicyReceipts.set(receiptKey, policy)
    return structuredClone(policy)
  }

  /** @inheritdoc */
  async getWorkItemCostLimit(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostLimit | undefined> {
    signal?.throwIfAborted()
    const row = this.state.workItemCostLimits.get(key(directoryId, teamId, workItemId))
    return row ? structuredClone(row) : undefined
  }

  /** @inheritdoc */
  async listWorkItemCostLimits(directoryId: string, teamId: string): Promise<WorkItemAgentCostLimit[]> {
    const prefix = key(directoryId, teamId, '')
    return [...this.state.workItemCostLimits.entries()]
      .filter(([rowKey]) => rowKey.startsWith(prefix))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, row]) => structuredClone(row))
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
    // The check on the canonical Work Item row is evaluated by its own table's writer; this store holds
    // no Work Items, so it accepts the item unchanged, as the condition checks of a run commit are
    // accepted. The announcement of a new mark writes to the audit table, which this store does not hold
    // either. A test that needs the generation to fail its check replaces this method.
    void workItemGenerationCheck
    void extraItems
    if (activeRunIds.length > WORK_ITEM_AGENT_COST_MARK_MAX_ACTIVE_RUN_CHECKS) {
      throw new RangeError('More runs are fenced with a Work Item AI cost mark than one transaction holds.')
    }
    // The run rows are this store's own, so the checks the DynamoDB store commits with the mark are
    // evaluated here. They are read before the row's own condition, as the real store's classification
    // reports a run that is no longer active ahead of a row another writer holds.
    if (activeRunIds.some((runId) => this.state.runs.get(key(directoryId, teamId, runId))?.state !== 'active')) {
      return 'active-run-not-confirmed'
    }
    const rowKey = key(directoryId, teamId, workItemId)
    const current = this.state.workItemCostLimits.get(rowKey)
    // Like the conditional update of the DynamoDB store, the mark is a compare-and-set on the generation
    // the caller read: a check that read no mark of its own generation marks the row while it still has
    // none or still carries a lower mark of that generation, and any other generation read is replaced.
    // The order of the two creation times is never read, so a successor whose creation time sorts lower
    // marks all the same. A check that read no mark takes the same rule as one that read its own, so that
    // two checks of one generation which both read no mark leave the higher limit's mark, not the lower.
    if (expectedGeneration === undefined || isSameWorkItemGeneration(expectedGeneration, generation)) {
      if (
        current?.reachedLimitMicroUsd !== undefined &&
        (current.workItemGeneration === undefined ||
          !isSameWorkItemGeneration(current.workItemGeneration, generation) ||
          current.reachedLimitMicroUsd >= limitMicroUsd)
      ) return 'rejected'
    } else if (
      current?.workItemGeneration === undefined ||
      // A concurrent check that read the same predecessor and found a lower limit reached may have
      // replaced the mark already, so this generation's own lower mark is raised here too, exactly as the
      // DynamoDB store's condition allows; any other generation and an equal or higher own mark are kept.
      !(isSameWorkItemGeneration(current.workItemGeneration, expectedGeneration) ||
        (isSameWorkItemGeneration(current.workItemGeneration, generation) &&
          current.reachedLimitMicroUsd !== undefined && current.reachedLimitMicroUsd < limitMicroUsd))
    ) {
      return 'rejected'
    }
    const { projectId: _previousProjectId, announcementPending: _previouslyPending, ...row } =
      current ?? { teamId, workItemId, revision: 0 }
    this.state.workItemCostLimits.set(rowKey, {
      ...row, reachedLimitMicroUsd: limitMicroUsd, reachedAt: now.toISOString(), workItemGeneration: { ...generation },
      ...(projectId === undefined ? {} : { projectId }),
      // Like the DynamoDB store's update, the flag belongs to the mark the row carries: a mark that owes
      // its announcement records that it does, and one that owes nothing drops what an earlier mark owed.
      ...(announcementPending ? { announcementPending: true } : {}),
    })
    return 'written'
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
    // The check on the canonical Work Item row is evaluated by its own table's writer, and the event the
    // announcement carries is written to the audit table, neither of which this store holds. A test that
    // needs either to fail replaces this method, as it does for the mark.
    void workItemGenerationCheck
    void extraItems
    const rowKey = key(directoryId, teamId, workItemId)
    const current = this.state.workItemCostLimits.get(rowKey)
    // Like the conditional update of the DynamoDB store, the row must still owe the announcement of this
    // very mark, so exactly one caller clears it and writes the notification with it.
    if (
      current?.announcementPending !== true ||
      current.reachedLimitMicroUsd !== reachedLimitMicroUsd ||
      current.reachedAt !== reachedAt ||
      current.workItemGeneration === undefined ||
      !isSameWorkItemGeneration(current.workItemGeneration, generation)
    ) return 'rejected'
    const { announcementPending: _pending, ...row } = current
    this.state.workItemCostLimits.set(rowKey, row)
    return 'written'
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
    const rowKey = key(directoryId, teamId, workItemId)
    const receiptKey = `${directoryId}|${teamId}|${mutationKey}`
    const receipt = this.#workItemCostLimitReceipts.get(receiptKey)
    if (receipt) {
      if (!isSameWorkItemCostLimitSave(receipt, workItemId, update)) {
        throw new AgentRunError('conflict', 'This Idempotency-Key was already used for a different Work Item AI cost limit save.')
      }
      const current = this.state.workItemCostLimits.get(rowKey)
      if (current === undefined) throw createAgentRunIntegrityError()
      return structuredClone(current)
    }
    // No await between the receipt and revision checks and the write, so concurrent saves see each other.
    const { limitMicroUsd: _previousLimit, ...current } = this.state.workItemCostLimits.get(rowKey) ?? { teamId, workItemId, revision: 0 }
    if (current.revision !== update.expectedRevision) {
      throw new AgentRunError('conflict', 'The Work Item AI cost limit changed. Reload it before saving.', {
        pointer: '/expectedRevision',
      })
    }
    // The checks this store registered, such as the Team Agent settings revision a saved limit was read
    // against, are evaluated like the items of the DynamoDB store's transaction. They are read after the
    // row's own revision, as the real store reports a stale revision ahead of them. Items from other
    // writers, the Work Item row's check and the audit write among them, are accepted unchanged.
    if (extraItems.some((item) => !this.#holdsRegisteredCheck(item))) {
      throw new AgentRunError(
        'conflict',
        'Your access to this Work Item, the Work Item itself, or the Team AI cost limit changed during the save. Reload it and try again.',
      )
    }
    // Like the DynamoDB store, only the manager's fields change, so the mark is kept.
    const saved: WorkItemAgentCostLimit = {
      ...current,
      revision: update.expectedRevision + 1,
      ...(update.limitMicroUsd === null ? {} : { limitMicroUsd: update.limitMicroUsd }),
      updatedAt: now.toISOString(),
      updatedBy: actorMemberKey,
    }
    this.state.workItemCostLimits.set(rowKey, saved)
    this.#workItemCostLimitReceipts.set(receiptKey, {
      workItemId,
      workItemGeneration: structuredClone(update.expectedWorkItemGeneration),
      revision: saved.revision,
      ...(saved.limitMicroUsd === undefined ? {} : { limitMicroUsd: saved.limitMicroUsd }),
    })
    return structuredClone(saved)
  }

  /** @inheritdoc */
  async getWorkItemCostLimitReceipt(
    directoryId: string,
    teamId: string,
    mutationKey: string,
  ): Promise<WorkItemAgentCostLimitSave | undefined> {
    const receipt = this.#workItemCostLimitReceipts.get(`${directoryId}|${teamId}|${mutationKey}`)
    return receipt ? structuredClone(receipt) : undefined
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
    const rowKey = key(directoryId, teamId, workItemId)
    const current = this.state.workItemCostLimits.get(rowKey)
    // Like the conditional update of the DynamoDB store, the mark, its Work Item generation, and the
    // recorded Project must still be the ones the caller read, so a late write cannot undo the Project a
    // later check recorded, nor touch the mark of a Work Item created under the same ID.
    if (
      current?.reachedLimitMicroUsd !== reachedLimitMicroUsd ||
      current.workItemGeneration === undefined ||
      !isSameWorkItemGeneration(current.workItemGeneration, generation) ||
      current.projectId !== expectedProjectId
    ) return
    const { projectId: _previousProjectId, ...row } = current
    this.state.workItemCostLimits.set(rowKey, { ...row, ...(projectId === undefined ? {} : { projectId }) })
  }

  /** @inheritdoc */
  async getWorkItemCostReadProgress(directoryId: string, teamId: string, workItemId: string, signal?: AbortSignal): Promise<WorkItemAgentCostReadProgress | undefined> {
    signal?.throwIfAborted()
    const progress = this.state.workItemCostReads.get(key(directoryId, teamId, workItemId))
    return progress ? structuredClone(progress) : undefined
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
    // As in {@link markWorkItemCostLimitReached}, the check on the canonical Work Item row belongs to a
    // table this store does not hold, so it is accepted unchanged; the save time is only recorded by the
    // stored row, which this store does not keep.
    void now
    void workItemGenerationCheck
    const rowKey = key(directoryId, teamId, workItemId)
    // Like the conditional update of the DynamoDB store, only a save from the stored revision lands,
    // which is also what keeps a late save of an earlier Work Item generation from replacing this one.
    if ((this.state.workItemCostReads.get(rowKey)?.revision ?? 0) !== expectedRevision) return 'rejected'
    this.state.workItemCostReads.set(rowKey, {
      revision: expectedRevision + 1, workItemGeneration: { ...generation }, runs: structuredClone([...runs]),
    })
    return 'written'
  }

  /** @inheritdoc */
  async listTriageTeams(cursor: string | undefined, limit: number, from?: AgentRunTriageTeam): Promise<AgentRunTriageTeamPage> {
    const fromKey = cursor === undefined && from !== undefined ? `${from.directoryId}|${from.teamId}` : undefined
    const teams = [...this.state.settings.entries()]
      .filter(([, settings]) => settings.fileFailedRunsToTriage || settings.fileStalledRunsToTriage || settings.notifyAssigneeOfRunEvents)
      .map(([settingsKey, settings]) => ({ directoryId: settingsKey.slice(0, settingsKey.lastIndexOf('|')), teamId: settings.teamId }))
      .sort((left, right) => `${left.directoryId}|${left.teamId}`.localeCompare(`${right.directoryId}|${right.teamId}`))
      .filter((team) => fromKey === undefined || `${team.directoryId}|${team.teamId}` >= fromKey)
    const start = cursor === undefined ? 0 : Number(cursor)
    const page = teams.slice(start, start + limit)
    const next = start + limit
    return { teams: page, ...(next < teams.length ? { nextCursor: String(next) } : {}) }
  }

  /** @inheritdoc */
  async readTriageSweepResumeTeam(): Promise<AgentRunTriageTeam | undefined> {
    return this.state.triageSweepResumeTeam
  }

  /** @inheritdoc */
  async saveTriageSweepResumeTeam(team: AgentRunTriageTeam | undefined): Promise<void> {
    if (team === undefined) delete this.state.triageSweepResumeTeam
    else this.state.triageSweepResumeTeam = { ...team }
  }

  /** @inheritdoc */
  async readStallPosition(team: AgentRunTriageTeam): Promise<AgentRunStallPosition> {
    const teamKey = `${team.directoryId}|${team.teamId}`
    const watermark = this.state.stallWatermarks.get(teamKey)
    const resume = this.state.stallResumes.get(teamKey)
    return { ...(watermark === undefined ? {} : { watermark }), ...(resume === undefined ? {} : { resume }) }
  }

  /** @inheritdoc */
  async saveStallResume(team: AgentRunTriageTeam, run: StoredAgentRun | undefined): Promise<void> {
    const teamKey = `${team.directoryId}|${team.teamId}`
    if (run === undefined) this.state.stallResumes.delete(teamKey)
    else this.state.stallResumes.set(teamKey, `${run.leaseExpiresAt}#${run.runId}`)
  }

  /** @inheritdoc */
  async listStallCandidates(team: AgentRunTriageTeam, after: string | undefined, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const runs = [...this.state.runs.values()]
      .filter((run) => run.directoryId === team.directoryId && run.teamId === team.teamId && run.state === 'active')
      .filter((run) => after === undefined || `${run.leaseExpiresAt}#${run.runId}` > after)
      .sort((left, right) => `${left.leaseExpiresAt}#${left.runId}`.localeCompare(`${right.leaseExpiresAt}#${right.runId}`))
    return this.#page(runs, cursor, limit)
  }

  /** @inheritdoc */
  async saveStallWatermark(run: StoredAgentRun): Promise<void> {
    const teamKey = `${run.directoryId}|${run.teamId}`
    const watermark = `${run.leaseExpiresAt}#${run.runId}`
    const current = this.state.stallWatermarks.get(teamKey)
    if (current === undefined || current < watermark) this.state.stallWatermarks.set(teamKey, watermark)
  }

  /** @inheritdoc */
  async listFailedRunsToTriage(limit: number): Promise<AgentRunTriageOutboxEntry[]> {
    return [...this.state.triageOutbox]
      .flatMap((runKey) => {
        const run = this.state.runs.get(runKey)
        return run ? [{ run, order: `${this.state.triageOutboxDeferrals.get(runKey) ?? run.finishedAt ?? ''}#${run.runId}` }] : []
      })
      .sort((left, right) => left.order.localeCompare(right.order))
      .slice(0, limit)
      .map(({ run }) => ({ directoryId: run.directoryId, teamId: run.teamId, runId: run.runId }))
  }

  /** @inheritdoc */
  async deferFailedRunTriage(entry: AgentRunTriageOutboxEntry, now: Date): Promise<void> {
    const runKey = key(entry.directoryId, entry.teamId, entry.runId)
    if (this.state.triageOutbox.has(runKey)) this.state.triageOutboxDeferrals.set(runKey, now.toISOString())
  }

  /** @inheritdoc */
  async clearFailedRunTriage(entry: AgentRunTriageOutboxEntry): Promise<void> {
    this.state.triageOutboxDeferrals.delete(key(entry.directoryId, entry.teamId, entry.runId))
    this.state.triageOutbox.delete(key(entry.directoryId, entry.teamId, entry.runId))
  }

  /** @inheritdoc */
  async markStallTriaged(run: StoredAgentRun, now: Date): Promise<boolean> {
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const current = this.state.runs.get(runKey)
    if (current?.state !== 'active' || current.leaseExpiresAt !== run.leaseExpiresAt) return false
    this.state.runs.set(runKey, { ...current, stallTriagedAt: now.toISOString() })
    return true
  }

  /** @inheritdoc */
  async listWorkItemRuns(directoryId: string, teamId: string, workItemId: string, cursor: string | undefined, limit: number, signal?: AbortSignal): Promise<AgentRunPage> {
    signal?.throwIfAborted()
    const runs = [...this.state.runs.values()]
      .filter((run) => run.directoryId === directoryId && run.teamId === teamId && run.workItemId === workItemId)
      .sort((left, right) => `${right.startedAt}#${right.runId}`.localeCompare(`${left.startedAt}#${left.runId}`))
    return this.#page(runs, cursor, limit)
  }

  /** @inheritdoc */
  async listActiveRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const runs = [...this.state.runs.values()]
      .filter((run) => run.directoryId === directoryId && run.teamId === teamId && run.state === 'active')
      .sort((left, right) => `${left.leaseExpiresAt}#${left.runId}`.localeCompare(`${right.leaseExpiresAt}#${right.runId}`))
    return this.#page(runs, cursor, limit)
  }

  /** @inheritdoc */
  async listFinishedRuns(directoryId: string, teamId: string, cursor: string | undefined, limit: number): Promise<AgentRunPage> {
    const runs = [...this.state.runs.values()]
      .filter((run) => run.directoryId === directoryId && run.teamId === teamId && run.state === 'finished')
      .sort((left, right) => left.runId.localeCompare(right.runId))
    return this.#page(runs, cursor, limit)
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
    const entries = [...this.state.runs.values()].flatMap((run) => {
      if (run.directoryId !== directoryId || run.teamId !== teamId || run.state !== 'finished') return []
      if (run.outcome === undefined || run.finishedAt === undefined) return []
      if ((run.outcome === 'failed') !== (group === 'failed')) return []
      if (since !== undefined && `${run.finishedAt}#${run.runId}` < since) return []
      if (until !== undefined && `${run.finishedAt}#${run.runId}` > `${until}#~`) return []
      return [{ runId: run.runId, workItemId: run.workItemId, outcome: run.outcome, finishedAt: run.finishedAt }]
    }).sort((left, right) => `${right.finishedAt}#${right.runId}`.localeCompare(`${left.finishedAt}#${left.runId}`))
    const offset = cursor === undefined ? 0 : Number(cursor)
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
    }
    return {
      runs: entries.slice(offset, offset + limit),
      ...(offset + limit < entries.length ? { nextCursor: String(offset + limit) } : {}),
    }
  }

  /**
   * @inheritdoc
   *
   * Memory holds no Query pages, so `options` changes nothing here; it is kept so callers see the
   * same signature as the DynamoDB store.
   */
  async listWorkItemReports(
    directoryId: string,
    teamId: string,
    workItemId: string,
    cursor: string | undefined,
    limit: number,
    _options?: ListWorkItemReportsOptions,
  ): Promise<AgentRunReportPage> {
    /**
     * Builds the creation-time sort key the DynamoDB store uses.
     *
     * @param report - Report.
     * @returns Sort key.
     */
    const order = (report: StoredAgentRunReport) => `${report.createdAt}#${report.runId}#${String(report.sequence).padStart(6, '0')}`
    const reports = [...this.state.reports.values()]
      .filter((report) => report.directoryId === directoryId && report.teamId === teamId && report.workItemId === workItemId)
      .sort((left, right) => order(right).localeCompare(order(left)))
    // Like the DynamoDB store, a cursor continues after the sort key of the last returned report, so
    // reports added later never shift a page that starts at a cursor.
    if (cursor !== undefined && !cursor.startsWith('after:')) {
      throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
    }
    const after = cursor?.slice('after:'.length)
    const remaining = after === undefined ? reports : reports.filter((report) => order(report) < after)
    const page = remaining.slice(0, limit)
    const last = page.at(-1)
    return {
      reports: page.map((report) => structuredClone(report)),
      ...(remaining.length > limit && last !== undefined ? { nextCursor: `after:${order(last)}` } : {}),
    }
  }

  /** @inheritdoc */
  createReportItems(run: StoredAgentRun, report: StoredAgentRunReport, now: Date): AgentRunTransactItem[] {
    const [runUpdate, claimCheck, reportPut, generationUpdate] = this.#builder.createReportItems(run, report, now)
    if (!runUpdate || !claimCheck || !reportPut) throw new Error('The report builder returned an unexpected item count.')
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const claimKey = key(run.directoryId, run.teamId, run.workItemId)
    const reportKey = `${key(run.directoryId, run.teamId, run.runId)}|${report.sequence}`
    const leaseExpiresAt = calculateLeaseExpiry(now, run.leaseMinutes)
    return [
      this.#register(runUpdate, {
        check: (state) => {
          const current = state.runs.get(runKey)
          return current?.state === 'active' && current.instanceIdHash === run.instanceIdHash &&
            current.reportCount === run.reportCount && current.lastHeartbeatAt <= report.createdAt
        },
        apply: (state) => {
          const current = state.runs.get(runKey)
          if (!current) return
          state.runs.set(runKey, {
            ...current,
            reportCount: report.sequence,
            lastReportKind: report.kind,
            lastReportAt: report.createdAt,
            lastHeartbeatAt: report.createdAt,
            leaseExpiresAt,
          })
        },
      }),
      this.#register(claimCheck, {
        check: (state) => {
          const claim = state.claims.get(claimKey)
          return claim?.runId === run.runId && claim.instanceIdHash === run.instanceIdHash
        },
        apply: () => undefined,
      }),
      this.#register(reportPut, {
        check: (state) => !state.reports.has(reportKey),
        apply: (state) => { state.reports.set(reportKey, structuredClone(report)) },
      }),
      ...(generationUpdate
        ? [this.#register(generationUpdate, {
            check: () => true,
            apply: (state) => {
              state.pullRequestReportGenerations.set(claimKey, (state.pullRequestReportGenerations.get(claimKey) ?? 0) + 1)
            },
          })]
        : []),
    ]
  }

  /** @inheritdoc */
  async getPullRequestReportGeneration(directoryId: string, teamId: string, workItemId: string): Promise<number> {
    return this.state.pullRequestReportGenerations.get(key(directoryId, teamId, workItemId)) ?? 0
  }

  /** @inheritdoc */
  createPullRequestReportGenerationCheck(
    directoryId: string,
    teamId: string,
    workItemId: string,
    generation: number,
  ): AgentRunTransactItem {
    const generationKey = key(directoryId, teamId, workItemId)
    return this.#register(this.#builder.createPullRequestReportGenerationCheck(directoryId, teamId, workItemId, generation), {
      check: (state) => (state.pullRequestReportGenerations.get(generationKey) ?? 0) === generation,
      apply: () => undefined,
    })
  }

  /** @inheritdoc */
  async getRunReport(run: StoredAgentRun, sequence: number): Promise<StoredAgentRunReport | undefined> {
    const report = this.state.reports.get(`${key(run.directoryId, run.teamId, run.runId)}|${sequence}`)
    return report === undefined ? undefined : structuredClone(report)
  }

  /** @inheritdoc */
  createReportAnswerItems(report: StoredAgentRunReport, answer: AgentRunReportAnswer): AgentRunTransactItem[] {
    const [reportUpdate] = this.#builder.createReportAnswerItems(report, answer)
    if (!reportUpdate) throw new Error('The answer builder returned an unexpected item count.')
    const reportKey = `${key(report.directoryId, report.teamId, report.runId)}|${report.sequence}`
    return [
      this.#register(reportUpdate, {
        check: (state) => {
          const current = state.reports.get(reportKey)
          return current !== undefined && current.commentId === report.commentId && current.answer?.commentId === report.answer?.commentId
        },
        apply: (state) => {
          const current = state.reports.get(reportKey)
          if (current) state.reports.set(reportKey, { ...current, answer: { ...answer } })
        },
      }),
    ]
  }

  /** @inheritdoc */
  createStartItems(run: StoredAgentRun, latest?: {
    /** Newest run ID the caller read, or undefined when it read none. */
    runId: string | undefined
  }): AgentRunTransactItem[] {
    const [runPut, claimPut, revocationDelete, latestPut] = this.#builder.createStartItems(run, latest)
    if (!runPut || !claimPut || !revocationDelete || !latestPut) throw new Error('The start builder returned an unexpected item count.')
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const claimKey = key(run.directoryId, run.teamId, run.workItemId)
    return [
      this.#register(runPut, {
        check: (state) => !state.runs.has(runKey),
        apply: (state) => { state.runs.set(runKey, structuredClone(run)) },
      }),
      this.#register(claimPut, {
        check: (state) => !state.claims.has(claimKey),
        apply: (state) => {
          state.claims.set(claimKey, {
            workItemId: run.workItemId,
            runId: run.runId,
            instanceIdHash: run.instanceIdHash,
            assigneeUserId: run.assigneeUserId,
          })
        },
      }),
      this.#register(revocationDelete, {
        check: () => true,
        apply: (state) => { state.revocations.delete(revocationKey(run.directoryId, run.teamId, run)) },
      }),
      this.#register(latestPut, {
        check: (state) => latest === undefined || state.latestRuns.get(claimKey) === latest.runId,
        apply: (state) => { state.latestRuns.set(claimKey, run.runId) },
      }),
    ]
  }

  /** @inheritdoc */
  createMutationFenceConditionChecks(input: AgentRunFenceInput): AgentRunTransactItem[] {
    const items = this.#builder.createMutationFenceConditionChecks(input)
    return this.#registerFence(items, input)
  }

  /** @inheritdoc */
  async getDispatch(directoryId: string, teamId: string, dispatchId: string): Promise<StoredAgentDispatch | undefined> {
    const dispatch = this.state.dispatches.get(key(directoryId, teamId, dispatchId))
    return dispatch ? { ...dispatch } : undefined
  }

  /** @inheritdoc */
  async getDispatchClaim(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentDispatchClaim | undefined> {
    const claim = this.state.dispatchClaims.get(key(directoryId, teamId, workItemId))
    return claim ? { ...claim } : undefined
  }

  /** @inheritdoc */
  createDispatchItems(dispatch: StoredAgentDispatch): AgentRunTransactItem[] {
    const [dispatchPut, claimPut] = this.#builder.createDispatchItems(dispatch)
    if (!dispatchPut || !claimPut) throw new Error('The dispatch builder returned an unexpected item count.')
    const dispatchKey = key(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    const claimKey = key(dispatch.directoryId, dispatch.teamId, dispatch.workItemId)
    return [
      this.#register(dispatchPut, {
        check: (state) => !state.dispatches.has(dispatchKey),
        apply: (state) => { state.dispatches.set(dispatchKey, { ...dispatch }) },
      }),
      this.#register(claimPut, {
        check: (state) => {
          const claim = state.dispatchClaims.get(claimKey)
          return claim === undefined || claim.expiresAt <= dispatch.createdAt
        },
        apply: (state) => {
          state.dispatchClaims.set(claimKey, {
            workItemId: dispatch.workItemId,
            dispatchId: dispatch.dispatchId,
            expiresAt: dispatch.exchangeDeadline,
          })
        },
      }),
    ]
  }

  /** @inheritdoc */
  createDispatchFailureItems(dispatch: StoredAgentDispatch, releaseClaim: boolean): AgentRunTransactItem[] {
    const [stateUpdate, claimDelete] = this.#builder.createDispatchFailureItems(dispatch, releaseClaim)
    if (!stateUpdate || (releaseClaim && !claimDelete)) {
      throw new Error('The dispatch failure builder returned an unexpected item count.')
    }
    const dispatchKey = key(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    const claimKey = key(dispatch.directoryId, dispatch.teamId, dispatch.workItemId)
    return [
      this.#register(stateUpdate, {
        check: (state) => isSendingReservation(state.dispatches.get(dispatchKey), dispatch),
        apply: (state) => {
          const current = state.dispatches.get(dispatchKey)
          if (current) state.dispatches.set(dispatchKey, { ...current, state: 'failed' })
        },
      }),
      ...(claimDelete === undefined ? [] : [this.#register(claimDelete, {
        check: (state) => {
          const claim = state.dispatchClaims.get(claimKey)
          return claim?.dispatchId === dispatch.dispatchId && claim.expiresAt === dispatch.exchangeDeadline
        },
        apply: (state) => { state.dispatchClaims.delete(claimKey) },
      })]),
    ]
  }

  /** @inheritdoc */
  createDispatchExchangeItems(dispatch: StoredAgentDispatch, now: Date): AgentRunTransactItem[] {
    const [stateUpdate, claimCheck] = this.#builder.createDispatchExchangeItems(dispatch, now)
    if (!stateUpdate || !claimCheck) throw new Error('The dispatch exchange builder returned an unexpected item count.')
    const dispatchKey = key(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    const claimKey = key(dispatch.directoryId, dispatch.teamId, dispatch.workItemId)
    const exchangedAt = now.toISOString()
    return [
      this.#register(stateUpdate, {
        check: (state) => {
          const current = state.dispatches.get(dispatchKey)
          return current?.state === 'dispatched' && current.exchangeDeadline > exchangedAt
        },
        apply: (state) => {
          const current = state.dispatches.get(dispatchKey)
          if (current) state.dispatches.set(dispatchKey, { ...current, state: 'exchanged', exchangedAt })
        },
      }),
      this.#register(claimCheck, {
        check: (state) => {
          const claim = state.dispatchClaims.get(claimKey)
          return claim?.dispatchId === dispatch.dispatchId && claim.expiresAt === dispatch.exchangeDeadline
        },
        apply: () => undefined,
      }),
    ]
  }

  /** @inheritdoc */
  createDispatchSentItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[] {
    const dispatchKey = key(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    return this.#builder.createDispatchSentItems(dispatch, repository).map((item) => this.#register(item, {
      check: (state) => isSendingReservation(state.dispatches.get(dispatchKey), dispatch),
      apply: (state) => {
        const current = state.dispatches.get(dispatchKey)
        if (current) state.dispatches.set(dispatchKey, { ...current, state: 'dispatched', repository })
      },
    }))
  }

  /** @inheritdoc */
  createDispatchRepositoryItems(dispatch: StoredAgentDispatch, repository: string): AgentRunTransactItem[] {
    const dispatchKey = key(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    return this.#builder.createDispatchRepositoryItems(dispatch, repository).map((item) => this.#register(item, {
      check: (state) => {
        const current = state.dispatches.get(dispatchKey)
        return current?.repository === dispatch.repository && current.createdAt === dispatch.createdAt
      },
      apply: (state) => {
        const current = state.dispatches.get(dispatchKey)
        if (current) state.dispatches.set(dispatchKey, { ...current, repository })
      },
    }))
  }

  /** @inheritdoc */
  createClaimAbsentCheck(directoryId: string, teamId: string, workItemId: string): AgentRunTransactItem {
    const claimKey = key(directoryId, teamId, workItemId)
    return this.#register(this.#builder.createClaimAbsentCheck(directoryId, teamId, workItemId), {
      check: (state) => !state.claims.has(claimKey),
      apply: () => undefined,
    })
  }

  /** @inheritdoc */
  createSettingsRevisionChecks(
    directoryId: string,
    teamId: string,
    settings: Pick<ResolvedAgentSettings, 'revision' | 'workspaceDefaultsRevision'>,
  ): AgentRunTransactItem[] {
    const [teamCheck, defaultsCheck] = this.#builder.createSettingsRevisionChecks(directoryId, teamId, settings)
    if (!teamCheck) throw new Error('The settings check builder returned no items.')
    return [
      this.#register(teamCheck, {
        check: (state) => (state.settings.get(`${directoryId}|${teamId}`)?.revision ?? 0) === settings.revision,
        apply: () => undefined,
      }),
      ...(defaultsCheck
        ? [this.#register(defaultsCheck, {
            check: (state) => (state.workspaceDefaults.get(directoryId)?.revision ?? 0) === settings.workspaceDefaultsRevision,
            apply: () => undefined,
          })]
        : []),
    ]
  }

  /** @inheritdoc */
  createProjectAgentPolicyRevisionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
    revision: number,
  ): AgentRunTransactItem {
    const policyKey = key(directoryId, teamId, projectId)
    return this.#register(this.#builder.createProjectAgentPolicyRevisionCheck(directoryId, teamId, projectId, revision), {
      check: (state) => (state.projectAgentPolicies.get(policyKey)?.revision ?? 0) === revision,
      apply: () => undefined,
    })
  }

  /** @inheritdoc */
  createCloseItems(run: StoredAgentRun, expectedInstanceIdHash?: string, fenceProgress = false): AgentRunTransactItem[] {
    const [runUpdate, claimDelete, revocationPut] = this.#builder.createCloseItems(run, expectedInstanceIdHash, fenceProgress)
    if (!runUpdate || !claimDelete) throw new Error('The close builder returned an unexpected item count.')
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const claimKey = key(run.directoryId, run.teamId, run.workItemId)
    return [
      this.#register(runUpdate, {
        check: (state) => {
          const current = state.runs.get(runKey)
          return current?.state === 'active' &&
            (expectedInstanceIdHash === undefined || current.instanceIdHash === expectedInstanceIdHash) &&
            (!fenceProgress || (current.reportCount === run.reportCount && current.lastHeartbeatAt === run.lastHeartbeatAt))
        },
        apply: (state) => {
          const current = state.runs.get(runKey)
          if (!current) return
          const { lastHeartbeatRequestAt: _lastHeartbeatRequestAt, ...rest } = current
          state.runs.set(runKey, {
            ...rest,
            state: 'finished',
            ...(run.outcome ? { outcome: run.outcome } : {}),
            ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
            ...(run.finishedBy ? { finishedBy: run.finishedBy } : {}),
          })
          if (run.outcome === 'failed') state.triageOutbox.add(runKey)
        },
      }),
      this.#register(claimDelete, {
        check: (state) => state.claims.get(claimKey)?.runId === run.runId,
        apply: (state) => { state.claims.delete(claimKey) },
      }),
      ...(revocationPut
        ? [this.#register(revocationPut, {
            check: () => true,
            apply: (state) => { state.revocations.add(revocationKey(run.directoryId, run.teamId, run)) },
          })]
        : []),
    ]
  }

  /** @inheritdoc */
  createTakeOverItems(superseded: StoredAgentRun, successor: StoredAgentRun): AgentRunTransactItem[] {
    const [runUpdate, claimPut, revocationPut, runPut, revocationDelete, latestPut] = this.#builder.createTakeOverItems(superseded, successor)
    if (!runUpdate || !claimPut || !revocationPut || !runPut || !revocationDelete || !latestPut) {
      throw new Error('The take over builder returned an unexpected item count.')
    }
    const supersededKey = key(superseded.directoryId, superseded.teamId, superseded.runId)
    const successorKey = key(successor.directoryId, successor.teamId, successor.runId)
    const claimKey = key(successor.directoryId, successor.teamId, successor.workItemId)
    return [
      this.#register(runUpdate, {
        check: (state) => {
          const current = state.runs.get(supersededKey)
          return current?.state === 'active' && current.instanceIdHash === superseded.instanceIdHash &&
            current.leaseExpiresAt < successor.lastHeartbeatAt
        },
        apply: (state) => {
          const current = state.runs.get(supersededKey)
          if (!current) return
          const { lastHeartbeatRequestAt: _lastHeartbeatRequestAt, ...rest } = current
          state.runs.set(supersededKey, {
            ...rest,
            state: 'finished',
            outcome: 'superseded',
            ...(superseded.finishedAt ? { finishedAt: superseded.finishedAt } : {}),
            ...(superseded.finishedBy ? { finishedBy: superseded.finishedBy } : {}),
          })
        },
      }),
      this.#register(claimPut, {
        check: (state) => isClaimHeldBy(state.claims.get(claimKey), superseded),
        apply: (state) => {
          state.claims.set(claimKey, {
            workItemId: successor.workItemId,
            runId: successor.runId,
            instanceIdHash: successor.instanceIdHash,
            assigneeUserId: successor.assigneeUserId,
          })
        },
      }),
      this.#register(revocationPut, {
        check: () => true,
        apply: (state) => { state.revocations.add(revocationKey(superseded.directoryId, superseded.teamId, superseded)) },
      }),
      this.#register(runPut, {
        check: (state) => !state.runs.has(successorKey),
        apply: (state) => { state.runs.set(successorKey, structuredClone(successor)) },
      }),
      this.#register(revocationDelete, {
        check: () => true,
        apply: (state) => { state.revocations.delete(revocationKey(successor.directoryId, successor.teamId, successor)) },
      }),
      this.#register(latestPut, {
        check: () => true,
        apply: (state) => { state.latestRuns.set(claimKey, successor.runId) },
      }),
    ]
  }

  /** @inheritdoc */
  async commit(items: readonly AgentRunTransactItem[], fenceItemCount: number): Promise<void> {
    try {
      this.applyTransactItems(items)
    } catch (error) {
      if (
        error instanceof InMemoryTransactionCanceledError &&
        error.CancellationReasons.slice(0, fenceItemCount).some((reason) => reason.Code === 'ConditionalCheckFailed')
      ) {
        throw createAgentRunNotActiveError()
      }
      if (error instanceof InMemoryTransactionCanceledError) throw createAgentRunCommitConflictError()
      throw error
    }
  }

  /**
   * Applies items this store produced atomically; items from other writers are accepted unchanged.
   * @param items - Transaction items in order.
   */
  applyTransactItems(items: readonly AgentRunTransactItem[]): void {
    const reasons = items.map((item) => {
      const effect = this.#effects.get(item)
      return { Code: effect && !effect.check(this.state) ? 'ConditionalCheckFailed' : 'None' }
    })
    if (reasons.some((reason) => reason.Code !== 'None')) throw new InMemoryTransactionCanceledError(reasons)
    for (const item of items) this.#effects.get(item)?.apply(this.state)
  }

  /** @inheritdoc */
  async heartbeat(
    run: StoredAgentRun,
    instanceIdHash: string,
    now: Date,
    conditionChecks: readonly AgentRunTransactItem[] = [],
  ): Promise<StoredAgentRun> {
    // Checks on other tables are evaluated by their own writers; this store accepts them unchanged.
    void conditionChecks
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const current = this.state.runs.get(runKey)
    if (!current || current.state !== 'active' || current.instanceIdHash !== instanceIdHash) throw createAgentRunNotActiveError()
    const claim = this.state.claims.get(key(run.directoryId, run.teamId, run.workItemId))
    if (claim?.runId !== run.runId || claim.instanceIdHash !== instanceIdHash) throw createAgentRunIntegrityError()
    if (current.lastHeartbeatRequestAt !== undefined) {
      const nextAllowed = Date.parse(current.lastHeartbeatRequestAt) + AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS * 1_000
      if (nextAllowed > now.getTime()) {
        throw new AgentRunError('rate_limited', `Send at most one heartbeat every ${AGENT_RUN_HEARTBEAT_INTERVAL_SECONDS} seconds per run.`, {
          retryAfterSeconds: Math.max(1, Math.ceil((nextAllowed - now.getTime()) / 1_000)),
        })
      }
    }
    if (Date.parse(current.lastHeartbeatAt) >= now.getTime()) return structuredClone(current)
    const updated: StoredAgentRun = {
      ...current,
      lastHeartbeatAt: now.toISOString(),
      lastHeartbeatRequestAt: now.toISOString(),
      leaseExpiresAt: calculateLeaseExpiry(now, current.leaseMinutes),
    }
    this.state.runs.set(runKey, updated)
    return structuredClone(updated)
  }

  /** @inheritdoc */
  async extendLeaseAfterMutation(run: StoredAgentRun, now: Date): Promise<void> {
    const runKey = key(run.directoryId, run.teamId, run.runId)
    const current = this.state.runs.get(runKey)
    if (!current || current.state !== 'active' || Date.parse(current.lastHeartbeatAt) >= now.getTime()) return
    this.state.runs.set(runKey, {
      ...current,
      lastHeartbeatAt: now.toISOString(),
      leaseExpiresAt: calculateLeaseExpiry(now, current.leaseMinutes),
    })
  }

  /**
   * Registers fence effects for items built by the DynamoDB builder.
   * @param items - Built items.
   * @param input - Fence input.
   * @returns The same items.
   */
  #registerFence(items: AgentRunTransactItem[], input: AgentRunFenceInput): AgentRunTransactItem[] {
    const claimKey = key(input.directoryId, input.teamId, input.workItemId)
    const run = input.run
    if (!run) {
      const [claimCheck, revocationCheck] = items
      if (!claimCheck || !revocationCheck) throw new Error('The fence builder returned an unexpected item count.')
      this.#register(claimCheck, {
        check: (state) => {
          const claim = state.claims.get(claimKey)
          return !claim || (claim.instanceIdHash === input.instanceIdHash && claim.assigneeUserId === input.assigneeUserId)
        },
        apply: () => undefined,
      })
      this.#register(revocationCheck, {
        check: (state) => !state.revocations.has(revocationKey(input.directoryId, input.teamId, input)),
        apply: () => undefined,
      })
      return items
    }
    const [runItem, claimCheck] = items
    if (!runItem || !claimCheck) throw new Error('The fence builder returned an unexpected item count.')
    const runKey = key(input.directoryId, input.teamId, run.runId)
    this.#register(runItem, {
      check: (state) => {
        const current = state.runs.get(runKey)
        return current?.state === 'active' && current.workItemId === input.workItemId && current.instanceIdHash === input.instanceIdHash
      },
      apply: () => undefined,
    })
    this.#register(claimCheck, {
      check: (state) => {
        const claim = state.claims.get(claimKey)
        return claim?.runId === run.runId && claim.instanceIdHash === input.instanceIdHash
      },
      apply: () => undefined,
    })
    return items
  }

  /**
   * Associates an effect with an item.
   * @param item - Transaction item.
   * @param effect - Its condition and write.
   * @returns The item.
   */
  #register(item: AgentRunTransactItem, effect: InMemoryEffect): AgentRunTransactItem {
    this.#effects.set(item, effect)
    return item
  }

  /**
   * Tells whether a transaction item this store registered still holds, for a write that commits items
   * the caller built. An item from another writer carries no effect here and is accepted unchanged.
   * @param item - Transaction item of the caller's transaction.
   * @returns Whether its condition holds against the current state.
   */
  #holdsRegisteredCheck(item: AgentRunTransactItem): boolean {
    return this.#effects.get(item)?.check(this.state) ?? true
  }

  /**
   * Builds an offset-cursor page.
   * @param runs - Ordered runs.
   * @param cursor - Offset cursor.
   * @param limit - Page size.
   * @returns Page.
   */
  #page(runs: StoredAgentRun[], cursor: string | undefined, limit: number): AgentRunPage {
    const offset = cursor === undefined ? 0 : Number(cursor)
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new AgentRunError('validation_failed', 'The cursor is invalid.', { pointer: '/cursor' })
    }
    const page = runs.slice(offset, offset + limit).map((run) => structuredClone(run))
    return {
      runs: page,
      ...(offset + limit < runs.length ? { nextCursor: String(offset + limit) } : {}),
    }
  }
}

/**
 * Reports whether a stored dispatch is the given reservation and still `sending`, as the DynamoDB
 * conditions on `state` and `createdAt` decide.
 *
 * @param stored - Dispatch row as stored, if any.
 * @param dispatch - Reservation the write was built for.
 * @returns Whether the write's condition holds.
 */
function isSendingReservation(stored: StoredAgentDispatch | undefined, dispatch: StoredAgentDispatch): boolean {
  return stored?.state === 'sending' && stored.createdAt === dispatch.createdAt
}
