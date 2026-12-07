import type {
  PlanningHealth,
  PlanningUpdateState,
  PlanningUpdateTargetSummary,
  ProjectLifecycleState,
  ProjectRaidSeverity,
} from '@mukuroji/contracts'
import type { PortfolioDashboardRow } from '../../features/portfolio-dashboard/model/portfolioDashboard'

/** Days behind the schedule baseline from which a Project's delay is shown strongly. */
export const PROJECT_ATTENTION_DELAY_DAYS = 3

/** Budget consumption, in percent, from which a Project's budget is shown strongly. */
export const PROJECT_ATTENTION_BUDGET_PERCENT = 90

/**
 * Why a Project needs attention. The first three are the list's thresholds; the others are
 * signals that raise a Project within its group but are not shown strongly.
 */
export type ProjectAttentionReason =
  | {
      /** The schedule is late against its baseline. */
      kind: 'delay'
      /** Largest delay, in days. */
      days: number
    }
  | {
      /** The budget is nearly or fully consumed. */
      kind: 'budget'
      /** Budget consumed, in whole percent. */
      percent: number
    }
  | {
      /** The latest update is past due or old. */
      kind: 'update'
      /** Freshness of the latest update. */
      state: Extract<PlanningUpdateState, 'overdue' | 'stale'>
    }
  | {
      /** The latest update reports trouble. */
      kind: 'health'
      /** Reported health. */
      health: Extract<PlanningHealth, 'at-risk' | 'off-track'>
    }
  | {
      /** Open Work Items are past their due date. */
      kind: 'overdue'
      /** Number of such Work Items. */
      count: number
    }
  | {
      /** A severe risk or issue is open. */
      kind: 'risk'
      /** Highest open severity. */
      severity: Extract<ProjectRaidSeverity, 'critical' | 'high'>
    }
  | {
      /** Agent Runs of the Project failed. */
      kind: 'agent-failed'
      /** Number of Work Items whose latest run failed. */
      count: number
    }

/** Kinds of {@link ProjectAttentionReason} that cross a threshold. */
const THRESHOLD_KINDS: ReadonlySet<ProjectAttentionReason['kind']> = new Set(['delay', 'budget', 'update'])

/** Where a Project sits in the list. */
export type ProjectListGroup = 'attention' | 'running' | 'proposed' | 'on-hold' | 'closed'

/** Order of the list groups, top first. */
export const PROJECT_LIST_GROUPS: readonly ProjectListGroup[] = ['attention', 'running', 'proposed', 'on-hold', 'closed']

/** One Project row of the Project list. */
export type ProjectListRow = {
  /** Team-qualified key, unique across the Workspace. */
  key: string
  /** Team that owns the Project. */
  teamId: string
  /** Team name. */
  teamName: string
  /** Team-local Project ID. */
  projectId: string
  /** Project name. */
  projectName: string
  /** Lifecycle state of the Project. */
  lifecycleState: ProjectLifecycleState
  /** Accountable Project manager named in the charter, when any. */
  ownerName?: string
  /** Health reported by the latest update. */
  health: PlanningHealth
  /** Progress by Work Item count, in percent. */
  progress?: number
  /** Largest delay against the baseline, in days, when an open Work Item is late. */
  delayDays?: number
  /** Budget consumed so far, in percent; absent when hidden from the reader or unset. */
  budgetPercent?: number
  /** Whether costs recorded in another currency were left out of the budget consumption. */
  budgetHasOtherCurrencyCost?: boolean
  /** Freshness of the latest update. */
  updateState: PlanningUpdateState
  /** Whether updates could not be read yet, so a missing date means unknown rather than none. */
  updateUnknown?: boolean
  /** Date of the latest update, when any. */
  latestUpdateAt?: string
  /** Every reason the Project needs attention, thresholds first. */
  reasons: ProjectAttentionReason[]
  /** Group the row is listed in. */
  group: ProjectListGroup
}

/**
 * Tells whether a reason crosses one of the list's thresholds (delay, budget, stale update).
 *
 * @param reason - Reason to check.
 * @returns Whether the list shows it strongly.
 */
export function isProjectAttentionThreshold(reason: ProjectAttentionReason): boolean {
  return THRESHOLD_KINDS.has(reason.kind)
}

/**
 * Lists why one portfolio row needs attention.
 *
 * @param row - Portfolio row of the Project.
 * @param updateState - Freshness of the Project's latest update.
 * @returns The reasons, thresholds first.
 */
