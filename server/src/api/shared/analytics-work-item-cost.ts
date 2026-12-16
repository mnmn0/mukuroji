import {
  DEFAULT_WORKSPACE_CURRENCY,
  FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import { createAgentRunIntegrityError, type StoredAgentRun } from '../../modules/agent-runs'
import {
  AnalyticsError,
  MAX_ANALYTICS_AGENT_USAGE_RUNS,
  MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES,
  MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS,
  type AnalyticsWorkItemCost,
  type AnalyticsWorkItemCosts,
} from '../../modules/analytics'
import { isSoftwareFactoryDeployed } from '../../infrastructure/config/software-factory'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { readAgentRunUsage } from './agent-run-usage-access'
import { readAnalyticsAgentCostAccess, type AnalyticsAgentCostAccess } from './analytics-agent-usage'
import { requireAppDependencies, workItemDependencies, workspaceDependencies } from './app-dependencies'
import type { WorkspacePrincipal } from './project-access'

/** Concurrent Work Item and run reads while the AI cost is assembled. */
const WORK_ITEM_COST_READ_CONCURRENCY = 10

/**
 * Creates the `413` of a query whose cost scope is larger than one query reads.
 *
 * @param what - What passed its limit.
 * @returns The error.
 */
function createWorkItemCostLimitExceededError(what: string) {
  return new AnalyticsError(
    413,
    'AnalyticsWorkItemCostLimitExceeded',
    `Analytics query has ${what} than one query reads for the Work Item cost. Shorten the period or narrow the report scope.`,
  )
}

/**
 * Reads the number of decimals of a currency's minor unit.
 *
 * @param currency - ISO 4217 currency code.
 * @returns The number of decimals, 2 when the runtime does not know the currency.
 */
export function readCurrencyFractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  } catch {
    return 2
  }
}

/**
 * Creates an empty cost.
 *
 * @returns A cost of zero.
 */
function createEmptyCost(): AnalyticsWorkItemCost {
  return { laborCostMinor: 0, otherCurrencyEntries: 0, agentCostMicroUsd: 0, agentCostLowerBound: false }
}

/**
 * Reads the minutes of a time entry worked by the as-of time. An entry that runs past it counts only
 * up to it, rounded up to a minute like the time tracking duration.
 *
 * @param entry - Time entry.
 * @param entry.startAt - Start instant, ISO 8601.
 * @param entry.endAt - End instant, ISO 8601.
 * @param entry.durationMinutes - Recorded duration in minutes.
 * @param asOf - As-of time in epoch milliseconds.
 * @returns Minutes worked by the as-of time.
 */
function clipEntryMinutesAt(entry: { startAt: string; endAt: string; durationMinutes: number }, asOf: number): number {
  const start = Date.parse(entry.startAt)
  const end = Date.parse(entry.endAt)
  if (!(end > asOf)) return entry.durationMinutes
  return asOf > start ? Math.ceil((asOf - start) / 60_000) : 0
}

/**
 * Adds the billable cost of a Team's time entries to the completed Work Items they were recorded on.
 * Entries are read from the earliest creation of those Work Items to the as-of time, and an entry
 * counts for the part worked by then (ADR 0126, the same cost as the budget actuals of ADR 0054).
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItems - Completed Work Items of the Team.
 * @param currency - Workspace currency; entries in another currency are only counted.
 * @param asOf - As-of time of the query.
 * @param costs - Costs keyed by Team-qualified Work Item key; updated in place.
 * @throws AnalyticsError with `413` when the Team has more entries than one query reads.
 */
