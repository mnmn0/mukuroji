import { useMemo, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { formatLocalCalendarDate } from '../../features/focus-queue/model/homeQueue'
import type { PlanScope } from '../../features/plan/model/planRows'
import { usePlanRows } from '../../features/plan/queries/usePlanRows'
import { PlanView } from '../../features/plan/ui/PlanView'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectIssuesPath, projectPlanListView, projectPlanViewParameter } from '../../shared/routing/paths'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { TASK_VIEW_ID_PARAMETER, TASK_VIEW_OVERRIDE_PARAMETER } from '../../task-views/model/taskViewUrlState'
import { TaskPage } from './TaskPage'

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
export function ProjectPlanPage() {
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
  return <ProjectPlan />
}

/**
 * Shows the plan of one Project without the scope switch.
 *
 * @returns The plan inside the shared Workspace shell.
 */
function ProjectPlan() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const [includeCompleted, setIncludeCompleted] = useState(false)
  const { data: currentUser } = useCurrentUser(workspace.accessToken)
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const queryTeamId = searchParams.get('teamId') ?? undefined
  const team = workspace.teams.find((candidate) =>
    (!queryTeamId || candidate.id === queryTeamId) && candidate.projects.some((project) => project.id === projectId))
  const teamId = team?.id ?? queryTeamId ?? ''
  const project = team?.projects.find((candidate) => candidate.id === projectId)
  const projects = useMemo(() => project ? [{ id: project.id, name: project.name }] : [], [project])
  const scope = useMemo<PlanScope>(() => ({ kind: 'project', teamId, projectId }), [projectId, teamId])
  const plan = usePlanRows(workspace.accessToken, scope, includeCompleted, workspace.canLoadWorkspaceData && Boolean(project))

  /** Opens the editable Work Item list of this Project. */
  const openList = () => {
    navigate(createProjectIssuesPath(projectId, teamId))
  }

  /** Opens the create form of this Project. */
  const startCreate = () => {
    const url = new URL(createProjectIssuesPath(projectId, teamId), 'http://localhost')
    url.searchParams.set('create', '1')
    navigate(`${url.pathname}?${url.searchParams.toString()}`)
  }

  return (
    <WorkspaceRouteContent sessionErrors={[plan.error]}>
      <div className="px-[clamp(16px,3vw,32px)] py-4">
        <PlanView
          includeCompleted={includeCompleted}
          onIncludeCompletedChange={setIncludeCompleted}
          onOpenList={openList}
          onOpenWorkItem={workspace.onOpenTask}
          {...(project && canMutateWorkspaceContent(currentUser) ? { onCreate: startCreate } : {})}
          plan={plan}
          projects={projects}
          scope={scope}
          t={t}
          teamId={teamId}
          today={formatLocalCalendarDate(new Date())}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
