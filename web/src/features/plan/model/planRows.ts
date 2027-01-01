import {
  deriveWorkItemBaselineEndDelayDays,
  deriveWorkItemScheduleVariance,
  readWorkspaceWorkItemViewerCanEdit,
  type CanonicalWorkItem,
  type ProjectRaidEntry,
  type ProjectScheduleBaselineEntry,
  type TeamWorkItemHierarchyNode,
} from '@mukuroji/contracts'
import {
  resolveTaskScheduleEndDate,
  resolveTaskScheduleStartDate,
} from '../../../tasks/model/taskSchedule'

/** Plan scope of the Work Items the viewer is involved in, across Teams. */
export type PlanMineScope = {
  /** Scope kind. */
  kind: 'mine'
}

/** Plan scope of every Work Item of one Team. */
export type PlanTeamScope = {
  /** Scope kind. */
  kind: 'team'
  /** Team whose Work Items are shown. */
  teamId: string
}

/** Plan scope of the Work Items of one Project. */
export type PlanProjectScope = {
  /** Scope kind. */
  kind: 'project'
  /** Team that owns the Project. */
  teamId: string
  /** Project whose Work Items are shown. */
  projectId: string
}

/** Which Work Items the plan shows: the viewer's own, one Team's, or one Project's. */
export type PlanScope = PlanMineScope | PlanTeamScope | PlanProjectScope

/** Kind of a {@link PlanScope}, which the scope switch shows as one button each. */
export type PlanScopeKind = PlanScope['kind']

/**
 * Names a scope by what it covers, so a change made in one scope can be told apart from another.
 *
 * @param scope - Scope of the plan.
 * @returns `mine`, `team:<teamId>`, or `project:<teamId>:<projectId>`.
 */
export function createPlanScopeKey(scope: PlanScope): string {
  return scope.kind === 'mine' ? 'mine' : scope.kind === 'team' ? `team:${scope.teamId}` : `project:${scope.teamId}:${scope.projectId}`
}

/** Every scope kind, in the order of the scope switch. */
export const planScopeKinds: readonly PlanScopeKind[] = ['mine', 'team', 'project']

/** Inclusive calendar date range written as `YYYY-MM-DD`. */
export type PlanDateRange = {
  /** First date of the range. */
  startDate: string
  /** Last date of the range; never before `startDate`. */
  endDate: string
}

/** Position of a bar on the timeline, as percentages of its width. */
export type PlanBarPlacement = {
  /** Distance from the timeline start. */
  left: number
  /** Width of the bar. */
  width: number
}

/** Team-qualified Project read back from a {@link createPlanProjectKey} key. */
type PlanProjectRef = {
  /** Team that owns the Project. */
  teamId: string
  /** Project ID within the Team. */
  projectId: string
}

/** Dates a Work Item was actually worked on. */
export type PlanActualRange = {
  /** Day the work started, as `YYYY-MM-DD`. */
  startDate: string
  /** Day the work ended, as `YYYY-MM-DD`; absent while it is still in progress or after it was canceled. */
  endDate?: string
  /** Whether the work is still going on: it has no end and its status is in progress (`started`). */
  ongoing: boolean
}

/** Schedule change of an open change request that is still waiting for a decision. */
export type PlanPendingChange = {
  /** Project log entry that requests the change. */
  changeRequestId: string
  /** Title of the change request. */
  title: string
  /** Project that owns the change request. */
  projectId: string
  /** `move` puts the start (or deadline) on `date`; `resize` puts the end on `date`. */
  type: 'move' | 'resize'
  /** Date the change request asks for. */
  date: string
  /** Range the Work Item would cover once the change is approved, when it can be drawn. */
  proposed?: PlanDateRange
}

/** One line of the plan: a Work Item with its WBS place, its dates, its baseline, and pending changes. */
export type PlanRow = {
  /** Work Item shown on the line. */
  workItem: CanonicalWorkItem
  /** WBS number such as `1.2.3`, when the Team hierarchy places the Work Item. */
  wbsNumber?: string
  /** Indent level; 0 when the parent is not in the plan. */
  depth: number
  /** Dates planned now, when the Work Item is scheduled. */
  planned?: PlanDateRange
  /** Dates frozen in the Project's active baseline, when there is one. */
  baseline?: PlanDateRange
  /**
   * Calendar days the end is after the baseline end; negative when ahead. A completed Work Item
   * is measured by its actual end, the same number Focus and the Gantt chart show.
   */
  baselineEndDelayDays?: number
  /** Dates the work was actually done on, once it started. */
  actual?: PlanActualRange
  /** Calendar days the actual end is after the planned end; negative when early. */
  completionDelayDays?: number
  /** Change requests that wait for approval and would change this Work Item's dates. */
  pendingChanges: PlanPendingChange[]
}

