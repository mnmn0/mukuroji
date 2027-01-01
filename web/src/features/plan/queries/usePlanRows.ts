import type { CanonicalWorkItem, ProjectRaidEntry, WorkspaceWorkItemListFilter } from '@mukuroji/contracts'
import { useCallback, useMemo } from 'react'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'
import { useWorkspaceWorkItems } from '../../../issues/queries/useWorkItems'
import { getProjectRaidLog } from '../../../projects/api/raidLog'
import { getProjectScheduleBaseline } from '../../../work-items/api/scheduleBaseline'
import {
  collectWorkItemBaselineProjects,
  createWorkItemBaselineLookup,
  type WorkItemBaselineProject,
  type WorkItemBaselineProjectResult,
} from '../../../work-items/model/workItemScheduleBaselines'
import { useTeamWorkItemHierarchies } from '../../../work-items/queries/useTeamWorkItemHierarchies'
import { createPlanReload } from '../model/planReload'
import { createPlanProjectKey, createPlanRows, type PlanRowsState, type PlanScope, type PlanTeamHierarchy } from '../model/planRows'

/** Baselines and Project log entries of the plan's Projects, and which Projects failed. */
type PlanProjectRecords = {
  /** Active baseline of each Project whose baseline could be read. */
  baselines: WorkItemBaselineProjectResult[]
  /** Log entries keyed by {@link createPlanProjectKey}. */
  entriesByProject: ReadonlyMap<string, readonly ProjectRaidEntry[]>
  /**
   * Keys ({@link createPlanProjectKey}) of the Projects whose baseline or log could not be read. An
   * array, not a set: SWR compares results by content, and a set would read as unchanged.
   */
  failedKeys: readonly string[]
}

const emptyEntries: ReadonlyMap<string, readonly ProjectRaidEntry[]> = new Map()
const emptyWorkItems: readonly CanonicalWorkItem[] = []

/** What a saved view adds to the plan's read. */
export type PlanRowsView = {
  /** Whether archived Work Items are read too, for a view that shows them. */
  includeArchived?: boolean
  /**
   * Keeps the Work Items the view shows, before the lines are built, so a child whose parent is
   * hidden starts at the left; keep it referentially stable.
   */
  selectWorkItems?: (workItems: readonly CanonicalWorkItem[]) => readonly CanonicalWorkItem[]
}

/** Plan lines with the Work Items they were drawn from, before a view's filters. */
export type PlanRowsQuery = PlanRowsState & {
  /** Every Work Item of the scope the server returned, including ones the filters hide. */
  sourceWorkItems: readonly CanonicalWorkItem[]
}

/**
 * Loads the Work Items of a plan scope with their WBS place, baseline, and pending changes.
 *
 * The Work Item list comes from the permission-filtered `GET /api/work-items`; the hierarchy,
 * baselines, and Project logs are read for the Teams and Projects those Work Items belong to.
 *
 * @param accessToken - Bearer token of the current session.
 * @param scope - Which Work Items to show.
 * @param includeCompleted - Whether completed and canceled Work Items stay in the plan.
 * @param enabled - Whether the requests may run.
 * @param view - What a saved view adds to the read, if any.
 * @returns The plan lines, their load state, and the unfiltered Work Items.
 */
