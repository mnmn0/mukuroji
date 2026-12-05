import { Navigate, useLocation, useSearchParams } from 'react-router'
import { ProjectPlanPage } from '../pages/workspace/ProjectPlanPage'
import { TaskPage } from '../pages/workspace/TaskPage'
import { projectPlanListView, projectPlanViewParameter } from '../shared/routing/paths'
import { TASK_VIEW_ID_PARAMETER, TASK_VIEW_OVERRIDE_PARAMETER } from '../task-views/model/taskViewUrlState'

/**
 * Query parameters that open one Work Item, the create form, the permissions tab, or a saved or
 * temporary Work Item list view of a Project.
 */
const taskPageParameters = [
  'issueId',
  'create',
  'tab',
  'commentId',
  'rootCommentId',
  TASK_VIEW_ID_PARAMETER,
  TASK_VIEW_OVERRIDE_PARAMETER,
] as const

/** Query parameters that the Work Item list removes once it has opened what they ask for. */
const consumedTaskPageParameters = ['create', 'tab'] as const

/**
 * Renders a Project's plan tab: the same plan as a Team's Tasks, fixed to this Project.
 *
 * `mode=list` opens the editable Work Item list (table, Gantt editing, calendar, saved views). A
 * link that opens one Work Item or a saved view lands in the list too. A link that opens the create
 * form or the permissions tab without `mode=list` gets it added first, because the list removes
 * those parameters once it has opened them and the plain URL would show the plan again.
 *
 * @returns The Project plan, the editable Work Item list, or a redirect into the list.
 */
export function ProjectPlanRoute() {
  const [searchParams] = useSearchParams()
  const location = useLocation()
  if (searchParams.get(projectPlanViewParameter) === projectPlanListView) return <TaskPage />
  if (consumedTaskPageParameters.some((name) => searchParams.has(name))) {
    const listSearchParams = new URLSearchParams(searchParams)
    listSearchParams.set(projectPlanViewParameter, projectPlanListView)
    return (
      <Navigate
        replace
        state={location.state}
        to={{ pathname: location.pathname, search: `?${listSearchParams.toString()}`, hash: location.hash }}
      />
    )
  }
  if (taskPageParameters.some((name) => searchParams.has(name))) return <TaskPage />
  return <ProjectPlanPage />
}