async function addTeamLaborCosts(
  directoryId: string,
  teamId: string,
  workItems: readonly CanonicalWorkItem[],
  currency: string,
  asOf: string,
  costs: Map<string, AnalyticsWorkItemCost>,
) {
  const ids = new Set(workItems.map((item) => item.id))
  const createdAt = Math.min(...workItems.map((item) => Date.parse(item.createdAt)).filter(Number.isFinite))
  const asOfMs = Date.parse(asOf)
  if (!Number.isFinite(createdAt) || !(createdAt < asOfMs)) return
  const entries = await requireAppDependencies().timeTracking.timeTrackingService.listAllEntries({
    workspaceId: directoryId,
    teamId,
    from: new Date(createdAt).toISOString(),
    to: asOf,
    includeUnassigned: true,
    limit: MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES + 1,
  })
  if (entries.length > MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES) {
    throw createWorkItemCostLimitExceededError(`more than ${MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES} time entries in one Team`)
  }
  for (const entry of entries) {
    if (entry.workItemId === undefined || !ids.has(entry.workItemId) || Date.parse(entry.startAt) > asOfMs) continue
    if (!entry.billable || entry.hourlyRateMinor === undefined) continue
    const minutes = clipEntryMinutesAt(entry, asOfMs)
    if (minutes === 0) continue
    const key = `${teamId}\0${entry.workItemId}`
    const cost = costs.get(key) ?? createEmptyCost()
    if (entry.currency === currency) {
      cost.laborCostMinor += Math.round((minutes / 60) * entry.hourlyRateMinor)
    } else {
      cost.otherCurrencyEntries += 1
    }
    costs.set(key, cost)
  }
}

/** Agent Runs of one completed Work Item that finished by the as-of time, as far as they were read. */
type WorkItemFinishedRuns = {
  /** Completed Work Item. */
  item: CanonicalWorkItem
  /** Runs that finished by the as-of time, newest first. */
  finished: StoredAgentRun[]
  /** Whether the Work Item has more runs than one read returns. */
  hasMore: boolean
}

/**
 * Lists the Agent Runs of one Work Item that finished by the as-of time. The newest runs are read
 * up to the Factory analytics bound; more runs make its AI cost a lower bound.
 *
 * @param directoryId - Workspace ID.
 * @param item - Completed Work Item.
 * @param asOf - As-of time of the query in epoch milliseconds.
 * @returns The finished runs.
 */
async function listWorkItemFinishedRuns(directoryId: string, item: CanonicalWorkItem, asOf: number): Promise<WorkItemFinishedRuns> {
  const page = await workItemDependencies.agentRuns.listWorkItemRuns(
    directoryId,
    item.teamId,
    item.id,
    undefined,
    FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM,
  )
  if (page.runs.some((run) => run.teamId !== item.teamId || run.workItemId !== item.id)) throw createAgentRunIntegrityError()
  const finished = page.runs.filter((run) =>
    run.state === 'finished' && run.finishedAt !== undefined && Date.parse(run.finishedAt) <= asOf
  )
  return { item, finished, hasMore: page.nextCursor !== undefined }
}

/**
 * Adds the estimated cost of the Agent Runs that finished by the as-of time to the completed Work
 * Items. At most {@link MAX_ANALYTICS_AGENT_USAGE_RUNS} runs are read in one query, the same bound as
 * `agent-tokens` and `agent-cost`.
 *
 * @param directoryId - Workspace ID.
 * @param items - Completed Work Items of the managed Teams.
 * @param asOf - As-of time of the query in epoch milliseconds.
 * @param costs - Costs keyed by Team-qualified Work Item key; updated in place.
 * @throws AnalyticsError with `413` when the Work Items have more finished runs than one query reads.
 */
