import { useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { getAuthSession, isSameAuthSessionToken } from '../../auth/session'
import { isActiveProjectAssignmentCandidate } from '../../projects/api'
import { createDecisionDateTimeFormatter } from '../../projects/model/projectDecisionMessages'
import { listProjectTeams, resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { useProjectDecisionCandidates } from '../../projects/queries/useProjectDecisionLog'
import { useProjectMembers } from '../../projects/queries/useProjectMembers'
import { ProjectDecisionCandidatesSection } from '../../projects/ui/ProjectDecisionCandidatesSection'
import { ProjectDecisionLogSection } from '../../projects/ui/ProjectDecisionLogSection'
import { ProjectRaidLogSection } from '../../projects/ui/ProjectRaidLogSection'
import { ProjectTeamChoice } from '../../projects/ui/ProjectTeamChoice'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Project's records tab: decision candidates found in Slack and GitHub first, then the
 * decision log, then risks, issues, and change requests (ADR 0114, ADR 0133).
 *
 * @returns The records tab content inside the shared Workspace shell.
 */
export function ProjectRecordsPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const projectId = params.projectId ?? ''
  // The same Team lookup as the tab bar, so a link without `teamId` opens when one Team lists the Project.
  const target = resolveProjectTabsTarget(workspace.teams, projectId, searchParams.get('teamId') ?? undefined)
  const team = target?.team
  const project = target?.project
  const canRead = workspace.canLoadWorkspaceData && Boolean(team && project)
  const members = useProjectMembers(workspace.accessToken, projectId, canRead, team?.id)
  // The same request the candidates section reads; an expired session sends the viewer to sign in.
  const candidates = useProjectDecisionCandidates(workspace.accessToken, team?.id, projectId, canRead)
  const memberOptions = useMemo(
    () => (members.data ?? [])
      .filter(isActiveProjectAssignmentCandidate)
      .map((member) => ({ id: member.id, label: member.name || member.email })),
    [members.data],
  )
  const formatDateTime = useMemo(() => createDecisionDateTimeFormatter(workspace.locale), [workspace.locale])
  const canMutate = workspace.canMutateTeamConfiguration

  return (
    <WorkspaceRouteContent isLoading={workspace.isLoading} sessionErrors={[members.error, candidates.error]}>
      <div className="grid gap-4 px-[clamp(16px,3vw,34px)] py-5" data-testid="project-records">
        {team && project ? (
          <>
            {members.error ? (
              <div className="flex flex-wrap items-center gap-3" data-testid="project-records-members-error">
                <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.decisionLog.projectMembersError')}</p>
                <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={() => void members.mutate()}>
                  {t('projects.decisionLog.reload')}
                </button>
              </div>
            ) : null}
            <ProjectDecisionCandidatesSection
              accessToken={workspace.accessToken}
              canMutate={canMutate}
              enabled={canRead}
              formatDateTime={formatDateTime}
              project={{ teamId: team.id, id: project.id, name: project.name }}
              t={t}
              onSessionError={(error, requestAccessToken) => {
                if (!isSameAuthSessionToken(getAuthSession()?.accessToken, requestAccessToken)) return
                const action = workspace.resolveSessionErrors([error])
                if (action) workspace.onSessionErrorAction(action)
              }}
            />
            <ProjectDecisionLogSection
              accessToken={workspace.accessToken}
              canMutate={canMutate}
              enabled={canRead}
              locale={workspace.locale}
              memberOptions={memberOptions}
              projectId={project.id}
              t={t}
              teamId={team.id}
            />
            <ProjectRaidLogSection
              accessToken={workspace.accessToken}
              canEdit={false}
              canMutate={canMutate}
              enabled={canRead}
              ownerOptions={memberOptions}
              projectId={project.id}
              t={t}
              teamId={team.id}
              onSessionError={(error, requestAccessToken) => {
                // Only a failure of the current session's token signs out. The callback is the one
                // captured when the request started, so compare with the live session, not this render.
                if (!isSameAuthSessionToken(getAuthSession()?.accessToken, requestAccessToken)) return
                const action = workspace.resolveSessionErrors([error])
                if (action) workspace.onSessionErrorAction(action)
              }}
            />
          </>
        ) : (
          <ProjectTeamChoice
            options={listProjectTeams(workspace.teams, projectId)}
            projectId={projectId}
            t={t}
            tab="records"
          />
        )}
      </div>
    </WorkspaceRouteContent>
  )
}