/** Plan lines and their load state, as the plan screen receives them. */
export type PlanRowsState = {
  /** Plan lines in display order. */
  rows: PlanRow[]
  /** Whether the Work Items are still loading. */
  isLoading: boolean
  /** Error of the Work Item request, if it failed. */
  error: unknown
  /** Projects whose baseline or pending changes could not be read; their lines may lack them. */
  failedProjectCount: number
  /** Whether the hierarchy of some Team could not be read; those lines show no WBS number. */
  hierarchyUnavailable: boolean
  /**
   * Whether a shown line misses its WBS number, baseline, or pending changes because its Team or
   * Project could not be read; a failure that only touches lines the view hides leaves it false.
   */
  shownIncomplete: boolean
  /** Whether the WBS, baselines, or pending changes are still loading while the lines are shown. */
  annotationsLoading: boolean
  /** Reads the Work Items and their annotations again; settles once the reads are done. */
  retry: () => Promise<void>
  /**
   * Whole hierarchy of a Team the plan shows, with the revision it was read at, so a line can be
   * moved in it; undefined while it is unread or could not be read.
   */
  hierarchyFor?: (teamId: string) => PlanTeamHierarchy | undefined
}

/** One Team's hierarchy as the plan read it. */
export type PlanTeamHierarchy = {
  /** Every node of the Team in outline order, including Work Items the plan hides. */
  nodes: readonly TeamWorkItemHierarchyNode[]
  /** Relation graph revision the nodes were read at. */
  graphRevision: number
  /** Teams whose hierarchies were read together with this one; they name its cache entry. */
  readTeamIds: readonly string[]
}

/** Inputs of {@link createPlanRows}, all of them already filtered to what the viewer may read. */
export type PlanRowSources = {
  /** Work Items of the scope. */
  workItems: readonly CanonicalWorkItem[]
  /** Team hierarchy nodes, keyed by Team ID. Teams without nodes are shown flat. */
  hierarchyByTeam?: ReadonlyMap<string, readonly TeamWorkItemHierarchyNode[]>
  /** Finds a Work Item's entry in its Project's active baseline. */
  baselineFor?: (workItem: CanonicalWorkItem) => ProjectScheduleBaselineEntry | undefined
  /** Project log entries, keyed by {@link createPlanProjectKey}. */
  raidEntriesByProject?: ReadonlyMap<string, readonly ProjectRaidEntry[]>
  /** Whether the parent-child indent is kept. The viewer's own scope lists work flat. */
  keepsHierarchy: boolean
}

/**
 * Creates the key of one Team-qualified Project, because a Project ID can repeat across Teams.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns A key that is unique across Teams.
 */
export function createPlanProjectKey(teamId: string, projectId: string): string {
  return JSON.stringify([teamId, projectId])
}

/**
 * Builds the plan lines in WBS order, with the baseline and pending changes on the same line.
 *
 * Work Items the hierarchy places come first in WBS order, Team by Team; the rest follow by end
 * date. A child is indented only when its parent is also in the plan.
 *
 * @param sources - Work Items and the records that annotate them.
 * @returns One line per Work Item.
 */
