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
import { readManagesWholeTeam } from './agent-run-cost-access'
import { readCurrencyFractionDigits } from './analytics-work-item-cost'
import { requireAppDependencies, workspaceDependencies } from './app-dependencies'
import type { WorkspacePrincipal } from './project-access'

/** Concurrent Team reads while the time by investment category is assembled. */
const INVESTMENT_READ_CONCURRENCY = 4

/** The Teams of a report scope whose time the investment metrics count (ADR 0150). */
export type AnalyticsInvestmentTeamAccess = {
  /** Teams the viewer manages as a whole, sorted; only their time counts. */
  measuredTeamIds: string[]
  /** Teams of the scope the viewer does not manage as a whole. */
  unmeasuredTeamCount: number
  /** Keys of the scope's Teams and of the measured ones, sorted, that the snapshot permission scope fixes. */
  teamScopeKeys: string[]
}

/**
 * Decides which Teams of a report scope the investment metrics count: the Teams the viewer manages
 * as a whole, the access that reads a Team's investment assignments (ADR 0116) and its costs (ADR 0126).
 * The scope is the report's Team and Project scope without its Work Item list, so a Team counts
 * whether or not the report reads any of its Work Items.
 *
 * @param principal - Viewer.
 * @param scopeTeamIds - Teams of the report's Team and Project scope.
 * @returns The measured Teams, the count left out, and the keys the snapshot scope fixes.
 * @throws AnalyticsError with `413` when the viewer manages more than
 *   {@link MAX_ANALYTICS_INVESTMENT_TEAMS} Teams of the scope.
 */
export async function readAnalyticsInvestmentTeamAccess(
  principal: WorkspacePrincipal,
  scopeTeamIds: readonly string[],
): Promise<AnalyticsInvestmentTeamAccess> {
  const teamIds = [...new Set(scopeTeamIds)].sort()
  const decisions = await mapInOrderWithConcurrency(teamIds, INVESTMENT_READ_CONCURRENCY, async (teamId) => {
    const decision: [string, boolean] = [teamId, await readManagesWholeTeam(principal, teamId)]
    return decision
  })
  const measuredTeamIds = decisions.flatMap(([teamId, wholeTeam]) => wholeTeam ? [teamId] : [])
  if (measuredTeamIds.length > MAX_ANALYTICS_INVESTMENT_TEAMS) {
    throw new AnalyticsError(
      413,
      'AnalyticsInvestmentLimitExceeded',
      `Analytics investment categories cover at most ${MAX_ANALYTICS_INVESTMENT_TEAMS} Teams in one query. Narrow the report to fewer Teams.`,
    )
  }
  return {
    measuredTeamIds,
    unmeasuredTeamCount: teamIds.length - measuredTeamIds.length,
    teamScopeKeys: [
      ...teamIds.map((teamId) => `scope:${teamId}`),
      ...measuredTeamIds.map((teamId) => `whole-team:${teamId}`),
    ],
  }
}

/**
 * Reads the time the measured Teams of an Analytics scope recorded in the query period, by
 * investment category (ADR 0150). Each Team is read with the same report as the time report grouped
 * by investment category, over every member's entries, so the figures match it for the same period
 * and Projects.
 *
 * @param principal - Viewer.
 * @param filter - Query filter; its period and Projects bound the entries.
 * @param asOf - As-of time of the query; entries starting after it are not read.
 * @param timeZone - Query timezone.
 * @param teamAccess - Teams of the scope the viewer manages as a whole, from {@link readAnalyticsInvestmentTeamAccess}.
 * @returns The time by investment category.
 */
export async function readAuthorizedAnalyticsInvestment(
  principal: WorkspacePrincipal,
  filter: Pick<AnalyticsFilter, 'period' | 'projectIds'>,
  asOf: string,
  timeZone: string,
  teamAccess: AnalyticsInvestmentTeamAccess,
): Promise<AnalyticsInvestment> {
  const { measuredTeamIds } = teamAccess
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
    unmeasuredTeamCount: teamAccess.unmeasuredTeamCount,
    cells,
    teamScopeKeys: teamAccess.teamScopeKeys,
  }
}
