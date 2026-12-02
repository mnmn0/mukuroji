import {
  FACTORY_ANALYTICS_MAX_REPORTS_PER_WORK_ITEM,
  FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import {
  classifyAgentRunOutcomes,
  createAgentRunIntegrityError,
  toAgentRunReport,
  type AgentRunFinishedEntry,
  type AgentRunFinishedGroup,
  type AgentRunOutcomeClassification,
  type FactoryAnalyticsReportFacts,
  type StoredAgentRun,
} from '../../modules/agent-runs'
import {
  AnalyticsError,
  MAX_ANALYTICS_AGENT_USAGE_RUNS,
  type AnalyticsAgentRunOutcome,
  type AnalyticsAgentUsage,
  type AnalyticsAgentUsageRun,
} from '../../modules/analytics'
import { isSoftwareFactoryDeployed } from '../../infrastructure/config/software-factory'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { readAgentRunCostAccess, readManagesWholeTeam, type AgentRunCostAccess } from './agent-run-cost-access'
import { readAgentRunUsage } from './agent-run-usage-access'
import { workItemDependencies } from './app-dependencies'
import type { WorkspacePrincipal } from './project-access'

/** Largest page the finished-run index returns. */
const AGENT_USAGE_INDEX_PAGE_SIZE = 100

/**
 * Most finished-run index pages one query reads, across Teams and groups. Runs of Work Items the
 * viewer cannot see still fill index pages, so the pages are bounded on their own.
 */
const MAX_AGENT_USAGE_INDEX_PAGES = 100

/** Concurrent run and usage reads while the usage is assembled. */
const AGENT_USAGE_READ_CONCURRENCY = 10

/** Largest page of reports the Agent Run store returns. */
const AGENT_REPORT_PAGE_SIZE = 100

/** What one Analytics read needs from the Agent Runs that finished in the period. */
export type AnalyticsAgentUsageReadOptions = {
  /** Whether to read each run's telemetry usage, for `agent-tokens` and `agent-cost`. */
  usage: boolean
  /** Whether to read whose estimated cost the viewer may see, for `agent-cost`. */
  cost: boolean
  /** Whether to classify each run's outcome, for the Agent Run outcome metrics (ADR 0126). */
  outcomes: boolean
}

/** Finished-run groups of the index; together they hold every finished run. */
const AGENT_RUN_FINISHED_GROUPS: readonly AgentRunFinishedGroup[] = ['failed', 'other']

/** A finished run of an authorized Work Item, before its usage is read. */
type AgentUsageRunReference = {
  /** Team ID. */
  teamId: string
  /** Finished-run index entry. */
  entry: AgentRunFinishedEntry
}

/**
 * Creates the `413` of a query whose period holds more finished Agent Runs than one query reads.
 *
 * @returns The error.
 */
function createAgentUsageLimitExceededError() {
  return new AnalyticsError(
    413,
    'AnalyticsAgentUsageLimitExceeded',
    `Analytics query has more finished Agent Runs in its period than one query reads (${MAX_ANALYTICS_AGENT_USAGE_RUNS}). Shorten the period or narrow the report scope.`,
  )
}

/**
 * Lists the runs of one Team that finished in the period on authorized Work Items. Fails with `413`
 * once the runs of the whole query pass {@link MAX_ANALYTICS_AGENT_USAGE_RUNS}, instead of adding
 * up a partial total.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemIds - Authorized Work Item IDs of the Team.
 * @param since - Period start, ISO instant.
 * @param until - Period end, ISO instant.
 * @param collected - Runs collected so far across Teams; the Team's runs are appended.
 * @param budget - Index pages left for the whole query; decremented per page read.
 */
async function collectTeamFinishedRuns(
  directoryId: string,
  teamId: string,
  workItemIds: ReadonlySet<string>,
  since: string,
  until: string,
  collected: AgentUsageRunReference[],
  budget: { indexPages: number },
) {
  const sinceAt = Date.parse(since)
  const untilAt = Date.parse(until)
  for (const group of AGENT_RUN_FINISHED_GROUPS) {
    let cursor: string | undefined
    do {
      if (budget.indexPages <= 0) throw createAgentUsageLimitExceededError()
      budget.indexPages -= 1
      const page = await workItemDependencies.agentRuns.listFinishedRunsByTime(
        directoryId,
        teamId,
        group,
        since,
        cursor,
        AGENT_USAGE_INDEX_PAGE_SIZE,
        until,
      )
      for (const entry of page.runs) {
        const finishedAt = Date.parse(entry.finishedAt)
        if (!(finishedAt >= sinceAt && finishedAt <= untilAt) || !workItemIds.has(entry.workItemId)) continue
        collected.push({ teamId, entry })
        if (collected.length > MAX_ANALYTICS_AGENT_USAGE_RUNS) throw createAgentUsageLimitExceededError()
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)
  }
}

/**
 * Reads the telemetry usage of the Agent Runs that finished in the query period on the authorized
 * Work Items (ADR 0061). The estimated cost is read only for the runs the viewer may see it of
 * (ADR 0111), and only when `options.cost` is set. Runs without usage are left out of the usage,
 * but not of the outcomes (ADR 0126), which are read only when `options.outcomes` is set.
 *
 * @param principal - Viewer whose access already bounded `workItems`.
 * @param workItems - Authorized Work Items the query counts; only their runs are read.
 * @param scopeWorkItems - Every authorized Work Item of the query scope. Whose cost the viewer may
 *   see is read among their Teams, the same set the snapshot permission check reads again.
 * @param period - Normalized query period; its end is already capped at the as-of time.
 * @param options - Which parts of the runs the query reads.
 * @param asOf - As-of time of the query, which bounds the Work Items of the cost scope keys.
 * @param costAccess - Whose cost the viewer may see, when the caller already read it for the whole
 *   query; otherwise it is read here when `options.cost` is set.
 * @returns The usage, or undefined when the deployment has no Software factory.
 * @throws AnalyticsError with `413` when the period holds more than
 *   {@link MAX_ANALYTICS_AGENT_USAGE_RUNS} finished runs of the authorized Work Items.
 */
export async function readAuthorizedAnalyticsAgentUsage(
  principal: WorkspacePrincipal,
  workItems: readonly CanonicalWorkItem[],
  scopeWorkItems: readonly CanonicalWorkItem[],
  period: { from: string; to: string },
  options: AnalyticsAgentUsageReadOptions,
  asOf: string,
  costAccess?: AnalyticsAgentCostAccess,
): Promise<AnalyticsAgentUsage | undefined> {
  if (!isSoftwareFactoryDeployed()) return undefined
  const workItemIdsByTeam = new Map<string, Set<string>>()
  for (const item of workItems) {
    const ids = workItemIdsByTeam.get(item.teamId) ?? new Set<string>()
    ids.add(item.id)
    workItemIdsByTeam.set(item.teamId, ids)
  }
  const teams = [...workItemIdsByTeam.entries()].sort(([left], [right]) => left.localeCompare(right))
  const since = new Date(Date.parse(period.from)).toISOString()
  const until = new Date(Date.parse(period.to)).toISOString()
  const references: AgentUsageRunReference[] = []
  const budget = { indexPages: MAX_AGENT_USAGE_INDEX_PAGES }
  for (const [teamId, workItemIds] of teams) {
    await collectTeamFinishedRuns(principal.directoryId, teamId, workItemIds, since, until, references, budget)
  }
  const access = !options.cost ? undefined : costAccess ?? await readAnalyticsAgentCostAccess(principal, scopeWorkItems, asOf)
  const projectIds = new Map(workItems.map((item) => [`${item.teamId}\0${item.id}`, item.assignedProjectId]))
  const outcomes = options.outcomes ? await readAnalyticsAgentRunOutcomes(principal.directoryId, references) : undefined
  const usages = !options.usage ? [] : await mapInOrderWithConcurrency(references, AGENT_USAGE_READ_CONCURRENCY, async ({ teamId, entry }) => {
    const run = await workItemDependencies.agentRuns.getRun(principal.directoryId, teamId, entry.runId)
    // The index is eventually consistent; a run it lists but the table no longer holds adds nothing.
    if (run === undefined) return undefined
    if (run.teamId !== teamId || run.workItemId !== entry.workItemId) throw createAgentRunIntegrityError()
    const finishedAt = run.finishedAt === undefined ? Number.NaN : Date.parse(run.finishedAt)
    if (!Number.isFinite(finishedAt)) return undefined
    const costVisible = access?.teams.get(teamId)?.allows(run, projectIds.get(`${teamId}\0${run.workItemId}`)) ?? false
    const usage = await readAgentRunUsage(principal.directoryId, run, costVisible)
    if (usage === undefined) return undefined
    const usageRun: AnalyticsAgentUsageRun = {
      runId: run.runId,
      finishedAt,
      tokens: usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
      ...(usage.estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd: usage.estimatedCostMicroUsd }),
      costVisible,
      hasMore: usage.hasMore,
      byModel: usage.byModel.map((model) => ({
        model: model.model,
        tokens: model.inputTokens + model.outputTokens + model.cacheReadTokens + model.cacheCreationTokens,
        ...(model.estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd: model.estimatedCostMicroUsd }),
      })),
    }
    return { key: `${teamId}\0${run.workItemId}`, usageRun }
  })
  const runs = new Map<string, AnalyticsAgentUsageRun[]>()
  for (const usage of usages) {
    if (usage === undefined) continue
    const list = runs.get(usage.key) ?? []
    list.push(usage.usageRun)
    runs.set(usage.key, list)
  }
  return {
    runs,
    ...(access === undefined ? {} : { costScopeKeys: access.scopeKeys }),
    ...(outcomes === undefined ? {} : { outcomes }),
  }
}

