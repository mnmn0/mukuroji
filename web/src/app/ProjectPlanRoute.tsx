import { Navigate, useLocation, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import {
  keepProjectPlanListView,
  opensProjectPlanList,
  showsProjectPlanList,
  withProjectPlanTeam,
} from '../projects/model/projectPlanMode'
import { resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project, or the
 * Work Item list when the URL asks for it (`mode=list`, a Work Item, or the create form). A
 * Project that more than one Team owns, reached without `teamId`, also opens the list, which
 * shows every owner's Work Items. The list writes `mode=list` into every query it sets here, so
 * the URL keeps naming the list after it drops a parameter that opened it. A URL that opens the
 * list only because several Teams own the Project gets `mode=list` in place, beside the mounted
 * list, so a link copied straight away opens the list for anyone, whichever owners they see.
 *
 * The plan writes the Team it shows into the URL as `teamId`, in place and beside the mounted
 * plan, so the URL alone says which Team's plan is open: a Project directory reload that adds a
 * second owner cannot turn it into the list, and a copied link opens the same plan.
 *
 * @returns The Project plan or the Work Item list.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  if (showsProjectPlanList(location, workspace.teams)) {
    return (
      <>
        {opensProjectPlanList(location.search) ? null : (
          <Navigate
            replace
            to={{
              pathname: location.pathname,
              search: `?${keepProjectPlanListView(location.pathname, searchParams).toString()}`,
              hash: location.hash,
            }}
          />
        )}
        <TaskPage />
      </>
    )
  }
  const queryTeamId = searchParams.get('teamId') || undefined
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  const teamId = target?.team.id ?? queryTeamId ?? ''
  const namesTeam = queryTeamId !== undefined || teamId === ''
  return (
    <>
      {namesTeam ? null : (
        <Navigate
          replace
          to={{ pathname: location.pathname, search: withProjectPlanTeam(location.search, teamId), hash: location.hash }}
        />
      )}
      <PlanScreen projectId={projectId} teamId={teamId} />
    </>
  )
}
