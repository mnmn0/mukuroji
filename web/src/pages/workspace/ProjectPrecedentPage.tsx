import { useMemo } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { ProjectPrecedentApiError } from '../../features/precedents/api/projectPrecedent'
import { readPrecedentsBackHref } from '../../features/precedents/model/precedentsPath'
import { useProjectPrecedent } from '../../features/precedents/queries/useProjectPrecedent'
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
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const { projectId } = useParams()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const teamId = searchParams.get('teamId')?.trim() || undefined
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
  let state: ProjectPrecedentViewState = 'loading'
  if (!teamId) state = 'missing-team'
  else if (error instanceof ProjectPrecedentApiError && (error.status === 403 || error.status === 404)) state = 'not-found'
  else if (error !== undefined) state = 'error'
  return (
    <WorkspaceRouteContent>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectPrecedentView
          backHref={readPrecedentsBackHref(location.state)}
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