/**
 * Reads the runs and reports of one Work Item, newest first, up to the Factory analytics bounds.
 * Reports are read only when a completed run has any, since only those decide autonomy.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The runs read keyed by run ID, and the classification of every finished one.
 */
async function readWorkItemRunOutcomes(
  directoryId: string,
  teamId: string,
  workItemId: string,
): Promise<{ runs: Map<string, StoredAgentRun>; classified: Map<string, AgentRunOutcomeClassification> }> {
  const store = workItemDependencies.agentRuns
  const runPage = await store.listWorkItemRuns(directoryId, teamId, workItemId, undefined, FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM)
  if (runPage.runs.some((run) => run.teamId !== teamId || run.workItemId !== workItemId)) throw createAgentRunIntegrityError()
  const reports: FactoryAnalyticsReportFacts[] = []
  if (runPage.runs.some((run) => run.outcome === 'completed' && run.reportCount > 0)) {
    let cursor: string | undefined
    do {
      const limit = Math.min(AGENT_REPORT_PAGE_SIZE, FACTORY_ANALYTICS_MAX_REPORTS_PER_WORK_ITEM - reports.length)
      const page = await store.listWorkItemReports(directoryId, teamId, workItemId, cursor, limit)
      for (const report of page.reports) {
        if (report.workItemId !== workItemId) throw createAgentRunIntegrityError()
        const { runId, sequence, kind, createdAt } = toAgentRunReport(report)
        reports.push({ runId, sequence, kind, createdAt })
      }
      cursor = page.nextCursor
    } while (cursor !== undefined && reports.length < FACTORY_ANALYTICS_MAX_REPORTS_PER_WORK_ITEM)
  }
  return {
    runs: new Map(runPage.runs.map((run) => [run.runId, run])),
    classified: classifyAgentRunOutcomes({ runs: runPage.runs, runsComplete: runPage.nextCursor === undefined, reports }),
  }
}

