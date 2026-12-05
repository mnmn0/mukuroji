import { useCallback, useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { ProjectMembersSection } from '../../projects/ui/ProjectMembersSection'
import { resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { ProjectTabTargetMissing } from '../../projects/ui/ProjectTabTargetMissing'
import { createTranslator } from '../../shared/i18n/i18n'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the "メンバーと権限" tab of a Project: who is on the Project, their roles, guests and
 * their access end, and a warning when the Project has a single manager.
 *
 * @returns The tab content, nothing while the Teams load, or a notice when the link names no
 *   single Project.
 */
export function ProjectMembersPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const { onSessionErrorAction, resolveSessionErrors } = workspace
  /** Sends the user to sign in again when a member request failed on the Enterprise session. */
  const handleSessionErrors = useCallback((errors: readonly unknown[]) => {
    const action = resolveSessionErrors(errors)
    if (action) onSessionErrorAction(action)
  }, [onSessionErrorAction, resolveSessionErrors])
  // A link without `teamId` still opens when only one Team lists the Project, as in the layout.
  const target = resolveProjectTabsTarget(workspace.teams, params.projectId ?? '', searchParams.get('teamId') ?? undefined)
  if (!target) {
    // The Teams are still loading; once they are in, a link naming no single Team gets a way out.
    if (workspace.isLoading) return null
    return (
      <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-members-tab">
        <ProjectTabTargetMissing t={t} />
      </div>
    )
  }
  const { team, project } = target
  return (
    <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-members-tab">
      <ProjectMembersSection
        key={`${team.id}/${project.id}`}
        accessToken={workspace.accessToken}
        enabled={workspace.canLoadWorkspaceData}
        guardEnterpriseSession={workspace.guardEnterpriseSession}
        locale={workspace.locale}
        onAuthenticatedApiErrors={handleSessionErrors}
        projectId={project.id}
        projectName={project.name}
        teamId={team.id}
      />
    </div>
  )
}