export function usePlanRows(
  accessToken: string | undefined,
  scope: PlanScope,
  includeCompleted: boolean,
  enabled: boolean,
  view: PlanRowsView = {},
): PlanRowsQuery {
  const { includeArchived = false, selectWorkItems } = view
  const filter = useMemo(() => createPlanFilter(scope, includeCompleted), [scope, includeCompleted])
  const workItemsQuery = useWorkspaceWorkItems(accessToken, enabled, includeArchived, filter)
  const workItems = workItemsQuery.data
  const teamIds = useMemo(() => [...new Set((workItems ?? []).map((item) => item.teamId))], [workItems])
  const hierarchies = useTeamWorkItemHierarchies(accessToken, teamIds, enabled)
  // Every Project is read, not only the first ones the shared baseline lookup is capped at, so
  // no line silently misses its baseline or a pending change.
  const projects = useMemo(
    () => collectWorkItemBaselineProjects(workItems ?? [], Number.POSITIVE_INFINITY),
    [workItems],
  )
  const projectsKey = JSON.stringify(projects.map((project) => [project.teamId, project.projectId]))
  const projectRecords = useSWR(
    enabled && accessToken && projects.length > 0 ? ['plan-project-records', accessToken, projectsKey] as const : null,
    ([, token]) => readProjectRecords(token, projects),
    { shouldRetryOnError: false },
  )
  const baselineFor = useMemo(
    () => projectRecords.data ? createWorkItemBaselineLookup(projectRecords.data.baselines) : undefined,
    [projectRecords.data],
  )
  const shownWorkItems = useMemo(
    () => selectWorkItems ? selectWorkItems(workItems ?? emptyWorkItems) : workItems ?? emptyWorkItems,
    [selectWorkItems, workItems],
  )
  const rows = useMemo(() => createPlanRows({
    workItems: shownWorkItems,
    keepsHierarchy: scope.kind !== 'mine',
    ...(hierarchies.data ? { hierarchyByTeam: hierarchies.data.nodesByTeam } : {}),
    ...(baselineFor ? { baselineFor } : {}),
    raidEntriesByProject: projectRecords.data?.entriesByProject ?? emptyEntries,
  }), [baselineFor, hierarchies.data, projectRecords.data, scope.kind, shownWorkItems])

  // Files hold back only for what they would carry: a failure of a Project or Team whose lines the
  // view hides does not.
  const shownIncomplete = useMemo(() => shownWorkItems.some((item) => {
    if (hierarchies.error || hierarchies.data?.errorsByTeam.has(item.teamId)) return true
    if (!item.assignedProjectId) return false
    return Boolean(projectRecords.error) ||
      Boolean(projectRecords.data?.failedKeys.includes(createPlanProjectKey(item.teamId, item.assignedProjectId)))
  }), [hierarchies.data, hierarchies.error, projectRecords.data, projectRecords.error, shownWorkItems])

  const { mutate: reloadWorkItems } = workItemsQuery
  const { mutate: reloadHierarchies } = hierarchies
  const { mutate: reloadProjectRecords } = projectRecords
  const { cache, mutate: mutateCache } = useSWRConfig()
  // Held as text, so the reload, and the one read it runs at a time, stays the same between renders.
  const startKey = JSON.stringify(workItemsQuery.key ?? null)
  const startCacheKey = workItemsQuery.key ? unstable_serialize(workItemsQuery.key) : undefined
  // One read at a time, and each caller waits for a read started after it called, so a reload
  // after a saved change never settles with dates read before the change.
  // The plan's lists of every scope were read before the change, so they are dropped and read
  // afresh: a scope opened later, or opened while the change was on its way, shows no lines, and
  // so no graph, until its lines are read after the change. Only the scope the change was saved
  // from keeps its lines while it is read again, and only while it is still shown; the bound
  // mutator reads the scope shown now, which tells whether that is still the one. Lists of other
  // screens are left to their own reads.
  const retry = useMemo(() => createPlanReload(async () => {
    let shownLines: unknown
    await reloadWorkItems((current) => {
      shownLines = current
      return current
    }, { revalidate: false })
    const startShown = startCacheKey !== undefined && shownLines !== undefined &&
      cache.get(startCacheKey)?.data === shownLines
    // The global mutator only starts the reads of the lists it drops, so the scope shown now is
    // then read through the bound mutator as well, and the reload ends once its lines are in.
    const dropped = mutateCache(
      (key: unknown) => isPlanWorkItemListKey(key) &&
        !(startShown && JSON.stringify(key) === startKey),
      undefined,
      { revalidate: true },
    )
    await Promise.all([
      dropped.then(() => reloadWorkItems()),
      reloadHierarchies(),
      reloadProjectRecords(),
    ])
  }), [cache, mutateCache, reloadHierarchies, reloadProjectRecords, reloadWorkItems, startCacheKey, startKey])

  /** Finds a Team's read hierarchy with its revision, for a move planned on it. */
  const hierarchyFor = useCallback((teamId: string): PlanTeamHierarchy | undefined => {
    const nodes = hierarchies.data?.nodesByTeam.get(teamId)
    const graphRevision = hierarchies.data?.graphRevisionByTeam.get(teamId)
    return nodes && graphRevision !== undefined ? { nodes, graphRevision, readTeamIds: teamIds } : undefined
  }, [hierarchies.data, teamIds])

  return {
    rows,
    hierarchyFor,
    isLoading: Boolean(workItemsQuery.key) && workItemsQuery.isLoading,
    error: workItemsQuery.error,
    failedProjectCount: projectRecords.error ? projects.length : projectRecords.data?.failedKeys.length ?? 0,
    hierarchyUnavailable: Boolean(hierarchies.error) || (hierarchies.data?.errorsByTeam.size ?? 0) > 0,
    shownIncomplete,
    annotationsLoading: hierarchies.isLoading || projectRecords.isLoading,
    retry,
    sourceWorkItems: workItems ?? emptyWorkItems,
  }
}

