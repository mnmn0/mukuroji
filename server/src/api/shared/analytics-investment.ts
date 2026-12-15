import {
  DEFAULT_WORKSPACE_CURRENCY,
  DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
  UNCLASSIFIED_INVESTMENT_GROUP_KEY,
  type AnalyticsFilter,
} from '@mukuroji/contracts'
import {
  AnalyticsError,
  MAX_ANALYTICS_INVESTMENT_TEAMS,
  type AnalyticsInvestment,
  type AnalyticsInvestmentCategory,
  type AnalyticsInvestmentCell,
} from '../../modules/analytics'
import { mapInOrderWithConcurrency } from './agent-run-access'
import type { AnalyticsAgentCostAccess } from './analytics-agent-usage'
import { readCurrencyFractionDigits } from './analytics-work-item-cost'
import { requireAppDependencies, workspaceDependencies } from './app-dependencies'
import type { WorkspacePrincipal } from './project-access'

/** Concurrent Team reads while the time by investment category is assembled. */
const INVESTMENT_READ_CONCURRENCY = 4

/**
 * Reads the time the Teams of an Analytics scope recorded in the query period, by investment
 * category (ADR 0150). Only Teams the viewer manages as a whole count, the access that reads a
 * Team's investment assignments (ADR 0116) and its costs (ADR 0126). Each Team is read with the same
 * report as the time report grouped by investment category, over every member's entries, so the
 * figures match it for the same period and Projects.
 *
 * @param principal - Viewer.
 * @param filter - Query filter; its period and Projects bound the entries.
 * @param asOf - As-of time of the query; entries starting after it are not read.
 * @param timeZone - Query timezone.
 * @param costAccess - Whose cost the viewer may see among the Teams of the scope, read once for the query.
 * @returns The time by investment category.
 * @throws AnalyticsError with `413` when the viewer manages more than
 *   {@link MAX_ANALYTICS_INVESTMENT_TEAMS} Teams of the scope.
 */
export async function readAuthorizedAnalyticsInvestment(
  principal: WorkspacePrincipal,
  filter: Pick<AnalyticsFilter, 'period' | 'projectIds'>,
  asOf: string,
  timeZone: string,
  costAccess: AnalyticsAgentCostAccess,
): Promise<AnalyticsInvestment> {
  const measuredTeamIds = [...costAccess.wholeTeamIds].sort()
  if (measuredTeamIds.length > MAX_ANALYTICS_INVESTMENT_TEAMS) {
    throw new AnalyticsError(
      413,
      'AnalyticsInvestmentLimitExceeded',
      `Analytics investment categories cover at most ${MAX_ANALYTICS_INVESTMENT_TEAMS} Teams in one query. Narrow the report to fewer Teams.`,
    )
  }
  const profile = await workspaceDependencies.tenantAdministration.getProfile(principal.directoryId)
  const settings = profile?.investmentCategories ?? DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS
  const currency = profile?.defaultCurrency ?? DEFAULT_WORKSPACE_CURRENCY
  const categories: AnalyticsInvestmentCategory[] = [
    ...settings.categories.map((category) => ({ key: category.key, label: category.label ?? category.key, group: category.group })),
    { key: UNCLASSIFIED_INVESTMENT_GROUP_KEY, label: UNCLASSIFIED_INVESTMENT_GROUP_KEY, group: UNCLASSIFIED_INVESTMENT_GROUP_KEY },
  ]
  const from = filter.period.from
  const to = new Date(Math.min(Date.parse(filter.period.to), Date.parse(asOf))).toISOString()
  const cells: AnalyticsInvestmentCell[] = Date.parse(to) > Date.parse(from)
    ? (await mapInOrderWithConcurrency(measuredTeamIds, INVESTMENT_READ_CONCURRENCY, async (teamId) => {
        const summary = await requireAppDependencies().timeTracking.timeTrackingService.createSummary({
          workspaceId: principal.directoryId,
          teamId,
          from,
          to,
          timeZone,
          groupBy: 'investment',
          includeCosts: true,
          viewer: { userId: principal.userKey, canManage: true, includeAllMembers: true },
          ...(filter.projectIds === undefined ? {} : { filterProjectIds: new Set(filter.projectIds) }),
        })
        return summary.groups.map((group): AnalyticsInvestmentCell => ({
          teamId,
          categoryKey: group.key,
          minutes: group.minutes,
          costMinorByCurrency: group.actualCostByCurrency ?? {},
        }))
      })).flat()
    : []
  // A key the Workspace no longer lists still counts; it is named by its key, outside Capex and Opex.
  for (const key of new Set(cells.map((cell) => cell.categoryKey))) {
    if (!categories.some((category) => category.key === key)) {
      categories.splice(categories.length - 1, 0, { key, label: key, group: UNCLASSIFIED_INVESTMENT_GROUP_KEY })
    }
  }
  return {
    categories,
    personMonthHours: settings.personMonthHours,
    currency,
    currencyFractionDigits: readCurrencyFractionDigits(currency),
    measuredTeamIds,
    unmeasuredTeamCount: costAccess.teams.size - measuredTeamIds.filter((teamId) => costAccess.teams.has(teamId)).length,
    cells,
    costScopeKeys: costAccess.scopeKeys,
  }
}
