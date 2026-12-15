import {
  agentUsageRunBucketRange,
  createAgentRunCostLimitExceededError,
  createAgentRunCostStillCountingError,
  formatUsageBucketStart,
  isWorkItemCostLimitReached,
  resolveWorkItemCostLimit,
  type StoredAgentRun,
  type WorkItemAgentCostRunCheckpoint,
} from '../../modules/agent-runs'
import type { AgentSettings } from '@mukuroji/contracts'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { workItemDependencies } from './app-dependencies'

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
 * timeout. A check that spends the budget under the limit saves how far it read, and the next check
 * reads on from there.
 */
export const WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES = 20

/**
 * Minutes before a check by which a usage bucket must have ended for the check to save a checkpoint
 * at one of its rows (ADR 0149). Later checks never read the rows up to a checkpoint again, so usage
 * stored at or before it afterwards, as a new row or added to an existing one, is not counted. Usage
 * is stamped by the agent's clock: the receiver accepts clocks up to 5 minutes ahead, the same skew is
 * allowed behind, and 10 more minutes cover an export interval of up to a minute and the exporter's
 * retries. Usage stored within 15 minutes of its time is therefore always counted; usage stored later,
 * which the receiver accepts for 7 days, is missed if a check saved a checkpoint past its bucket first.
 *
 * Every check reads the newer rows again: 15 minutes, and up to 5 ahead, are about 120 rows per
 * instance and model of the member. A page of about 1,700 rows holds them for 14 instance and model
 * pairs, and the page budget for more than 280, so reading them again does not keep a check counting.
 */
export const WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES = 15

/** Runs read in one page of a Work Item's run history. */
const runPageSize = 100

/** Concurrent usage reads while a Work Item's cost is added up. */
const usageReadConcurrency = 10

/**
 * Comparison of a Work Item's AI cost with its limit: no limit applies or the cost is under it, the
 * cost reached it and this check placed a new mark, the cost reached it and the mark was already
 * there, or the cost read so far is under the limit but the page budget stopped the read before every
 * run was read to its end (`counting`). A check that is still counting saved how far it read, so the
 * next check reads on from there.
 */
export type WorkItemAgentCostLimitCheck = 'under' | 'newly-reached' | 'reached' | 'counting'

/**
 * Lists a Work Item's newest {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The runs, newest first.
 */
async function listCostedWorkItemRuns(directoryId: string, teamId: string, workItemId: string): Promise<StoredAgentRun[]> {
  const runs: StoredAgentRun[] = []
  let cursor: string | undefined
  do {
    const page = await workItemDependencies.agentRuns.listWorkItemRuns(
      directoryId, teamId, workItemId, cursor, Math.min(runPageSize, WORK_ITEM_AGENT_COST_MAX_RUNS - runs.length),
    )
    runs.push(...page.runs)
    cursor = page.nextCursor
  } while (cursor !== undefined && runs.length < WORK_ITEM_AGENT_COST_MAX_RUNS)
  return runs
}

/**
 * Compares the estimated AI cost of a Work Item's newest {@link WORK_ITEM_AGENT_COST_MAX_RUNS} runs with
 * a limit. Each run's usage is attributed like the Work Item's run list (ADR 0061), but not stopped at
 * the run list's bucket bound, which would leave out the newest usage of a long or resumed run. A run's
 * range holds the rows of all of its member's instances, and an active or stalled run's range has no
 * end, so the reads stop once the cost reaches the limit or once
 * {@link WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES} pages past the runs' first pages were read.
 *
 * Each run's read starts where the saved progress of earlier checks left it, and the run's checkpoint
 * moves to the end of each page whose last bucket ended {@link WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES}
 * before the check, so a check that the budget stopped leaves the next one less to read. Newer rows,
 * where late telemetry still arrives and other instances with fast clocks write ahead, are read again
 * by every check. A check that moved a checkpoint saves the progress.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param limitMicroUsd - Limit the cost is compared with; no page is read once the cost reached it.
 * @param now - Time of the check, recorded with the saved progress.
 * @returns `reached` once the cost reached the limit, `under` when every run was read to its end under
 * it, and `counting` when the page budget stopped the read under it.
 */