export function createPlanRows(sources: PlanRowSources): PlanRow[] {
  const nodes = new Map<string, TeamWorkItemHierarchyNode>()
  for (const [teamId, teamNodes] of sources.hierarchyByTeam ?? []) {
    for (const node of teamNodes) nodes.set(createWorkItemKey(teamId, node.workItemId), node)
  }
  const shown = new Set(sources.workItems.map((workItem) => createWorkItemKey(workItem.teamId, workItem.id)))
  const pendingByWorkItem = collectPendingChanges(sources.raidEntriesByProject)

  const rows = sources.workItems.map((workItem): PlanRow => {
    const key = createWorkItemKey(workItem.teamId, workItem.id)
    const node = nodes.get(key)
    const planned = resolvePlannedRange(workItem)
    const baselineEntry = sources.baselineFor?.(workItem)
    const baseline = resolveBaselineRange(baselineEntry)
    const baselineEndDelayDays = baselineEntry ? deriveWorkItemBaselineEndDelayDays(baselineEntry, workItem) : undefined
    const actual = resolveActualRange(workItem)
    const { completionDelayDays } = deriveWorkItemScheduleVariance(workItem)
    const parentShown = node?.parentWorkItemId
      ? shown.has(createWorkItemKey(workItem.teamId, node.parentWorkItemId))
      : false
    return {
      workItem,
      depth: sources.keepsHierarchy && node && parentShown ? node.depth : 0,
      // A change request belongs to one Project, so it shows only while the Work Item is still there.
      pendingChanges: (pendingByWorkItem.get(createProjectWorkItemKey(workItem.teamId, workItem.assignedProjectId, workItem.id)) ?? []).map((change) => ({
        ...change,
        ...withProposedRange(planned, change),
      })),
      ...(node ? { wbsNumber: node.wbsNumber } : {}),
      ...(planned ? { planned } : {}),
      ...(baseline ? { baseline } : {}),
      ...(baselineEndDelayDays === undefined ? {} : { baselineEndDelayDays }),
      ...(actual ? { actual } : {}),
      ...(completionDelayDays === undefined ? {} : { completionDelayDays }),
    }
  })

  return rows.sort((first, second) => compareRows(first, second, sources.keepsHierarchy))
}

/**
 * Finds the dates the plan's timeline must cover, with every bar of every line inside it. Work still
 * going on runs to today, so today is covered too while any line has it.
 *
 * @param rows - Plan lines.
 * @param today - Today as `YYYY-MM-DD`, the end of the actual bar of work still going on.
 * @returns The covered range, or undefined when no line has a date.
 */
export function resolvePlanWindow(rows: readonly PlanRow[], today?: string): PlanDateRange | undefined {
  const dates = rows.flatMap((row) => [
    ...(row.planned ? [row.planned.startDate, row.planned.endDate] : []),
    ...(row.baseline ? [row.baseline.startDate, row.baseline.endDate] : []),
    ...(row.actual ? [row.actual.startDate, ...(row.actual.endDate ? [row.actual.endDate] : [])] : []),
    ...(row.actual?.ongoing && today && today > row.actual.startDate ? [today] : []),
    ...row.pendingChanges.flatMap((change) => change.proposed
      ? [change.proposed.startDate, change.proposed.endDate]
      : [change.date]),
  ])
  if (dates.length === 0) return undefined
  dates.sort()
  const startDate = dates[0]
  const endDate = dates[dates.length - 1]
  return startDate && endDate ? { startDate, endDate } : undefined
}

/**
 * Reads the dates a Work Item was actually worked on. An end without a start is not drawn, since
 * the bar would have no left edge.
 *
 * @param workItem - Work Item of the line.
 * @returns The actual range, or undefined before the work started.
 */
function resolveActualRange(workItem: CanonicalWorkItem): PlanActualRange | undefined {
  const { actualStartDate, actualEndDate } = workItem
  if (!actualStartDate) return undefined
  if (actualEndDate && actualEndDate >= actualStartDate) return { startDate: actualStartDate, endDate: actualEndDate, ongoing: false }
  // Only work in progress runs on to today: a canceled Work Item keeps its start but loses its end,
  // and one moved back to unstarted or backlog keeps its start too.
  const ongoing = workItem.statusCategory === 'started'
  return { startDate: actualStartDate, ongoing }
}

/**
 * Places a date range on the timeline as percentages, so the bar scales with the row width.
 *
 * @param range - Range to draw.
 * @param window - Range the whole timeline covers.
 * @returns The bar's left edge and width, both in percent of the timeline.
 */
export function placePlanBar(range: PlanDateRange, window: PlanDateRange): PlanBarPlacement {
  const total = countDaysBetween(window.startDate, window.endDate) + 1
  const start = Math.max(0, countDaysBetween(window.startDate, range.startDate))
  const end = Math.min(total - 1, countDaysBetween(window.startDate, range.endDate))
  return {
    left: (start / total) * 100,
    width: (Math.max(1, end - start + 1) / total) * 100,
  }
}

/**
 * Counts calendar days from one date to another.
 *
 * @param from - Start date as `YYYY-MM-DD`.
 * @param to - End date as `YYYY-MM-DD`.
 * @returns Days from `from` to `to`; negative when `to` is earlier.
 */
export function countDaysBetween(from: string, to: string): number {
  return Math.round((toUtcTime(to) - toUtcTime(from)) / 86_400_000)
}

