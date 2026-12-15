import { createHash } from 'node:crypto'
import {
  agentUsageRunBucketRange,
  createAgentRunCostLimitExceededError,
  createWorkItemCostLimitNotificationMetadata,
  isWorkItemCostLimitReached,
  resolveWorkItemCostLimit,
  type AgentRunTransactItem,
  type StoredAgentRun,
} from '../../modules/agent-runs'
import type { AgentSettings } from '@mukuroji/contracts'
import {
  createMutationAuditContext,
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
} from '../../modules/audit/audit'
import { ProjectDataError } from '../../modules/directory'
import { listEnterpriseProjectManagerKeys, listEnterpriseTeamManagerKeys } from '../../modules/enterprise-identity'
import { createTeamIssueDeepLink } from '../../modules/work-items'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { workItemDependencies, workspaceDependencies } from './app-dependencies'

/**
 * Largest number of a Work Item's runs, newest first, whose cost counts toward its AI cost limit
 * (ADR 0149). Older runs are not read, so the cost is a lower bound past this many runs.
 */
export const WORK_ITEM_AGENT_COST_MAX_RUNS = 1_000

/**
 * Usage pages past each run's first page that one check reads, across all of the Work Item's runs
 * (ADR 0149). The run cap bounds the queries, one per run. The pages past a run's first grow with the
 * length of its time range and with the member's other instances, whose rows share the range, so this
 * budget bounds them. A full page is 1 MB: about 1,700 usage rows of about 600 bytes, or 4.7 hours of
 * one instance and model at one row per 10 seconds. Twenty pages cover about 4 more days of one
 * instance and model, or a day of four. At an estimated 50 to 100 ms a page on the 512 MB API Lambda,
 * reading all of them one after another takes 1 to 2 seconds, well under the Lambda's 20 second
 * timeout. Past the budget, the cost read so far is a lower bound.
 */
export const WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES = 20

/** Runs read in one page of a Work Item's run history. */
const runPageSize = 100

/** Concurrent usage reads while a Work Item's cost is added up. */
const usageReadConcurrency = 10

/**
 * Comparison of a Work Item's AI cost with its limit: no limit applies or the cost is under it, the
 * cost reached it and this check placed a new mark, or the cost reached it and the mark was already
 * there.
 */
export type WorkItemAgentCostLimitCheck = 'under' | 'newly-reached' | 'reached'

/** The Work Item a cost check is about: what a new mark records, and whom it tells. */
export type WorkItemAgentCostSubject = {
  /** Work Item ID. */
  workItemId: string
  /** Project the Work Item is assigned to, recorded with a new mark; undefined when it has none. */
  projectId: string | undefined
  /** Member key of the Work Item's assignee, told of a new mark; undefined or empty when unassigned. */
  assigneeUserId: string | undefined
}

/** A Work Item's estimated AI cost, as far as one read went. */
export type WorkItemAgentCostRead = {
  /** Estimated cost in millionths of US dollars of the usage read. */
  costMicroUsd: number
  /**
   * Whether the run cap or the page budget left usage unread, so the whole cost may be higher. A read
   * that stopped at the limit does not count: its cost already reached the limit.
   */
  lowerBound: boolean
}

/** Route recorded as the source of the event that announces a new mark. */
const costLimitNotificationRoute = '/internal/agent-run-cost-limit'

/**
 * Normalizes a member key the way notification recipients are compared.
 *
 * @param memberKey - Member key.
 * @returns The trimmed, lower-case key.
 */
function normalizeMemberKey(memberKey: string): string {
  return memberKey.trim().toLowerCase()
}

/**
 * Reads the managers of one Project: its manager rows and the members an Enterprise role makes its
 * managers, Team-wide roles included.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param enterpriseManagerKeys - Lists the Enterprise managers of a Project of the Team.
 * @returns Normalized member keys; none for a Project archived meanwhile.
 */
