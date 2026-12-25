import { useState } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import { opensProjectPlanList, showsProjectPlanList } from '../projects/model/projectPlanMode'
import { resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/** The Team a Project plan tab's plan was opened for, and the URL it was opened at. */
type ShownPlan = {
  /** Path and `teamId` of the URL the plan was opened at. */
  urlKey: string
  /** Team whose plan is shown. */
  teamId: string
}

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project, or the
 * Work Item list when the URL asks for it (`mode=list`, a Work Item, or the create form). A
 * Project that more than one Team owns, reached without `teamId`, also opens the list, which
 * shows every owner's Work Items. The list writes `mode=list` into every query it sets here, so
 * the URL keeps naming the list after it drops a parameter that opened it.
 *
 * Once the plan is open for one Team, only a URL change replaces it: a Project directory reload
 * that adds a second owner keeps the plan, and any bulk apply it holds, on that Team. A URL
 * change goes through the plan's leave prompt first.
 *
 * @returns The Project plan or the Work Item list.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const [shownPlan, setShownPlan] = useState<ShownPlan>()
  const queryTeamId = searchParams.get('teamId') || undefined
  const urlKey = JSON.stringify([location.pathname, queryTeamId ?? null])
  const keepsShownPlan = shownPlan?.urlKey === urlKey && !opensProjectPlanList(location.search)
  if (!keepsShownPlan && showsProjectPlanList(location, workspace.teams)) {
    if (shownPlan !== undefined) setShownPlan(undefined)
    return <TaskPage />
  }
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  const teamId = keepsShownPlan ? shownPlan.teamId : target?.team.id ?? queryTeamId ?? ''
  // Only a plan opened for a known Team is kept, so a URL read before the directory loads still
  // opens the list once the directory shows several owners.
  if (!keepsShownPlan && teamId !== '' && (shownPlan?.urlKey !== urlKey || shownPlan.teamId !== teamId)) {
    setShownPlan({ urlKey, teamId })
  }
  return <PlanScreen projectId={projectId} teamId={teamId} />
}
