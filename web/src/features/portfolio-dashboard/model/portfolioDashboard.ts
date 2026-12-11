import {
  DEFAULT_PROJECT_LIFECYCLE_STATE,
  derivePortfolioCountProgress,
  type PlanningHealth,
  type PlanningUpdateTargetSummary,
  type PortfolioProjectBudget,
  type PortfolioProjectMetrics,
  type ProjectLifecycleState,
  type TeamAgentRunBoardResponse,
  type TeamPortfolioResponse,
} from '@mukuroji/contracts'
import type { ProjectDirectoryTeam } from '../../../projects/api'
import { summarizeProjectOverviewAgentRuns } from '../../../projects/model/projectOverview'

/** Result of reading one Team's live portfolio. */
export type TeamPortfolioRead = {
  /** Team ID. */
  teamId: string
  /** Portfolio, when the read succeeded. */
  portfolio?: TeamPortfolioResponse
  /** Failure of the portfolio read, when it failed. */
  error?: unknown
  /** Factory board of the Team, when Software factory is on and the read succeeded. */
  agentBoard?: TeamAgentRunBoardResponse
  /** Whether the Factory board read failed. */
  agentBoardFailed: boolean
  /** Failure of the Factory board read, kept so session failures reach the Workspace shell. */
  agentBoardError?: unknown
}

/**
 * Lists every failure the portfolio reads kept, so the Workspace shell can react to an expired
 * or denied session while each Team's ordinary failure stays a notice on the list.
 *
 * @param reads - Team portfolio reads.
 * @returns The failures, in Team order.
 */
export function listPortfolioDashboardErrors(reads: readonly TeamPortfolioRead[]): unknown[] {
  return reads.flatMap((read) => [read.error, read.agentBoardError].filter((error) => error !== undefined))
}

/** State of the Workspace portfolio reads. */
export type PortfolioDashboardReads = {
  /** Whether the Workspace has more Teams than the dashboard reads at once. */
  tooManyTeams: boolean
  /** One read per Team, in the given order. */
  teams: TeamPortfolioRead[]
}

/** Agent Run counts of one Project from its Team's Factory board. */
export type PortfolioDashboardAgentRuns = {
  /** Work Items whose latest run failed. */
  failed: number
  /** Work Items whose run stalled. */
  stalled: number
  /** Whether the board stopped at a read bound, so the counts can be low. */
  isIncomplete: boolean
}

/** One Project row of the Workspace portfolio. */
export type PortfolioDashboardRow = {
  /** Team-qualified key, unique across the Workspace. */
  key: string
  /** Team that owns the Project. */
  teamId: string
  /** Team name. */
  teamName: string
  /** Team-local Project ID. */
  projectId: string
  /** Project name from the directory. */
  projectName: string
  /** Lifecycle state of the Project. */
  lifecycleState: ProjectLifecycleState
  /** Accountable Project manager named in the charter, when any. */
  ownerName?: string
  /** Health reported by the latest Planning update. */
  health: PlanningHealth
  /** Current metrics; absent when they could not be read, as for a guest or a Team whose portfolio failed. */
  metrics?: PortfolioProjectMetrics
  /** Progress by Work Item count, in percent. */
  countProgress?: number
  /** Budget consumed so far, in whole percent rounded down so 89.5% never reads as 90%. */
  budgetConsumption?: number
  /** Agent Run counts, when Software factory is on and the board was read. */
  agentRuns?: PortfolioDashboardAgentRuns
}

/** Rows of the portfolio and what the reader could not see. */
export type PortfolioDashboardModel = {
  /** One row per Project the directory lists for the given Teams. */
  rows: PortfolioDashboardRow[]
  /** Projects left out because the reader may not read them. */
  hiddenProjectCount: number
  /** Listed Projects whose budget and cost the reader may not see. */
  costHiddenProjectCount: number
  /** Teams whose portfolio could not be read, so their metrics are missing. */
  failedTeamNames: string[]
  /** Teams whose portfolio answered that it is over a read bound, so their metrics are missing. */
  tooLargeTeamNames: string[]
  /** Whether a Factory board read failed, so some Agent Run counts are missing. */
  agentRunsIncomplete: boolean
  /** Whether a Factory board was read only up to its bound, so some Agent Run counts may be missing. */
  agentRunsTruncated: boolean
}

/** Inputs of {@link createPortfolioDashboardModel}. */
export type PortfolioDashboardModelInput = {
  /** Directory Teams and Projects, in directory order. */
  teams: readonly ProjectDirectoryTeam[]
  /** Live portfolio reads. */
  reads: readonly TeamPortfolioRead[]
  /** Planning update projections, when they could be read. */
  updateTargets?: readonly PlanningUpdateTargetSummary[]
}

/**
 * Joins the directory with the Team portfolio reads, Planning, and Factory boards into one row
 * per Project. Rows come from the directory, so a Project the reader may read stays listed when
 * its metrics could not be read, and a Project the directory no longer lists never comes back
 * from an older portfolio.
 *
 * @param input - Reads and directory.
 * @returns The rows and what the reader could not see.
 */
