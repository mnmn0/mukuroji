import { useState } from 'react'
import { useLocation, useNavigationType, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import { opensProjectPlanList } from '../projects/model/projectPlanMode'
import { resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/** The view the plan tab showed for one path, kept to decide what a replaced URL shows. */
type ShownPlanView = {
  /** Path the view was shown for. */
  pathname: string
  /** Whether that view was the Work Item list. */
  list: boolean
}

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project, or the
 * Work Item list for a link that opens one Work Item or the create form.
 *
 * The list rewrites its own URL in place as it consumes those parameters, so a replaced URL on
 * the same path keeps the list open; a new history entry without them, such as the plan tab link
 * or closing the Work Item, shows the plan. A Project that more than one Team owns, reached
 * without `teamId`, opens the list, which shows every owner's Work Items.
 *
 * @returns The Project plan or the Work Item list.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const navigationType = useNavigationType()
  const [shown, setShown] = useState<ShownPlanView>()
  const queryTeamId = searchParams.get('teamId') || undefined
  const owners = workspace.teams.filter((team) =>
    (!queryTeamId || team.id === queryTeamId) && team.projects.some((project) => project.id === projectId))
  const keepsList = navigationType === 'REPLACE' && shown?.pathname === location.pathname && shown.list
  const list = opensProjectPlanList(location.search) || keepsList || owners.length > 1
  if (shown?.pathname !== location.pathname || shown.list !== list) {
    setShown({ pathname: location.pathname, list })
  }
  if (list) return <TaskPage />
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  return <PlanScreen projectId={projectId} teamId={target?.team.id ?? queryTeamId ?? ''} />
}