export function listProjectAttentionReasons(
  row: PortfolioDashboardRow,
  updateState: PlanningUpdateState,
): ProjectAttentionReason[] {
  const reasons: ProjectAttentionReason[] = []
  const delay = row.metrics?.schedule.maxDelayDays
  if (delay !== undefined && delay >= PROJECT_ATTENTION_DELAY_DAYS) reasons.push({ kind: 'delay', days: delay })
  if (row.budgetConsumption !== undefined && row.budgetConsumption >= PROJECT_ATTENTION_BUDGET_PERCENT) {
    reasons.push({ kind: 'budget', percent: row.budgetConsumption })
  }
  if (updateState === 'overdue' || updateState === 'stale') {
    reasons.push({ kind: 'update', state: updateState })
  }
  if (row.health === 'at-risk' || row.health === 'off-track') reasons.push({ kind: 'health', health: row.health })
  const overdueOpen = row.metrics?.workItems.overdueOpen ?? 0
  if (overdueOpen > 0) reasons.push({ kind: 'overdue', count: overdueOpen })
  const severity = row.metrics?.raid.highestOpenRiskSeverity
  if (severity === 'critical' || severity === 'high') reasons.push({ kind: 'risk', severity })
  if (row.agentRuns && row.agentRuns.failed > 0) reasons.push({ kind: 'agent-failed', count: row.agentRuns.failed })
  return reasons
}

/**
 * Builds the Project list: one row per readable, non-archived Project, ordered by how much
 * attention it needs. Running Projects that cross a threshold come first, then the rest of the
 * running ones ordered by their trouble signals, then proposed, on-hold, and closed Projects.
 *
 * @param rows - Portfolio rows of every read Team.
 * @param updateTargets - Planning update projections, when they could be read.
 * @returns The rows in list order.
 */
export function createProjectListRows(
  rows: readonly PortfolioDashboardRow[],
  updateTargets: readonly PlanningUpdateTargetSummary[] | undefined,
): ProjectListRow[] {
  const listRows: ProjectListRow[] = []
  for (const row of rows) {
    if (row.lifecycleState === 'archived') continue
    const target = updateTargets?.find((candidate) =>
      candidate.target.type === 'project' &&
      candidate.target.teamId === row.teamId &&
      candidate.target.projectId === row.projectId)
    const updateState = target?.updateState ?? 'not-configured'
    const isRunning = row.lifecycleState === 'active' || row.lifecycleState === 'approved'
    const reasons = isRunning ? listProjectAttentionReasons(row, updateState) : []
    const delay = row.metrics?.schedule.maxDelayDays
    listRows.push({
      key: row.key,
      teamId: row.teamId,
      teamName: row.teamName,
      projectId: row.projectId,
      projectName: row.projectName,
      lifecycleState: row.lifecycleState,
      ...(row.ownerName ? { ownerName: row.ownerName } : {}),
      health: row.health,
      ...(row.countProgress === undefined ? {} : { progress: row.countProgress }),
      ...(delay === undefined || delay <= 0 ? {} : { delayDays: delay }),
      ...(row.budgetConsumption === undefined ? {} : { budgetPercent: row.budgetConsumption }),
      ...(row.metrics?.budget?.hasOtherCurrencyCost ? { budgetHasOtherCurrencyCost: true } : {}),
      updateState,
      ...(updateTargets === undefined ? { updateUnknown: true } : {}),
      ...(target?.latestUpdate ? { latestUpdateAt: target.latestUpdate.createdAt } : {}),
      reasons,
      group: resolveGroup(row.lifecycleState, reasons),
    })
  }
  return listRows.sort(compareRows)
}

/**
 * Places a Project in its list group.
 *
 * @param lifecycleState - Lifecycle state of the Project.
 * @param reasons - Why the Project needs attention.
 * @returns The group.
 */
function resolveGroup(lifecycleState: ProjectLifecycleState, reasons: readonly ProjectAttentionReason[]): ProjectListGroup {
  if (lifecycleState === 'proposed') return 'proposed'
  if (lifecycleState === 'on-hold') return 'on-hold'
  if (lifecycleState === 'closed') return 'closed'
  return reasons.some(isProjectAttentionThreshold) ? 'attention' : 'running'
}

/**
 * Orders rows by group, then by how many thresholds they cross, how many reasons they have,
 * and their largest delay, then by name.
 *
 * @param left - First row.
 * @param right - Second row.
 * @returns Sort order.
 */
function compareRows(left: ProjectListRow, right: ProjectListRow): number {
  const group = PROJECT_LIST_GROUPS.indexOf(left.group) - PROJECT_LIST_GROUPS.indexOf(right.group)
  if (group !== 0) return group
  const thresholds = countThresholds(right) - countThresholds(left)
  if (thresholds !== 0) return thresholds
  const reasons = right.reasons.length - left.reasons.length
  if (reasons !== 0) return reasons
  const delay = (right.delayDays ?? 0) - (left.delayDays ?? 0)
  if (delay !== 0) return delay
  return left.projectName.localeCompare(right.projectName) || left.teamName.localeCompare(right.teamName)
}

/**
 * Counts the thresholds a row crosses.
 *
 * @param row - List row.
 * @returns Number of threshold reasons.
 */
function countThresholds(row: ProjectListRow): number {
  return row.reasons.filter(isProjectAttentionThreshold).length
}
