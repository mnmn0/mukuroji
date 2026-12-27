import type { CanonicalWorkItem, ProjectRaidEntry, WorkspaceWorkItemListFilter } from '@mukuroji/contracts'
import { useCallback, useMemo, useRef } from 'react'
import useSWR, { useSWRConfig } from 'swr'
import { isWorkspaceOrProjectWorkItemListKey, useWorkspaceWorkItems } from '../../../issues/queries/useWorkItems'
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
  const { mutate: mutateCache } = useSWRConfig()
  // The key of the lines shown now. A reload started before the scope changed reads the shown
  // scope's lines through the bound mutators, so it leaves that key to them and waits for their read.
  const shownWorkItemsKeyRef = useRef('')
  shownWorkItemsKeyRef.current = JSON.stringify(workItemsQuery.key ?? null)
  // One read at a time, and each caller waits for a read started after it called, so a reload
  // after a saved change never settles with dates read before the change.
  // The Workspace lists of other scopes were read before the change too, so they are dropped and
  // read afresh: a scope opened later, or opened while the change was on its way, shows its lines
  // and the graph only once its lines are read after the change.
  const retry = useMemo(() => createPlanReload(async () => {
    await Promise.all([
      reloadWorkItems(),
      reloadHierarchies(),
      reloadProjectRecords(),
      mutateCache(
        (key: unknown) => isWorkspaceOrProjectWorkItemListKey(key) && JSON.stringify(key) !== shownWorkItemsKeyRef.current,
        undefined,
        { revalidate: true },
      ),
    ])
  }), [mutateCache, reloadHierarchies, reloadProjectRecords, reloadWorkItems])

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