async function addAgentCosts(
  directoryId: string,
  items: readonly CanonicalWorkItem[],
  asOf: number,
  costs: Map<string, AnalyticsWorkItemCost>,
) {
  const listed = await mapInOrderWithConcurrency(items, WORK_ITEM_COST_READ_CONCURRENCY, (item) =>
    listWorkItemFinishedRuns(directoryId, item, asOf))
  const runCount = listed.reduce((count, { finished }) => count + finished.length, 0)
  if (runCount > MAX_ANALYTICS_AGENT_USAGE_RUNS) {
    throw createWorkItemCostLimitExceededError(`more than ${MAX_ANALYTICS_AGENT_USAGE_RUNS} finished Agent Runs`)
  }
  const references = listed.flatMap(({ item, finished }) => finished.map((run) => ({ item, run })))
  const usages = await mapInOrderWithConcurrency(references, WORK_ITEM_COST_READ_CONCURRENCY, ({ run }) =>
    readAgentRunUsage(directoryId, run, true))
  for (const { item, finished, hasMore } of listed) {
    if (finished.length === 0 && !hasMore) continue
    const key = `${item.teamId}\0${item.id}`
    const cost = costs.get(key) ?? createEmptyCost()
    if (hasMore) cost.agentCostLowerBound = true
    costs.set(key, cost)
  }
  references.forEach(({ item }, index) => {
    const usage = usages[index]
    if (usage === undefined) return
    const cost = costs.get(`${item.teamId}\0${item.id}`)
    if (cost === undefined) return
    cost.agentCostMicroUsd += usage.estimatedCostMicroUsd ?? 0
    if (usage.hasMore) cost.agentCostLowerBound = true
  })
}

/**
 * Reads what each Work Item completed in the query period cost, for the Teams whose costs the viewer
 * may see: those they manage as a whole, like the rate card (ADR 0054, ADR 0126). Managing every
 * Project of a Team is not enough. The labor cost comes from the Teams' time entries, and the AI
 * cost from the Work Items' Agent Runs where the Software factory is deployed.
 *
 * @param principal - Viewer whose access already bounded `completed`.
 * @param completed - Authorized Work Items effectively completed in the query period.
 * @param scopeWorkItems - Every authorized Work Item of the query scope, for the cost scope keys.
 * @param asOf - As-of time of the query.
 * @param costAccess - Whose cost the viewer may see, when the caller already read it for the whole
 *   query, so an `agent-cost` widget and these costs share one decision and one snapshot scope.
 * @returns The costs.
 * @throws AnalyticsError with `413` when the managed Teams completed more than
 *   {@link MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS} Work Items, a Team has more time entries than
 *   {@link MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES}, or the Work Items have more finished runs than
 *   {@link MAX_ANALYTICS_AGENT_USAGE_RUNS}.
 */
export async function readAuthorizedAnalyticsWorkItemCosts(
  principal: WorkspacePrincipal,
  completed: readonly CanonicalWorkItem[],
  scopeWorkItems: readonly CanonicalWorkItem[],
  asOf: string,
  costAccess?: AnalyticsAgentCostAccess,
): Promise<AnalyticsWorkItemCosts> {
  const access = costAccess ?? await readAnalyticsAgentCostAccess(principal, scopeWorkItems, asOf)
  const managedTeamIds = access.wholeTeamIds
  const counted = completed.filter((item) => managedTeamIds.has(item.teamId))
  if (counted.length > MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS) {
    throw createWorkItemCostLimitExceededError(`more than ${MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS} completed Work Items`)
  }
  const currency = (await workspaceDependencies.tenantAdministration.getProfile(principal.directoryId))?.defaultCurrency ??
    DEFAULT_WORKSPACE_CURRENCY
  const costs = new Map<string, AnalyticsWorkItemCost>()
  const byTeam = new Map<string, CanonicalWorkItem[]>()
  for (const item of counted) byTeam.set(item.teamId, [...(byTeam.get(item.teamId) ?? []), item])
  for (const [teamId, items] of [...byTeam].sort(([left], [right]) => left.localeCompare(right))) {
    await addTeamLaborCosts(principal.directoryId, teamId, items, currency, asOf, costs)
  }
  const agentCostRead = isSoftwareFactoryDeployed()
  if (agentCostRead) {
    await addAgentCosts(principal.directoryId, counted, Date.parse(asOf), costs)
  }
  return {
    currency,
    currencyFractionDigits: readCurrencyFractionDigits(currency),
    managedTeamIds,
    workItems: costs,
    agentCostRead,
    costScopeKeys: access.scopeKeys,
  }
}
