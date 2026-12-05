import { useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { formatLocalCalendarDate } from '../../features/focus-queue/model/homeQueue'
import type { PlanScope } from '../../features/plan/model/planRows'
import { usePlanRows } from '../../features/plan/queries/usePlanRows'
import { PlanView } from '../../features/plan/ui/PlanView'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectIssuesPath } from '../../shared/routing/paths'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Shows the plan of one Project without the scope switch: the same plan as a Team's Tasks, fixed
 * to this Project, with a button that opens the editable Work Item list.
 *
 * @returns The plan inside the shared Workspace shell.
 */
export function ProjectPlanPage() {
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
