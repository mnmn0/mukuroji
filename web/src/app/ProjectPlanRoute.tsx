import { Navigate, useLocation, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import { namesProjectPlanList, opensProjectPlanList, withProjectPlanListView } from '../projects/model/projectPlanMode'
import { resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project, or the
 * Work Item list for a URL with `mode=list`.
 *
 * A link that opens one Work Item or the create form without `mode=list` is first rewritten in
 * place to carry it, so the URL alone says which view is shown: the list can then consume those
 * parameters and a reload, history entry, or Project switch still shows the list. A Project that
 * more than one Team owns, reached without `teamId`, opens the list, which shows every owner's
 * Work Items.
 *
 * @returns The Project plan, the Work Item list, or the redirect that adds `mode=list`.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  if (opensProjectPlanList(location.search) && !namesProjectPlanList(location.search)) {
    return <Navigate replace to={{ pathname: location.pathname, search: withProjectPlanListView(location.search), hash: location.hash }} />
  }
  const queryTeamId = searchParams.get('teamId') || undefined
  const owners = workspace.teams.filter((team) =>
    (!queryTeamId || team.id === queryTeamId) && team.projects.some((project) => project.id === projectId))
  if (namesProjectPlanList(location.search) || owners.length > 1) return <TaskPage />
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  return <PlanScreen projectId={projectId} teamId={target?.team.id ?? queryTeamId ?? ''} />
}
