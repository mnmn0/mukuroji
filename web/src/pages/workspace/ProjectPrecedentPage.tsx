import type { CreateProjectFromPrecedentRequest } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { createProjectFromPrecedent, ProjectPrecedentApiError } from '../../features/precedents/api/projectPrecedent'
import { createPrecedentsPath } from '../../features/precedents/model/precedentsPath'
import { useProjectPrecedent } from '../../features/precedents/queries/useProjectPrecedent'
import { ProjectPrecedentCopyForm } from '../../features/precedents/ui/ProjectPrecedentCopyForm'
import { ProjectPrecedentView, type ProjectPrecedentViewState } from '../../features/precedents/ui/ProjectPrecedentView'
import { createMutationRequestContext, type MutationRequestContext } from '../../shared/api/mutationHeaders'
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
  const navigate = useNavigate()
  const [isCopying, setIsCopying] = useState(false)
  const [hasCopyError, setHasCopyError] = useState(false)
  // One submission keeps its idempotency key across retries, so a retry after a lost response
  // finishes the same Project instead of creating a second one.
  const [copyContext, setCopyContext] = useState<{ request: string, context: MutationRequestContext }>()
  const canCopy = workspace.onCreateProject !== undefined && Boolean(workspace.accessToken && teamId && projectId)

  /** Creates the new Project and opens it. */
  const copy = async (request: CreateProjectFromPrecedentRequest) => {
    const { accessToken } = workspace
    if (!accessToken || !teamId || !projectId) return
    const key = JSON.stringify(request)
    const context = copyContext?.request === key ? copyContext.context : createMutationRequestContext()
    setCopyContext({ request: key, context })
    setIsCopying(true)
    setHasCopyError(false)
    try {
      const created = await createProjectFromPrecedent(accessToken, teamId, projectId, request, context)
      setCopyContext(undefined)
      await navigate(created.href)
    } catch (copyError) {
      const action = workspace.resolveSessionErrors([copyError])
      if (action) workspace.onSessionErrorAction(action)
      setHasCopyError(true)
    } finally {
      setIsCopying(false)
    }
  }
  let state: ProjectPrecedentViewState = 'loading'
  if (!teamId) state = 'missing-team'
  else if (error instanceof ProjectPrecedentApiError && (error.status === 403 || error.status === 404)) state = 'not-found'
  else if (error !== undefined) state = 'error'
  return (
    <WorkspaceRouteContent>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectPrecedentView
          backHref={createPrecedentsPath()}
          {...(canCopy && read.data && read.data.steps.length > 0 ? {
            copyForm: (
              <ProjectPrecedentCopyForm
                defaultStartDate={new Date().toISOString().slice(0, 10)}
                hasError={hasCopyError}
                isSubmitting={isCopying}
                // A newly read procedure starts a fresh form.
                key={`${read.data.teamId}/${read.data.projectId}`}
                onSubmit={(request) => void copy(request)}
                procedure={read.data}
                t={t}
              />
            ),
          } : {})}
          locale={workspace.locale}
          state={state}
          t={t}
          {...(read.data ? { procedure: read.data } : {})}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
