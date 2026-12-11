import { useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { ProjectDirectoryApiError } from '../../projects/api'
import { createProjectCharterFormValues, createProjectCharterUpdateInput } from '../../projects/model/projectCharterView'
import { useProjectCharterActions } from '../../projects/mutations/useProjectCharterActions'
import { useSaveProjectRetrospective } from '../../projects/mutations/useSaveProjectRetrospective'
import { useProjectClosureData } from '../../projects/queries/useProjectClosureData'
import { ProjectClosureContainer } from '../../projects/ui/ProjectClosureContainer'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectOverviewPath } from '../../shared/routing/paths'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the Team-qualified screen that comes before closing a Project: the manager checks
 * lessons drafted from the records, leaves a summary and tags for later readers, decides where
 * unfinished Work Items go, and closes the Project (ADR 0130).
 *
 * @returns Closure content rendered inside the shared Workspace shell.
 */
export function ProjectClosurePage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const projectId = params.projectId ?? ''
  const teamId = searchParams.get('teamId') ?? undefined
  const team = workspace.teams.find((candidate) => candidate.id === teamId)
  const project = team?.projects.find((candidate) => candidate.id === projectId)
  const canRead = workspace.canLoadWorkspaceData && Boolean(team && project)
  const token = workspace.accessToken

  // Failed saves and the close go to the session guard too, so an expired session or a blocked
  // network signs in again instead of only showing the screen's error message.
  const { guardEnterpriseSession } = workspace
  const charter = useProjectCharterActions({
    accessToken: token,
    teamId,
    projectId,
    enabled: canRead,
    onSessionError: (error) => {
      guardEnterpriseSession(Promise.reject(error)).catch(() => undefined)
    },
  })
  const data = useProjectClosureData(token, teamId, projectId, canRead)
  const saveRetrospectiveRequest = useSaveProjectRetrospective(token, teamId, projectId)
  const destinationOptions = useMemo(
    () => (team?.projects ?? [])
      .filter((candidate) => candidate.id !== projectId)
      .map((candidate) => ({ id: candidate.id, name: candidate.name })),
    [projectId, team],
  )
  const hasLoadError = data.retrospectiveFailed || charter.hasLoadError
  if (!team || !project || !teamId) {
    return (
      <WorkspaceRouteContent isLoading={workspace.isLoading}>
        <p className="px-[clamp(16px,3vw,34px)] py-5 text-sm font-semibold text-fg-505967" role="status">
          {t('projects.closure.error.notFound')}
        </p>
      </WorkspaceRouteContent>
    )
  }
  // A refused read wins over a retrospective SWR kept from before, so a viewer who lost access
  // does not keep seeing it.
  if (data.retrospectiveDenied) {
    return (
      <WorkspaceRouteContent isLoading={false} sessionErrors={data.sessionErrors}>
        <div className="grid gap-2 px-[clamp(16px,3vw,34px)] py-5">
          <p className="text-sm font-semibold text-fg-red-700" data-testid="project-closure-denied" role="alert">
            {t('projects.closure.error.forbidden')}
          </p>
          <button className="workbench-button-secondary min-h-11 w-fit px-4" data-testid="project-closure-denied-reload" type="button" onClick={() => {
            data.reloadAll()
            charter.reload()
          }}>
            {t('projects.closure.reload')}
          </button>
        </div>
      </WorkspaceRouteContent>
    )
  }
  const charterState = charter.state
  const retrospective = data.retrospective
  if (!charterState || !retrospective || !data.workItemsSettled) {
    return (
      <WorkspaceRouteContent isLoading={!hasLoadError} sessionErrors={data.sessionErrors}>
        <div className="grid gap-2 px-[clamp(16px,3vw,34px)] py-5">
          <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.closure.error.load')}</p>
          <button className="workbench-button-secondary min-h-11 w-fit px-4" type="button" onClick={() => {
            data.reloadAll()
            charter.reload()
          }}>
            {t('projects.closure.reload')}
          </button>
        </div>
      </WorkspaceRouteContent>
    )
  }

  /**
   * Saves the charter tags against the revision the closure screen read them at.
   *
   * @param tags - Comma-separated tags typed on the closure screen.
   * @param charterRevision - Charter revision the tags were read at.
   * @returns The stored tags, comma-separated, and the new charter revision.
   * @throws ProjectDirectoryApiError 409 when the charter changed since then.
   */
  const saveTags = async (tags: string, charterRevision: number) => {
    const values = { ...createProjectCharterFormValues(charterState.charter), tags }
    const next = await charter.save(createProjectCharterUpdateInput(values, charterRevision))
    if (!next) throw new Error('The charter is not loaded.')
    return { tags: next.charter.tags.join(', '), charterRevision: next.revision }
  }

  return (
    <WorkspaceRouteContent isLoading={workspace.isLoading} sessionErrors={data.sessionErrors}>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectClosureContainer
          // A different signed-in user starts from a fresh form, so nothing typed or read in an
          // earlier session stays on screen.
          key={`${workspace.userKey ?? ''}/${teamId}/${projectId}`}
          canEdit={retrospective.viewer.canEdit && charterState.lifecycleState !== 'archived'}
          decisions={data.decisions}
          destinationOptions={destinationOptions}
          evidenceOptions={data.evidenceOptions}
          initialRetrospective={retrospective.retrospective}
          initialCharterRevision={charterState.revision}
          initialTags={charterState.charter.tags.join(', ')}
          isClosed={charterState.lifecycleState === 'closed'}
          isConflict={isConflict}
          locale={workspace.locale}
          overviewHref={createProjectOverviewPath(projectId, teamId)}
          projectName={project.name}
          raidEntries={data.raidEntries}
          t={t}
          recordsLoaded={data.recordsLoaded}
          recordsUnavailable={data.recordsUnavailable}
          workItems={data.workItems}
          projectWorkItemIds={data.projectWorkItemIds}
          workItemsStale={data.workItemsStale}
          onReloadRecords={data.reloadRecords}
          onClose={async () => {
            const closed = await charter.transition(charterState.revision, 'closed')
            return closed ? { tags: closed.charter.tags.join(', '), charterRevision: closed.revision } : undefined
          }}
          onLoadLatest={async () => {
            const [latestRetrospective, latestCharter] = await Promise.all([data.reloadRetrospective(), charter.refresh()])
            if (!latestRetrospective || !latestCharter) throw new Error('The latest retrospective or charter could not be read.')
            return {
              retrospective: latestRetrospective.retrospective,
              tags: latestCharter.charter.tags.join(', '),
              charterRevision: latestCharter.revision,
            }
          }}
          onSaveRetrospective={(request) => guardEnterpriseSession(saveRetrospectiveRequest(request))}
          onSaveTags={saveTags}
        />
      </div>
    </WorkspaceRouteContent>
  )
}

/**
 * Tells whether a request failed because someone else changed the record first.
 *
 * @param error - Thrown error.
 * @returns Whether the error is a 409.
 */
function isConflict(error: unknown) {
  return error instanceof ProjectDirectoryApiError && error.status === 409
}