async function readProjectManagerKeys(
  directoryId: string,
  teamId: string,
  projectId: string,
  enterpriseManagerKeys: (projectId: string) => string[],
): Promise<Set<string>> {
  try {
    const { members } = await workspaceDependencies.projectDirectory.getProjectMembers(directoryId, projectId, teamId)
    return new Set([
      ...members.filter((member) => member.role === 'manager').map((member) => normalizeMemberKey(member.id)),
      ...enterpriseManagerKeys(projectId).map(normalizeMemberKey),
    ])
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 404) return new Set()
    throw error
  }
}

/**
 * Lists whom a new mark tells (ADR 0149): the Work Item's assignee, and the managers who may raise its
 * limit. For a Work Item in a Project they are the Project's managers, the Team's managers among them;
 * for a Work Item without a Project they are the Team's managers, who manage every Project of the Team.
 * A member an Enterprise `teams.manage` grant at the Team makes its manager may raise any Work Item's
 * limit, so they are told in both cases, also while the Team has no Project. Workspace administrators
 * are not told, so the Workspace is not flooded.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit.
 * @returns Member keys without blanks or repeats.
 */
async function readWorkItemCostLimitRecipients(directoryId: string, teamId: string, workItem: WorkItemAgentCostSubject): Promise<string[]> {
  const projectIds = workItem.projectId !== undefined
    ? [workItem.projectId]
    : (await workspaceDependencies.projectDirectory.getProjectDirectory(directoryId, 'ja')).teams
      .find((team) => team.id === teamId)?.projects.map((project) => project.id) ?? []
  const snapshot = await workspaceDependencies.enterpriseIdentity.read.getSnapshot(directoryId)
  const enterpriseManagerKeys = (projectId: string) => listEnterpriseProjectManagerKeys(snapshot, teamId, projectId)
  const managerSets = await Promise.all(projectIds.map((projectId) =>
    readProjectManagerKeys(directoryId, teamId, projectId, enterpriseManagerKeys)))
  const [first = new Set<string>(), ...others] = managerSets
  const managers = [...first].filter((memberKey) => others.every((managerSet) => managerSet.has(memberKey)))
  return [...new Set([workItem.assigneeUserId ?? '', ...managers, ...listEnterpriseTeamManagerKeys(snapshot, teamId)].map(normalizeMemberKey))]
    .filter((memberKey) => memberKey !== '')
}

/**
 * Builds the event that tells the assignee and the managers that a Work Item reached its AI cost
 * limit (ADR 0149). It commits only with the new mark, so each mark is announced once. It holds no
 * amount, and no amount feeds its idempotency key: recipients read the event ID derived from the key.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit.
 * @param now - Time of the finding, which the new mark records.
 * @returns The event write, or undefined when auditing is not configured or nobody is told.
 */
async function createWorkItemCostLimitNotificationPut(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  now: Date,
): Promise<AgentRunTransactItem | undefined> {
  const auditTableName = getConfiguredAuditTableName()
  if (auditTableName === undefined) return undefined
  const recipients = await readWorkItemCostLimitRecipients(directoryId, teamId, workItem)
  if (recipients.length === 0) return undefined
  // The mark's own time names it, as the event's time shows; the hash only bounds the key's length. A
  // second mark of the Work Item in the same millisecond would reuse the key, so its event write fails
  // and cancels that mark, and the next check places it.
  const markKey = createHash('sha256').update(`${teamId}\0${workItem.workItemId}\0${now.toISOString()}`).digest('hex')
  const context = createMutationAuditContext({
    workspaceId: directoryId,
    actor: { id: 'system:agent-run-cost-limit', kind: 'system', displayName: 'Mukuroji agent cost limit' },
    idempotencyKey: `agent-run-cost-limit:${markKey}`,
    occurredAt: now.toISOString(),
    request: { method: 'SYSTEM', path: costLimitNotificationRoute, body: { teamId, workItemId: workItem.workItemId } },
    source: { kind: 'system', method: 'SYSTEM', route: costLimitNotificationRoute },
  })
  return createMutationAuditEventPut(auditTableName, context, {
    directoryId,
    eventType: 'agent-run.cost-limit-reached',
    entityType: 'work-item-cost-limit',
    entityId: `team/${teamId}/work-item-cost-limit/${workItem.workItemId}`,
    action: 'cost-limit-reached',
    summary: 'The Work Item reached its AI cost limit, so no new Agent Run starts on it until a manager raises the limit.',
    changes: [],
    metadata: {
      adapter: 'agent-run',
      teamId,
      issueId: workItem.workItemId,
      deepLink: createTeamIssueDeepLink(teamId, workItem.workItemId),
      ...createWorkItemCostLimitNotificationMetadata(recipients, workItem.projectId),
    },
  })
}