/**
 * Adds calendar days to a date.
 *
 * @param date - Date as `YYYY-MM-DD`.
 * @param days - Days to add; negative moves back.
 * @returns The new date as `YYYY-MM-DD`.
 */
export function addDays(date: string, days: number): string {
  return new Date(toUtcTime(date) + days * 86_400_000).toISOString().slice(0, 10)
}

/**
 * Reads a `YYYY-MM-DD` date as midnight UTC, so day counts ignore the viewer's time zone.
 *
 * @param date - Date as `YYYY-MM-DD`.
 * @returns Milliseconds since the epoch.
 */
function toUtcTime(date: string): number {
  return Date.parse(`${date}T00:00:00Z`)
}

/**
 * Creates the key of one Team-qualified Work Item.
 *
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Team-local Work Item ID.
 * @returns A key that is unique across Teams.
 */
function createWorkItemKey(teamId: string, workItemId: string): string {
  return JSON.stringify([teamId, workItemId])
}

/**
 * Creates the key of a Work Item as seen from one Project.
 *
 * @param teamId - Team that owns the Work Item.
 * @param projectId - Project the Work Item belongs to, or undefined when it has none.
 * @param workItemId - Team-local Work Item ID.
 * @returns A key that differs per Project.
 */
function createProjectWorkItemKey(teamId: string, projectId: string | undefined, workItemId: string): string {
  return JSON.stringify([teamId, projectId ?? null, workItemId])
}

/**
 * Reads the range a Work Item is planned on now; a deadline alone is a one-day range.
 *
 * @param workItem - Work Item to read.
 * @returns The planned range, or undefined when unscheduled.
 */
function resolvePlannedRange(workItem: CanonicalWorkItem): PlanDateRange | undefined {
  const endDate = resolveTaskScheduleEndDate(workItem.schedule)
  if (!endDate) return undefined
  const startDate = resolveTaskScheduleStartDate(workItem.schedule)
  return { startDate: startDate && startDate <= endDate ? startDate : endDate, endDate }
}

/**
 * Reads the range a baseline entry froze; an entry with only an end is a one-day range.
 *
 * @param entry - Baseline entry, if any.
 * @returns The frozen range, or undefined when the entry has no end date.
 */
function resolveBaselineRange(entry: ProjectScheduleBaselineEntry | undefined): PlanDateRange | undefined {
  if (!entry?.endDate) return undefined
  const startDate = entry.startDate && entry.startDate <= entry.endDate ? entry.startDate : entry.endDate
  return { startDate, endDate: entry.endDate }
}

/**
 * Gathers the schedule changes of open change requests that have no decision yet.
 *
 * @param raidEntriesByProject - Project log entries keyed by Team-qualified Project.
 * @returns Pending changes keyed by {@link createProjectWorkItemKey}.
 */
function collectPendingChanges(
  raidEntriesByProject: ReadonlyMap<string, readonly ProjectRaidEntry[]> | undefined,
): Map<string, Omit<PlanPendingChange, 'proposed'>[]> {
  const changes = new Map<string, Omit<PlanPendingChange, 'proposed'>[]>()
  for (const [projectKey, entries] of raidEntriesByProject ?? []) {
    const project = readProjectKey(projectKey)
    if (!project) continue
    for (const entry of entries) {
      if (entry.kind !== 'change-request' || entry.status !== 'open' || entry.decision) continue
      for (const change of entry.scheduleChanges ?? []) {
        const key = createProjectWorkItemKey(project.teamId, project.projectId, change.workItemId)
        const list = changes.get(key) ?? []
        list.push({
          changeRequestId: entry.id,
          title: entry.title,
          projectId: project.projectId,
          type: change.operation.type,
          date: change.operation.type === 'move' ? change.operation.targetDate : change.operation.endDate,
        })
        changes.set(key, list)
      }
    }
  }
  return changes
}

/**
 * Reads a key made by {@link createPlanProjectKey}.
 *
 * @param key - Team-qualified Project key.
 * @returns The Team and Project IDs, or undefined for a malformed key.
 */
function readProjectKey(key: string): PlanProjectRef | undefined {
  const value: unknown = JSON.parse(key)
  if (!Array.isArray(value)) return undefined
  const [teamId, projectId]: unknown[] = value
  return typeof teamId === 'string' && typeof projectId === 'string' ? { teamId, projectId } : undefined
}