export function createPortfolioDashboardModel(input: PortfolioDashboardModelInput): PortfolioDashboardModel {
  const readsByTeamId = new Map(input.reads.map((read) => [read.teamId, read] as const))
  const rows: PortfolioDashboardRow[] = []
  const failedTeamNames: string[] = []
  const tooLargeTeamNames: string[] = []
  let hiddenProjectCount = 0
  let costHiddenProjectCount = 0
  let agentRunsIncomplete = false
  let agentRunsTruncated = false

  for (const team of input.teams) {
    const read = readsByTeamId.get(team.id)
    const portfolio = read?.portfolio
    if (read && !portfolio && !isGuestDenied(read.error)) {
      if (isTooLarge(read.error)) tooLargeTeamNames.push(team.name)
      else failedTeamNames.push(team.name)
    }
    if (portfolio) {
      hiddenProjectCount += portfolio.hiddenProjectCount
      costHiddenProjectCount += portfolio.costHiddenProjectCount
    }
    if (read?.agentBoardFailed) agentRunsIncomplete = true
    const metricsByProjectId = new Map(portfolio?.projects.map((metrics) => [metrics.projectId, metrics] as const))

    for (const project of team.projects) {
      const row = createDirectoryRow(team, project.id, project.name, project.lifecycleState, project.charter?.owner?.displayName)
      const updateTarget = input.updateTargets?.find((candidate) =>
        candidate.target.type === 'project' &&
        candidate.target.teamId === team.id &&
        candidate.target.projectId === project.id)
      const health = updateTarget?.latestUpdate?.health ?? 'unknown'
      // The Factory board is read apart from the portfolio, so its counts stay when the metrics fail.
      const agentRuns = read?.agentBoard
        ? summarizeProjectOverviewAgentRuns(read.agentBoard, project.id)
        : undefined
      if (agentRuns?.isIncomplete) agentRunsTruncated = true
      const agentRunsField = agentRuns
        ? {
            agentRuns: {
              failed: agentRuns.laneCounts.failed,
              stalled: agentRuns.laneCounts.stalled,
              isIncomplete: agentRuns.isIncomplete,
            },
          }
        : {}
      const metrics = metricsByProjectId.get(project.id)
      if (!metrics) {
        rows.push({ ...row, health, ...agentRunsField })
        continue
      }
      const countProgress = derivePortfolioCountProgress(metrics.workItems)
      const budgetConsumption = metrics.budget ? floorPortfolioBudgetConsumption(metrics.budget) : undefined
      rows.push({
        ...row,
        health,
        metrics,
        ...(countProgress === undefined ? {} : { countProgress }),
        ...(budgetConsumption === undefined ? {} : { budgetConsumption }),
        ...agentRunsField,
      })
    }
  }

  return {
    rows,
    hiddenProjectCount,
    costHiddenProjectCount,
    failedTeamNames,
    tooLargeTeamNames,
    agentRunsIncomplete,
    agentRunsTruncated,
  }
}

/**
 * Tells whether a Team read failed because the Team is larger than one portfolio lists.
 *
 * @param error - Read failure.
 * @returns Whether the server answered 413.
 */
function isTooLarge(error: unknown) {
  return typeof error === 'object' && error !== null && Reflect.get(error, 'status') === 413
}

/**
 * Tells whether a Team read was denied because the reader is a guest, who may read Projects but
 * not the business data of the portfolio.
 *
 * @param error - Read failure.
 * @returns Whether the server answered 403 with the guest denial code.
 */
function isGuestDenied(error: unknown) {
  return typeof error === 'object' && error !== null &&
    Reflect.get(error, 'status') === 403 && Reflect.get(error, 'code') === 'WorkspaceRoleDenied'
}

/**
 * Builds a row from the directory alone, for a Project the reader may read without its metrics.
 *
 * @param team - Directory Team that owns the Project.
 * @param projectId - Team-local Project ID.
 * @param projectName - Project name.
 * @param lifecycleState - Lifecycle state, when the directory has one.
 * @param ownerName - Accountable Project manager, when the charter names one.
 * @returns The row without metrics.
 */
function createDirectoryRow(
  team: ProjectDirectoryTeam,
  projectId: string,
  projectName: string,
  lifecycleState: ProjectLifecycleState | undefined,
  ownerName: string | undefined,
): PortfolioDashboardRow {
  return {
    key: `${team.id}/${projectId}`,
    teamId: team.id,
    teamName: team.name,
    projectId,
    projectName,
    lifecycleState: lifecycleState ?? DEFAULT_PROJECT_LIFECYCLE_STATE,
    ...(ownerName ? { ownerName } : {}),
    health: 'unknown',
  }
}

/**
 * Derives how much of a budget the recorded cost consumed, rounded down so the shown value and
 * the 90% threshold agree.
 *
 * @param budget - Budget and cost.
 * @returns A whole percentage, or `undefined` for a zero budget.
 */
export function floorPortfolioBudgetConsumption(budget: PortfolioProjectBudget): number | undefined {
  return budget.amountMinor <= 0 ? undefined : Math.floor((budget.actualCostMinor * 100) / budget.amountMinor)
}
