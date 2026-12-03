import { useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { useProjectIssues } from '../../issues/queries/useWorkItems'
import { ProjectDirectoryApiError } from '../../projects/api'
import { createProjectCharterFormValues, createProjectCharterUpdateInput } from '../../projects/model/projectCharterView'
import { useProjectCharterActions } from '../../projects/mutations/useProjectCharterActions'
import { useSaveProjectRetrospective } from '../../projects/mutations/useSaveProjectRetrospective'
import { useProjectDecisionLog } from '../../projects/queries/useProjectDecisionLog'
import { useProjectRaidLog } from '../../projects/queries/useProjectRaidLog'
import { useProjectRetrospective } from '../../projects/queries/useProjectRetrospective'
import { ProjectClosureContainer } from '../../projects/ui/ProjectClosureContainer'
import type { ProjectClosureEvidenceOption } from '../../projects/ui/ProjectClosureView'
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
  const retrospective = useProjectRetrospective(token, teamId, projectId, canRead)
  const saveRetrospectiveRequest = useSaveProjectRetrospective(token, teamId, projectId)
  const raidLog = useProjectRaidLog(token, teamId, projectId, canRead)
  const decisionLog = useProjectDecisionLog(token, teamId, projectId, canRead)
  const workItems = useProjectIssues(token, projectId, canRead)

  const evidenceOptions = useMemo(() => [
    ...(decisionLog.data?.entries ?? []).map((entry): ProjectClosureEvidenceOption => ({ kind: 'decision', id: entry.id, label: entry.title })),
    ...(raidLog.data?.entries ?? []).map((entry): ProjectClosureEvidenceOption => ({ kind: 'raid', id: entry.id, label: entry.title })),
  ], [decisionLog.data, raidLog.data])
  const destinationOptions = useMemo(
    () => (team?.projects ?? [])
      .filter((candidate) => candidate.id !== projectId)
      .map((candidate) => ({ id: candidate.id, name: candidate.name })),
    [projectId, team],
  )

  // A caller who cannot read Work Items (an Enterprise role without work-items.read) still reads
  // the retrospective and closes the Project; only the list of new unfinished items is missing.
  const teamWorkItems = useMemo(
    () => workItems.data?.filter((workItem) => workItem.teamId === teamId),
    [teamId, workItems.data],
  )
  const workItemsSettled = teamWorkItems !== undefined || Boolean(workItems.error)
  const reloadRecords = () => {
    void raidLog.mutate()
    void decisionLog.mutate()
    void workItems.mutate()
  }
  const hasLoadError = Boolean(retrospective.error) || charter.hasLoadError
  const sessionErrors = [retrospective.error, workItems.error, raidLog.error, decisionLog.error]
  if (!team || !project || !teamId) {
    return (
      <WorkspaceRouteContent isLoading={workspace.isLoading}>
        <p className="px-[clamp(16px,3vw,34px)] py-5 text-sm font-semibold text-fg-505967" role="status">
          {t('projects.closure.error.notFound')}
        </p>
      </WorkspaceRouteContent>
    )
  }
  const charterState = charter.state
  if (!charterState || !retrospective.data || !workItemsSettled) {
    return (
      <WorkspaceRouteContent isLoading={!hasLoadError} sessionErrors={sessionErrors}>
        <div className="grid gap-2 px-[clamp(16px,3vw,34px)] py-5">
          <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.closure.error.load')}</p>
          <button className="workbench-button-secondary min-h-11 w-fit px-4" type="button" onClick={() => {
            void retrospective.mutate()
            charter.reload()
            reloadRecords()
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
    <WorkspaceRouteContent isLoading={workspace.isLoading} sessionErrors={sessionErrors}>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <ProjectClosureContainer
          key={`${teamId}/${projectId}`}
          canEdit={retrospective.data.viewer.canEdit && charterState.lifecycleState !== 'archived'}
          decisions={decisionLog.data?.entries ?? []}
          destinationOptions={destinationOptions}
          evidenceOptions={evidenceOptions}
          initialRetrospective={retrospective.data.retrospective}
          initialCharterRevision={charterState.revision}
          initialTags={charterState.charter.tags.join(', ')}
          isClosed={charterState.lifecycleState === 'closed'}
          isConflict={isConflict}
          locale={workspace.locale}
          overviewHref={createProjectOverviewPath(projectId, teamId)}
          projectName={project.name}
          raidEntries={raidLog.data?.entries ?? []}
          t={t}
          recordsLoaded={raidLog.data !== undefined && decisionLog.data !== undefined}
          recordsUnavailable={Boolean(raidLog.error || decisionLog.error)}
          workItems={teamWorkItems}
          onReloadRecords={reloadRecords}
          onClose={async () => {
            const closed = await charter.transition(charterState.revision, 'closed')
            return closed ? { tags: closed.charter.tags.join(', '), charterRevision: closed.revision } : undefined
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