/**
 * Works out the range a pending change would leave, so it can be drawn beside the planned bar.
 *
 * A move keeps the planned length in calendar days; the server may count working days instead,
 * so the drawn range is an estimate and the label carries the exact requested date.
 *
 * @param planned - Range planned now, if any.
 * @param change - Pending change.
 * @returns The proposed range, or nothing when it cannot be drawn.
 */
function withProposedRange(
  planned: PlanDateRange | undefined,
  change: Omit<PlanPendingChange, 'proposed'>,
): { proposed?: PlanDateRange } {
  if (change.type === 'move') {
    const length = planned ? countDaysBetween(planned.startDate, planned.endDate) : 0
    return { proposed: { startDate: change.date, endDate: addDays(change.date, length) } }
  }
  if (!planned) return {}
  return planned.startDate <= change.date
    ? { proposed: { startDate: planned.startDate, endDate: change.date } }
    : {}
}

/**
 * Orders plan lines: WBS order for placed Work Items, Team by Team, then by end date, then by title.
 *
 * @param first - First line.
 * @param second - Second line.
 * @param keepsHierarchy - Whether WBS order wins over dates.
 * @returns A negative number when `first` comes first.
 */
function compareRows(first: PlanRow, second: PlanRow, keepsHierarchy: boolean): number {
  if (keepsHierarchy) {
    if (first.wbsNumber && !second.wbsNumber) return -1
    if (!first.wbsNumber && second.wbsNumber) return 1
    if (first.wbsNumber && second.wbsNumber) {
      const team = first.workItem.teamId.localeCompare(second.workItem.teamId)
      if (team !== 0) return team
      const wbs = compareWbsNumbers(first.wbsNumber, second.wbsNumber)
      if (wbs !== 0) return wbs
    }
  }
  const firstEnd = first.planned?.endDate ?? '9999-12-31'
  const secondEnd = second.planned?.endDate ?? '9999-12-31'
  if (firstEnd !== secondEnd) return firstEnd < secondEnd ? -1 : 1
  return first.workItem.title.localeCompare(second.workItem.title)
}

/**
 * Compares WBS numbers part by part as numbers, so `1.2` comes before `1.10` and a parent
 * before its children.
 *
 * @param first - First WBS number such as `1.2.3`.
 * @param second - Second WBS number.
 * @returns A negative number when `first` comes first.
 */
function compareWbsNumbers(first: string, second: string): number {
  const firstParts = first.split('.').map(Number)
  const secondParts = second.split('.').map(Number)
  for (let index = 0; index < Math.min(firstParts.length, secondParts.length); index += 1) {
    const difference = (firstParts[index] ?? 0) - (secondParts[index] ?? 0)
    if (difference !== 0) return difference
  }
  return firstParts.length - secondParts.length
}

/**
 * Reads the plan scope from the URL, falling back to the Team when the URL names nothing valid.
 *
 * @param searchParams - Current URL query.
 * @param teamId - Team of the route.
 * @param projectIds - Projects of the Team the viewer can open.
 * @returns The scope to show.
 */
export function readPlanScope(
  searchParams: URLSearchParams,
  teamId: string,
  projectIds: readonly string[],
): PlanScope {
  const kind = searchParams.get('scope')
  if (kind === 'mine') return { kind: 'mine' }
  const projectId = searchParams.get('projectId')
  if (kind === 'project' && projectId && projectIds.includes(projectId)) {
    return { kind: 'project', teamId, projectId }
  }
  return { kind: 'team', teamId }
}

/**
 * Writes a plan scope into a URL query, keeping the query's other parameters.
 *
 * @param searchParams - Current URL query.
 * @param scope - Scope to write.
 * @returns A new query with the scope.
 */
export function writePlanScope(searchParams: URLSearchParams, scope: PlanScope): URLSearchParams {
  const next = new URLSearchParams(searchParams)
  next.delete('projectId')
  if (scope.kind === 'team') next.delete('scope')
  else next.set('scope', scope.kind)
  if (scope.kind === 'project') next.set('projectId', scope.projectId)
  return next
}

/**
 * Tells whether the caller may change a plan line's Work Item. The Workspace list says so for each
 * Work Item; a line read without that answer counts as editable and its endpoint decides.
 *
 * @param row - Plan line.
 * @returns False when the server listed the Work Item as read-only.
 */
export function isPlanRowEditable(row: PlanRow): boolean {
  return readWorkspaceWorkItemViewerCanEdit(row.workItem) !== false
}