/**
 * Tells whether a cache key holds a Workspace list in the shape the plan reads for one of its
 * scopes: my Work Items, a Team, or a Project of a Team, with or without completed ones.
 *
 * @param key - Cache key supplied by the global mutator.
 * @returns Whether the key caches a list of a plan scope.
 */
function isPlanWorkItemListKey(key: unknown): boolean {
  if (!Array.isArray(key) || key[0] !== 'workspace-work-items' || typeof key[3] !== 'string') return false
  const parts: unknown = JSON.parse(key[3])
  if (!Array.isArray(parts)) return false
  const [involvement, memberUserId, teamId, projectId, statusCategories] = parts
  if (memberUserId !== null || !Array.isArray(statusCategories) || statusCategories.length > 0) return false
  if (involvement === 'mine') return teamId === null && projectId === null
  return involvement === null && typeof teamId === 'string' && teamId !== ''
}

/**
 * Turns a plan scope into the server filter of `GET /api/work-items`.
 *
 * @param scope - Which Work Items to show.
 * @param includeCompleted - Whether completed and canceled Work Items are kept.
 * @returns The list filter.
 */
function createPlanFilter(scope: PlanScope, includeCompleted: boolean): WorkspaceWorkItemListFilter {
  const openOnly = includeCompleted ? {} : { openOnly: true }
  switch (scope.kind) {
    case 'mine':
      return { involvement: 'mine', ...openOnly }
    case 'team':
      return { teamId: scope.teamId, ...openOnly }
    case 'project':
      return { teamId: scope.teamId, projectId: scope.projectId, ...openOnly }
  }
}

/**
 * Reads the active baseline and the log of each Project. A Project whose baseline or log the
 * viewer cannot read is counted, and its readable half is still used.
 *
 * @param accessToken - Bearer token of the current session.
 * @param projects - Team-qualified Projects to read.
 * @returns The readable baselines and log entries, and the Projects with a failed read.
 */
async function readProjectRecords(
  accessToken: string,
  projects: readonly WorkItemBaselineProject[],
): Promise<PlanProjectRecords> {
  const settled = await Promise.all(projects.map((project) => Promise.allSettled([
    getProjectScheduleBaseline(project.teamId, project.projectId, accessToken),
    getProjectRaidLog(accessToken, project.teamId, project.projectId),
  ] as const)))
  const baselines: WorkItemBaselineProjectResult[] = []
  const entriesByProject = new Map<string, readonly ProjectRaidEntry[]>()
  const failedKeys: string[] = []
  settled.forEach(([baseline, log], index) => {
    const project = projects[index]
    if (!project) return
    if (baseline.status === 'fulfilled') baselines.push({ ...project, baseline: baseline.value.baseline })
    if (log.status === 'fulfilled') {
      entriesByProject.set(createPlanProjectKey(project.teamId, project.projectId), log.value.entries)
    }
    if (baseline.status === 'rejected' || log.status === 'rejected') {
      failedKeys.push(createPlanProjectKey(project.teamId, project.projectId))
    }
  })
  return { baselines, entriesByProject, failedKeys }
}