async function compareWorkItemAgentCost(
  directoryId: string,
  teamId: string,
  workItemId: string,
  limitMicroUsd: number,
  now: Date,
): Promise<'under' | 'reached' | 'counting'> {
  const store = workItemDependencies.agentRuns
  const [runs, progress] = await Promise.all([
    listCostedWorkItemRuns(directoryId, teamId, workItemId),
    store.getWorkItemCostReadProgress(directoryId, teamId, workItemId),
  ])
  const saved = new Map(progress?.runs.map((checkpoint) => [checkpoint.runId, checkpoint]))
  // Usage sort keys begin with the bucket start (`bucketStart#instanceIdHash#model`), so a key sorts
  // before this bucket start exactly when its bucket ended at least the margin before the check.
  const settledBefore = formatUsageBucketStart(now.getTime() - WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES * 60_000)
  // Shared by the concurrent run reads; each looks at them before it asks for another page.
  let costMicroUsd = 0
  let followUpPagesLeft = WORK_ITEM_AGENT_COST_MAX_FOLLOW_UP_PAGES
  let stoppedByPageBudget = false
  const checkpoints = await mapInOrderWithConcurrency(runs, usageReadConcurrency, async (run) => {
    const range = agentUsageRunBucketRange(run)
    const previous = saved.get(run.runId)
    // A run closed after it was read may end before its checkpoint; then it is read from the start.
    let checkpoint = previous !== undefined && previous.recordKey >= range.from &&
      (range.until === undefined || previous.recordKey < range.until)
      ? previous
      : undefined
    if (costMicroUsd >= limitMicroUsd) return checkpoint
    let runCostMicroUsd = checkpoint?.costMicroUsd ?? 0
    costMicroUsd += runCostMicroUsd
    if (costMicroUsd >= limitMicroUsd) return checkpoint
    const pages = workItemDependencies.agentRunUsage.readMemberCostPages(
      directoryId, run.assigneeUserId, run.instanceIdHash, range.from, range.until, checkpoint?.recordKey,
    )
    for await (const page of pages) {
      costMicroUsd += page.costMicroUsd
      runCostMicroUsd += page.costMicroUsd
      if (page.resumeAfter === undefined) break
      // Page ends come in key order, so the checkpoint stays at the newest one old enough to keep.
      if (page.resumeAfter < settledBefore) checkpoint = { runId: run.runId, recordKey: page.resumeAfter, costMicroUsd: runCostMicroUsd }
      if (costMicroUsd >= limitMicroUsd) break
      if (followUpPagesLeft === 0) {
        stoppedByPageBudget = true
        break
      }
      followUpPagesLeft -= 1
    }
    return checkpoint
  })
  const kept = checkpoints.filter((checkpoint): checkpoint is WorkItemAgentCostRunCheckpoint => checkpoint !== undefined)
  // A Work Item whose runs each fit in one page never has a checkpoint, so its checks write nothing.
  if (kept.some((checkpoint) => saved.get(checkpoint.runId)?.recordKey !== checkpoint.recordKey)) {
    // A save that loses to a concurrent check leaves that check's progress, which only means more to
    // read next time: each checkpoint holds the cost up to its own key, so nothing is counted twice.
    await store.saveWorkItemCostReadProgress(directoryId, teamId, workItemId, kept, progress?.revision ?? 0, now)
  }
  if (costMicroUsd >= limitMicroUsd) return 'reached'
  return stoppedByPageBudget ? 'counting' : 'under'
}

/**
 * Compares a Work Item's AI cost with the limit that applies to it, and marks the Work Item when the
 * cost reached the limit, without refusing anything. After a run reports, this lets agents and people
 * learn of the limit before the next run is refused; the active run is not stopped. A Team without a
 * limit reads nothing: a Work Item's own limit only adjusts the Team limit (ADR 0149). A mark already
 * in effect is trusted without reading the runs again; only the Project it recorded is brought up to date.
 * A check that is still counting places no mark; it only saved how far it read.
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
  const comparison = await compareWorkItemAgentCost(directoryId, teamId, workItemId, limit, now)
  if (comparison !== 'reached') return comparison
  return await store.markWorkItemCostLimitReached(directoryId, teamId, workItemId, projectId, limit, now) ? 'newly-reached' : 'reached'
}

/**
 * Refuses a new run on a Work Item whose AI cost reached its limit (ADR 0149). The check is not
 * fenced: the cost is an estimate that arrives late, and the Team limit is fenced by the settings
 * revision check of the run's transaction. A check that is still counting does not let the run start
 * on a partial cost; it fails as retryable, and each retry reads on from where it stopped.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item the run would claim.
 * @param projectId - Project the Work Item is assigned to, recorded with a new mark.
 * @param settings - Team Agent settings read for the request.
 * @param now - Time of the check.
 * @throws AgentRunError conflict with reason `cost_limit_exceeded` when the cost reached the limit, and
 * retryable `temporarily_unavailable` while the cost is still being counted.
 */
export async function enforceWorkItemAgentCostLimit(
  directoryId: string,
  teamId: string,
  workItemId: string,
  projectId: string | undefined,
  settings: Pick<AgentSettings, 'workItemCostLimitMicroUsd'>,
  now: Date,
): Promise<void> {
  const check = await markWorkItemAgentCostLimitWhenReached(directoryId, teamId, workItemId, projectId, settings, now)
  if (check === 'counting') throw createAgentRunCostStillCountingError()
  if (check !== 'under') throw createAgentRunCostLimitExceededError()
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
