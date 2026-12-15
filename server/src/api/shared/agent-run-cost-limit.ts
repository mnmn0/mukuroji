import {
  agentUsageRunBucketRange,
  createAgentRunCostLimitExceededError,
  isWorkItemCostLimitReached,
  resolveWorkItemCostLimit,
  type StoredAgentRun,
} from '../../modules/agent-runs'
import type { AgentSettings } from '@mukuroji/contracts'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { workItemDependencies } from './app-dependencies'

/**
 * Largest number of a Work Item's runs, newest first, whose cost counts toward its AI cost limit
 * (ADR 0149). Older runs are not read, so the cost is a lower bound past this many runs.
 */
export const WORK_ITEM_AGENT_COST_MAX_RUNS = 1_000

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

/**
 * Adds up the estimated AI cost of a Work Item's newest {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs. Each
 * run's usage is attributed like the Work Item's run list (ADR 0061), but read in full: the run list
 * stops one run's read at a bucket bound and reports a lower bound, which would leave out the newest
 * usage of a long or resumed run and keep its Work Item under the limit.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns Estimated cost in millionths of US dollars of the usage that has arrived so far.
 */
export async function readWorkItemAgentCostMicroUsd(directoryId: string, teamId: string, workItemId: string): Promise<number> {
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
  const costs = await mapInOrderWithConcurrency(runs, usageReadConcurrency, (run) => {
    const range = agentUsageRunBucketRange(run)
    return workItemDependencies.agentRunUsage.sumMemberCostMicroUsd(
      directoryId, run.assigneeUserId, run.instanceIdHash, range.from, range.until,
    )
  })
  return costs.reduce((total, cost) => total + cost, 0)
}

/**
 * Compares a Work Item's AI cost with the limit that applies to it, and marks the Work Item when the
 * cost reached the limit, without refusing anything. After a run reports, this lets agents and people
 * learn of the limit before the next run is refused; the active run is not stopped. A Team without a
 * limit reads nothing: a Work Item's own limit only adjusts the Team limit (ADR 0149). A mark already
 * in effect is trusted without reading the runs again; only the Project it recorded is brought up to date.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param projectId - Project the Work Item is assigned to, recorded with a new mark.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @returns How the cost compares with the limit.
 */
export async function markWorkItemAgentCostLimitWhenReached(
  directoryId: string,
  teamId: string,
  workItemId: string,
  projectId: string | undefined,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
): Promise<WorkItemAgentCostLimitCheck> {
  if (settings.workItemCostLimitMicroUsd === undefined) return 'under'
  const store = workItemDependencies.agentRuns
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
  if (await readWorkItemAgentCostMicroUsd(directoryId, teamId, workItemId) < limit) return 'under'
  return await store.markWorkItemCostLimitReached(directoryId, teamId, workItemId, projectId, limit, now) ? 'newly-reached' : 'reached'
}

/**
 * Refuses a new run on a Work Item whose AI cost reached its limit (ADR 0149). The check is not
 * fenced: the cost is an estimate that arrives late, and the Team limit is fenced by the settings
 * revision check of the run's transaction.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item the run would claim.
 * @param projectId - Project the Work Item is assigned to, recorded with a new mark.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @throws AgentRunError conflict with reason `cost_limit_exceeded` when the cost reached the limit.
 */
export async function enforceWorkItemAgentCostLimit(
  directoryId: string,
  teamId: string,
  workItemId: string,
  projectId: string | undefined,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
): Promise<void> {
  if (await markWorkItemAgentCostLimitWhenReached(directoryId, teamId, workItemId, projectId, settings, now) !== 'under') {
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