/**
 * Reads the outcome of every listed finished run, with whether it was rework and whether it
 * completed on its own (ADR 0126). The run history is read once per Work Item. A run older than
 * the history read is still counted by its outcome, with its rework unknown and its autonomy
 * decided from its own row.
 *
 * @param directoryId - Workspace ID.
 * @param references - Finished runs of the period on the authorized Work Items.
 * @returns Outcomes keyed by Team-qualified Work Item key.
 */
async function readAnalyticsAgentRunOutcomes(
  directoryId: string,
  references: readonly AgentUsageRunReference[],
): Promise<Map<string, AnalyticsAgentRunOutcome[]>> {
  const byWorkItem = new Map<string, { teamId: string; workItemId: string; entries: AgentRunFinishedEntry[] }>()
  for (const { teamId, entry } of references) {
    const key = `${teamId}\0${entry.workItemId}`
    const group = byWorkItem.get(key) ?? { teamId, workItemId: entry.workItemId, entries: [] }
    group.entries.push(entry)
    byWorkItem.set(key, group)
  }
  const groups = [...byWorkItem.entries()].sort(([left], [right]) => left.localeCompare(right))
  const read = await mapInOrderWithConcurrency(groups, AGENT_USAGE_READ_CONCURRENCY, async ([key, group]) => {
    const history = await readWorkItemRunOutcomes(directoryId, group.teamId, group.workItemId)
    const outcomes = await mapInOrderWithConcurrency(group.entries, AGENT_USAGE_READ_CONCURRENCY, async (entry) => {
      // Runs older than the history read are read one by one.
      const run = history.runs.get(entry.runId) ?? await workItemDependencies.agentRuns.getRun(directoryId, group.teamId, entry.runId)
      // The index is eventually consistent; a run it lists but the table no longer holds adds nothing.
      if (run === undefined || run.state !== 'finished' || run.outcome === undefined) return undefined
      if (run.teamId !== group.teamId || run.workItemId !== group.workItemId) throw createAgentRunIntegrityError()
      const finishedAt = run.finishedAt === undefined ? Number.NaN : Date.parse(run.finishedAt)
      if (!Number.isFinite(finishedAt)) return undefined
      // A run older than the history has no previous run read, but its own row may still decide autonomy.
      const classification = history.classified.get(run.runId) ??
        classifyAgentRunOutcomes({ runs: [run], runsComplete: false, reports: [] }).get(run.runId) ?? {}
      const outcome: AnalyticsAgentRunOutcome = { runId: run.runId, finishedAt, outcome: run.outcome, ...classification }
      return outcome
    })
    const entry: [string, AnalyticsAgentRunOutcome[]] = [key, outcomes.flatMap((outcome) => outcome === undefined ? [] : [outcome])]
    return entry
  })
  return new Map(read)
}

