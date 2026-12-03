import type { ProjectRaidEntry, WorkspaceWorkItemListFilter } from '@mukuroji/contracts'
import { useMemo } from 'react'
import useSWR from 'swr'
import { useWorkspaceWorkItems } from '../../../issues/queries/useWorkItems'
import { getProjectRaidLog } from '../../../projects/api/raidLog'
import { collectWorkItemBaselineProjects, type WorkItemBaselineProject } from '../../../work-items/model/workItemScheduleBaselines'
import { useTeamWorkItemHierarchies } from '../../../work-items/queries/useTeamWorkItemHierarchies'
import { useWorkItemScheduleBaselines } from '../../../work-items/queries/useWorkItemScheduleBaselines'
import { createPlanProjectKey, createPlanRows, type PlanRowsState, type PlanScope } from '../model/planRows'

/** Project log entries of the plan's Projects, and how many Projects could not be read. */
type PlanRaidLogs = {
  /** Entries keyed by {@link createPlanProjectKey}. */
  entriesByProject: ReadonlyMap<string, readonly ProjectRaidEntry[]>
  /** Projects whose log the viewer could not read. */
  failedCount: number
}

const emptyRaidLogs: PlanRaidLogs = { entriesByProject: new Map(), failedCount: 0 }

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
 * @returns The plan lines and their load state.
 */
export function usePlanRows(
  accessToken: string | undefined,
  scope: PlanScope,
  includeCompleted: boolean,
  enabled: boolean,
): PlanRowsState {
  const filter = useMemo(() => createPlanFilter(scope, includeCompleted), [scope, includeCompleted])
  const workItemsQuery = useWorkspaceWorkItems(accessToken, enabled, false, filter)
  const workItems = workItemsQuery.data
  const teamIds = useMemo(() => [...new Set((workItems ?? []).map((item) => item.teamId))], [workItems])
  const hierarchies = useTeamWorkItemHierarchies(accessToken, teamIds, enabled)
  const baselineFor = useWorkItemScheduleBaselines(accessToken, workItems ?? [], enabled)
  // Every Project is read, not only the first ones the baseline lookup is capped at, so no line
  // silently misses a pending change.
  const projects = useMemo(
    () => collectWorkItemBaselineProjects(workItems ?? [], Number.POSITIVE_INFINITY),
    [workItems],
  )
  const projectsKey = JSON.stringify(projects.map((project) => [project.teamId, project.projectId]))
  const raidLogs = useSWR(
    enabled && accessToken && projects.length > 0 ? ['plan-raid-logs', accessToken, projectsKey] as const : null,
    ([, token]) => readRaidLogs(token, projects),
    { shouldRetryOnError: false },
  )
  const rows = useMemo(() => createPlanRows({
    workItems: workItems ?? [],
    keepsHierarchy: scope.kind !== 'mine',
    ...(hierarchies.data ? { hierarchyByTeam: hierarchies.data.nodesByTeam } : {}),
    ...(baselineFor ? { baselineFor } : {}),
    raidEntriesByProject: (raidLogs.data ?? emptyRaidLogs).entriesByProject,
  }), [baselineFor, hierarchies.data, raidLogs.data, scope.kind, workItems])

  return {
    rows,
    isLoading: Boolean(workItemsQuery.key) && workItemsQuery.isLoading,
    error: workItemsQuery.error,
    failedChangeRequestProjectCount: raidLogs.error ? projects.length : raidLogs.data?.failedCount ?? 0,
    hierarchyUnavailable: Boolean(hierarchies.error) || (hierarchies.data?.errorsByTeam.size ?? 0) > 0,
    retry: () => {
      void workItemsQuery.mutate()
      void hierarchies.mutate()
      void raidLogs.mutate()
    },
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
 * Reads the Project logs that may hold pending change requests; a log the viewer cannot read is
 * counted and skipped.
 *
 * @param accessToken - Bearer token of the current session.
 * @param projects - Team-qualified Projects to read.
 * @returns The entries of each readable log and the number of failed reads.
 */
async function readRaidLogs(
  accessToken: string,
  projects: readonly WorkItemBaselineProject[],
): Promise<PlanRaidLogs> {
  const settled = await Promise.allSettled(projects.map((project) =>
    getProjectRaidLog(accessToken, project.teamId, project.projectId)))
  const entriesByProject = new Map<string, readonly ProjectRaidEntry[]>()
  let failedCount = 0
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      entriesByProject.set(createPlanProjectKey(result.value.teamId, result.value.projectId), result.value.entries)
    } else {
      failedCount += 1
    }
  }
  return { entriesByProject, failedCount }
}
