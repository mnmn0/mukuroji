import { useMemo } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { ProjectPrecedentApiError } from '../../features/precedents/api/projectPrecedent'
import { formatLocalIsoDate } from '../../features/precedents/model/precedentCopyStartDate'
import { readPrecedentsBackHref } from '../../features/precedents/model/precedentsPath'
import { useCopyProjectPrecedent } from '../../features/precedents/mutations/useCopyProjectPrecedent'
import { useProjectPrecedent } from '../../features/precedents/queries/useProjectPrecedent'
import { ProjectPrecedentCopyForm } from '../../features/precedents/ui/ProjectPrecedentCopyForm'
import { ProjectPrecedentView, type ProjectPrecedentViewState } from '../../features/precedents/ui/ProjectPrecedentView'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders `/projects/:projectId/precedent?teamId=`: how a past Project went, rebuilt from its records (#865).
 *
 * @returns The procedure screen inside the shared Workspace shell.
 */
export function ProjectPrecedentPage() {
  const { projectId } = useParams()
  const [searchParams] = useSearchParams()
  const teamId = searchParams.get('teamId')?.trim() || undefined
  // The route reuses this page for another past Project; a new screen per Project leaves a copy
  // sent from the previous one without a screen to open it from or to show its result on.
  return (
    <ProjectPrecedentScreen
      key={`${teamId ?? ''}/${projectId ?? ''}`}
      {...(teamId ? { teamId } : {})}
      {...(projectId ? { projectId } : {})}
    />
  )
}

/** Props of {@link ProjectPrecedentScreen}. */
type ProjectPrecedentScreenProps = {
  /** Team that owns the past Project, from the query string. */
  teamId?: string
  /** The past Project, from the path. */
  projectId?: string
}

/**
 * Renders the procedure and the copy form of one past Project.
 *
 * @param props - The past Project.
 * @returns The procedure screen inside the shared Workspace shell.
 */
function ProjectPrecedentScreen({ projectId, teamId }: ProjectPrecedentScreenProps) {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const location = useLocation()
  const read = useProjectPrecedent(
    workspace.canLoadWorkspaceData ? workspace.accessToken : undefined,
    teamId,
    projectId,
    (error) => {
      const action = workspace.resolveSessionErrors([error])
      if (action) workspace.onSessionErrorAction(action)
    },
  )
  const { error } = read
  const navigate = useNavigate()
  const { onProjectCreated } = workspace
  const copier = useCopyProjectPrecedent({
    ...(workspace.accessToken ? { accessToken: workspace.accessToken } : {}),
    ...(teamId ? { teamId } : {}),
    ...(projectId ? { projectId } : {}),
    onProjectCreated: async () => {
      await onProjectCreated?.()
    },
    onOpen: (created) => navigate(created.href),
    onError: (copyError) => {
      const action = workspace.resolveSessionErrors([copyError])
      if (action) workspace.onSessionErrorAction(action)
    },
  })
  const canCopy = onProjectCreated !== undefined && Boolean(workspace.accessToken && teamId && projectId)

  let state: ProjectPrecedentViewState = 'loading'
  if (!teamId) state = 'missing-team'
  else if (error instanceof ProjectPrecedentApiError && (error.status === 403 || error.status === 404)) state = 'not-found'
  else if (error !== undefined) state = 'error'
  return (
    <WorkspaceRouteContent>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectPrecedentView
          backHref={readPrecedentsBackHref(location.state)}
          {...(canCopy && read.data && error === undefined && read.data.steps.length > 0 ? {
            copyForm: (
              <ProjectPrecedentCopyForm
                defaultStartDate={formatLocalIsoDate(new Date())}
                hasError={copier.hasError}
                {...(copier.refusal ? { refusal: copier.refusal } : {})}
                isSubmitting={copier.isCopying}
                // A newly read procedure starts a fresh form.
                key={`${read.data.teamId}/${read.data.projectId}`}
                onSubmit={(request) => void copier.copy(request)}
                procedure={read.data}
                t={t}
              />
            ),
          } : {})}
          onRetry={() => void read.mutate()}
          locale={workspace.locale}
          state={state}
          t={t}
          {...(read.data && error === undefined ? { procedure: read.data } : {})}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