/**
 * Places a new mark together with the event that announces it. Telling people must not decide whether
 * the Work Item is limited, so when the recipients cannot be read or the write fails, nothing is
 * committed, a warning without any amount is logged, and the cost still counts as reached: the next
 * check finds the cost again and retries both.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item that reached its limit.
 * @param limitMicroUsd - Effective limit the cost reached.
 * @param now - Time of the finding.
 * @returns Whether this call placed a new mark.
 */
async function markAndAnnounceWorkItemCostLimit(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  limitMicroUsd: number,
  now: Date,
): Promise<boolean> {
  try {
    const announcement = await createWorkItemCostLimitNotificationPut(directoryId, teamId, workItem, now)
    return await workItemDependencies.agentRuns.markWorkItemCostLimitReached(
      directoryId, teamId, workItem.workItemId, workItem.projectId, limitMicroUsd, now, announcement === undefined ? [] : [announcement],
    )
  } catch (error) {
    console.warn('The Work Item AI cost limit mark and its notification could not be written.', error instanceof Error ? error.name : 'unknown')
    return false
  }
}

/**
 * Adds up the estimated AI cost of a Work Item's newest {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs until
 * it reaches a limit. Each run's usage is attributed like the Work Item's run list (ADR 0061), but not
 * stopped at the run list's bucket bound, which would leave out the newest usage of a long or resumed
 * run. A run's range holds the rows of all of its member's instances, and an active or stalled run's
 * range has no end, so the reads stop once the cost reaches the limit or once
 * {@link WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES} pages past the runs' first pages were read. When the
 * page budget stops a check under the limit, a warning names the Work Item but no amount.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param limitMicroUsd - Limit the cost is compared with; no page is read once the cost reached it.
 * `Number.POSITIVE_INFINITY` adds up the cost the run cap and the page budget allow, for display.
 * @returns The cost of the usage read: at least the limit once the cost reached it, and otherwise the
 * cost of the usage that has arrived, with whether the run cap or the page budget cut it short.
 */
export async function readWorkItemAgentCost(directoryId: string, teamId: string, workItemId: string, limitMicroUsd: number): Promise<WorkItemAgentCostRead> {
  const store = workItemDependencies.agentRuns
  const runs: StoredAgentRun[] = []
  let cursor: string | undefined
  do {
    const page = await store.listWorkItemRuns(
      directoryId, teamId, workItemId, cursor, Math.min(runPageSize, WORK_ITEM_AGENT_COST_MAX_RUNS - runs.length),
    )
    runs.push(...page.runs)
    cursor = page.nextCursor
  } while (cursor !== undefined && runs.length < WORK_ITEM_AGENT_COST_MAX_RUNS)
  // Shared by the concurrent run reads; each looks at them before it asks for another page.
  let costMicroUsd = 0
  let followUpPagesLeft = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES
  let stoppedByPageBudget = false
  await mapInOrderWithConcurrency(runs, usageReadConcurrency, async (run) => {
    if (costMicroUsd >= limitMicroUsd) return
    const range = agentUsageRunBucketRange(run)
    const pages = workItemDependencies.agentRunUsage.readMemberCostPages(
      directoryId, run.assigneeUserId, run.instanceIdHash, range.from, range.until,
    )
    for await (const page of pages) {
      costMicroUsd += page.costMicroUsd
      if (!page.hasMore || costMicroUsd >= limitMicroUsd) return
      if (followUpPagesLeft === 0) {
        stoppedByPageBudget = true
        return
      }
      followUpPagesLeft -= 1
    }
  })
  if (stoppedByPageBudget && costMicroUsd < limitMicroUsd) {
    console.warn('The Work Item AI cost was read only up to the usage page budget, so it was used as a lower bound.', {
      directoryId, teamId, workItemId,
    })
  }
  // A cursor left over means the run cap stopped the listing before the oldest runs.
  return { costMicroUsd, lowerBound: cursor !== undefined || stoppedByPageBudget }
}

