import {
  DEFAULT_WORKSPACE_CURRENCY,
  FACTORY_ANALYTICS_MAX_RUNS_PER_WORK_ITEM,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import { createAgentRunIntegrityError } from '../../modules/agent-runs'
import {
  AnalyticsError,
  MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES,
  MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS,
  type AnalyticsWorkItemCost,
  type AnalyticsWorkItemCosts,
} from '../../modules/analytics'
import { isSoftwareFactoryDeployed } from '../../infrastructure/config/software-factory'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { readAgentRunUsage } from './agent-run-usage-access'
import { readAnalyticsAgentCostAccess } from './analytics-agent-usage'
import { requireAppDependencies, workItemDependencies, workspaceDependencies } from './app-dependencies'
import type { WorkspacePrincipal } from './project-access'

/** Concurrent Work Item reads while the AI cost is assembled. */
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
function readCurrencyFractionDigits(currency: string): number {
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
 * Adds the billable cost of a Team's time entries to the completed Work Items they were recorded on.
 * Entries are read from the earliest creation of those Work Items to the as-of time, and an entry
 * counts when it started by then (ADR 0126, the same cost as the budget actuals of ADR 0054).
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
    if (!entry.billable || entry.hourlyRateMinor === undefined || entry.durationMinutes === 0) continue
    const key = `${teamId}\0${entry.workItemId}`
    const cost = costs.get(key) ?? createEmptyCost()
    if (entry.currency === currency) {
      cost.laborCostMinor += Math.round((entry.durationMinutes / 60) * entry.hourlyRateMinor)
    } else {
      cost.otherCurrencyEntries += 1
    }
    costs.set(key, cost)
  }
}

/**
 * Adds the estimated cost of the Agent Runs that finished by the as-of time to one Work Item. The
 * newest runs are read up to the Factory analytics bound; more runs make the cost a lower bound.
 *
 * @param directoryId - Workspace ID.
 * @param item - Completed Work Item.
 * @param asOf - As-of time of the query.
 * @param costs - Costs keyed by Team-qualified Work Item key; updated in place.
 */
async function addWorkItemAgentCost(
  directoryId: string,
  item: CanonicalWorkItem,
  asOf: number,
  costs: Map<string, AnalyticsWorkItemCost>,
) {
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
  if (finished.length === 0 && page.nextCursor === undefined) return
  const key = `${item.teamId}\0${item.id}`
  const cost = costs.get(key) ?? createEmptyCost()
  if (page.nextCursor !== undefined) cost.agentCostLowerBound = true
  const usages = await mapInOrderWithConcurrency(finished, WORK_ITEM_COST_READ_CONCURRENCY, (run) =>
    readAgentRunUsage(directoryId, run, true))
  for (const usage of usages) {
    if (usage === undefined) continue
    cost.agentCostMicroUsd += usage.estimatedCostMicroUsd ?? 0
    if (usage.hasMore) cost.agentCostLowerBound = true
  }
  costs.set(key, cost)
}

/**
 * Reads what each Work Item completed in the query period cost, for the Teams whose costs the viewer
 * may see: a Workspace administrator sees every Team, a Team manager their Team (ADR 0126). The
 * labor cost comes from the Teams' time entries, and the AI cost from the Work Items' Agent Runs
 * where the Software factory is deployed.
 *
 * @param principal - Viewer whose access already bounded `completed`.
 * @param completed - Authorized Work Items effectively completed in the query period.
 * @param scopeWorkItems - Every authorized Work Item of the query scope, for the cost scope keys.
 * @param asOf - As-of time of the query.
 * @returns The costs.
 * @throws AnalyticsError with `413` when the managed Teams completed more than
 *   {@link MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS} Work Items, or a Team has more time entries than
 *   {@link MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES}.
 */
export async function readAuthorizedAnalyticsWorkItemCosts(
  principal: WorkspacePrincipal,
  completed: readonly CanonicalWorkItem[],
  scopeWorkItems: readonly CanonicalWorkItem[],
  asOf: string,
): Promise<AnalyticsWorkItemCosts> {
  const access = await readAnalyticsAgentCostAccess(principal, scopeWorkItems, asOf)
  const managedTeamIds = new Set([...access.teams].flatMap(([teamId, decision]) => decision.coversTeam ? [teamId] : []))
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
    const asOfMs = Date.parse(asOf)
    await mapInOrderWithConcurrency(counted, WORK_ITEM_COST_READ_CONCURRENCY, (item) =>
      addWorkItemAgentCost(principal.directoryId, item, asOfMs, costs))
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
