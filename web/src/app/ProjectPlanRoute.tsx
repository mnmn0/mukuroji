import { useState } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { PlanScreen } from '../pages/workspace/TeamTasksPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import { opensProjectPlanList, showsProjectPlanList } from '../projects/model/projectPlanMode'
import { resolveProjectTabsTarget } from '../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project, or the
 * Work Item list when the URL asks for it (`mode=list`, a Work Item, or the create form). A
 * Project that more than one Team owns, reached without `teamId`, also opens the list, which
 * shows every owner's Work Items. The list writes `mode=list` into every query it sets here, so
 * the URL keeps naming the list after it drops a parameter that opened it.
 *
 * While the plan holds a bulk apply whose answer never arrived, only a URL change, which the
 * plan asks about first, replaces it: a Project directory reload that adds a second owner keeps
 * the plan until the apply is settled.
 *
 * @returns The Project plan or the Work Item list.
 */
export function ProjectPlanRoute() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const [planHoldsUnconfirmedApply, setPlanHoldsUnconfirmedApply] = useState(false)
  const showsList = showsProjectPlanList(location, workspace.teams)
  if (showsList && (opensProjectPlanList(location.search) || !planHoldsUnconfirmedApply)) {
    // The plan is gone once the list shows, so nothing it held keeps the plan any longer.
    if (planHoldsUnconfirmedApply) setPlanHoldsUnconfirmedApply(false)
    return <TaskPage />
  }
  const queryTeamId = searchParams.get('teamId') || undefined
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  return (
    <PlanScreen
      projectId={projectId}
      teamId={target?.team.id ?? queryTeamId ?? ''}
      onBulkApplyUnconfirmedChange={setPlanHoldsUnconfirmedApply}
    />
  )
}