/**
 * Compares a Work Item's AI cost with the limit that applies to it, and marks the Work Item when the
 * cost reached the limit, without refusing anything. After a run reports, this lets agents and people
 * learn of the limit before the next run is refused; the active run is not stopped. A Team without a
 * limit reads nothing: a Work Item's own limit only adjusts the Team limit (ADR 0149). A mark already
 * in effect is trusted without reading the runs again; only the Project it recorded is brought up to date.
 * A new mark tells the assignee and the managers, whether or not the Team notifies of run events.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item, with the Project a new mark records and the assignee it tells.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @returns How the cost compares with the limit.
 */
export async function markWorkItemAgentCostLimitWhenReached(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
): Promise<WorkItemAgentCostLimitCheck> {
  if (settings.workItemCostLimitMicroUsd === undefined) return 'under'
  const store = workItemDependencies.agentRuns
  const { workItemId, projectId } = workItem
  const row = await store.getWorkItemCostLimit(directoryId, teamId, workItemId)
  const limit = resolveWorkItemCostLimit(settings, row)
  if (limit === undefined) return 'under'
  if (isWorkItemCostLimitReached(row, limit)) {
    // Keep the recorded Project current for a Work Item that moved; who sees the mark is decided from the Work Item itself.
    if (row?.reachedLimitMicroUsd !== undefined && row.projectId !== projectId) {
      await store.recordWorkItemCostLimitProject(directoryId, teamId, workItemId, row.reachedLimitMicroUsd, projectId)
    }
    return 'reached'
  }
  if ((await readWorkItemAgentCost(directoryId, teamId, workItemId, limit)).costMicroUsd < limit) return 'under'
  return await markAndAnnounceWorkItemCostLimit(directoryId, teamId, workItem, limit, now) ? 'newly-reached' : 'reached'
}

/**
 * Refuses a new run on a Work Item whose AI cost reached its limit (ADR 0149). The check is not
 * fenced: the cost is an estimate that arrives late, and the Team limit is fenced by the settings
 * revision check of the run's transaction.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItem - Work Item the run would claim, with the Project a new mark records and the assignee it tells.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @throws AgentRunError conflict with reason `cost_limit_exceeded` when the cost reached the limit.
 */
export async function enforceWorkItemAgentCostLimit(
  directoryId: string,
  teamId: string,
  workItem: WorkItemAgentCostSubject,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
): Promise<void> {
  if (await markWorkItemAgentCostLimitWhenReached(directoryId, teamId, workItem, settings, now) !== 'under') {
    throw createAgentRunCostLimitExceededError()
  }
}

/**
 * Lists the Work Items of a Team whose reached mark is in effect, so agents can skip them before a
 * start is refused (ADR 0149). Like the check, a Team without a limit reads nothing. Each marked Work
 * Item is authorized against its current state, not the Project recorded with its mark, so a Work
 * Item that moved into a Project the caller cannot view is left out at once.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param settings - Team Agent settings read for the request.
 * @param canViewWorkItem - Whether the caller may view the Work Item as it is now.
 * @returns Work Item IDs, in sort key order, without any amount.
 */
export async function listCostLimitedWorkItemIds(
  directoryId: string,
  teamId: string,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  canViewWorkItem: (workItemId: string) => Promise<boolean>,
): Promise<string[]> {
  if (settings.workItemCostLimitMicroUsd === undefined) return []
  const rows = await workItemDependencies.agentRuns.listWorkItemCostLimits(directoryId, teamId)
  const marked = rows.filter((row) => isWorkItemCostLimitReached(row, resolveWorkItemCostLimit(settings, row)))
  const visible = await mapInOrderWithConcurrency(marked, usageReadConcurrency, (row) => canViewWorkItem(row.workItemId))
  return marked.filter((_row, index) => visible[index]).map((row) => row.workItemId)
}