/** Whose estimated Agent Run cost the viewer may see among the Teams of an Analytics scope. */
export type AnalyticsAgentCostAccess = {
  /** Decision of each Team of the scope. */
  teams: ReadonlyMap<string, AgentRunCostAccess>
  /** Teams the viewer manages as a whole, whose Work Item unit costs they may see (ADR 0126). */
  wholeTeamIds: ReadonlySet<string>
  /** Scope keys of every Team, sorted, for the snapshot permission scope. */
  scopeKeys: string[]
}

/**
 * Reads whose estimated Agent Run cost the viewer may see among the Teams of the given Work Items
 * (ADR 0111), also for the permission check of a stored `agent-cost` snapshot.
 *
 * @param principal - Viewer.
 * @param workItems - Currently authorized Work Items of the query scope.
 * @param asOf - As-of time of the query; like the scope hash's Work Item keys, only Work Items created
 *   by then add their Team and their key.
 * @returns The decision of each Team and the keys of the whole scope, including the Work Items now
 *   in a Project the viewer manages without managing the Team.
 */
export async function readAnalyticsAgentCostAccess(
  principal: WorkspacePrincipal,
  workItems: readonly CanonicalWorkItem[],
  asOf: string,
): Promise<AnalyticsAgentCostAccess> {
  // Like the scope hash's Work Item keys, only Work Items created by the as-of time count, so a later
  // Work Item does not change a stored snapshot's scope.
  const asOfMs = Date.parse(asOf)
  const scoped = workItems.filter((item) => {
    const createdAt = Date.parse(item.createdAt)
    return Number.isFinite(createdAt) && createdAt <= asOfMs
  })
  const teamIds = [...new Set(scoped.map((item) => item.teamId))].sort()
  const decisions = await mapInOrderWithConcurrency(teamIds, AGENT_USAGE_READ_CONCURRENCY, async (teamId) => {
    const decision: [string, AgentRunCostAccess, boolean] = [
      teamId,
      await readAgentRunCostAccess(principal, teamId),
      await readManagesWholeTeam(principal, teamId),
    ]
    return decision
  })
  const teams = new Map(decisions.map(([teamId, access]) => [teamId, access]))
  const wholeTeamIds = new Set(decisions.flatMap(([teamId, , wholeTeam]) => wholeTeam ? [teamId] : []))
  // A Project manager's view depends on which Work Items are in the managed Projects now, so moving
  // a Work Item out of them must change the snapshot scope too.
  const managedWorkItemKeys = scoped.flatMap((item) => {
    const access = teams.get(item.teamId)
    return access !== undefined && !access.coversTeam && access.managesProject(item.assignedProjectId)
      ? [`work-item:${item.teamId}\0${item.id}`]
      : []
  })
  return {
    teams,
    wholeTeamIds,
    // The whole-Team keys bind a Work Item cost snapshot to the Teams whose costs it shows.
    scopeKeys: [
      ...decisions.flatMap(([, access]) => access.scopeKeys),
      ...[...wholeTeamIds].map((teamId) => `whole-team:${teamId}`),
      ...managedWorkItemKeys,
    ].sort(),
  }
}
