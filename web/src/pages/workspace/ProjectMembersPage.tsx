import { useParams, useSearchParams } from 'react-router'
import { ProjectMembersSection } from '../../projects/ui/ProjectMembersSection'
import { resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the "メンバーと権限" tab of a Project: who is on the Project, their roles, guests and
 * their access end, and a warning when the Project has a single manager.
 *
 * @returns The tab content, or nothing while the Project is unknown.
 */
export function ProjectMembersPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  // A link without `teamId` still opens when only one Team lists the Project, as in the layout.
  const target = resolveProjectTabsTarget(workspace.teams, params.projectId ?? '', searchParams.get('teamId') ?? undefined)
  const team = target?.team
  const project = target?.project
  if (!team || !project) return null
  return (
    <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-members-tab">
      <ProjectMembersSection
        key={`${team.id}/${project.id}`}
        accessToken={workspace.accessToken}
        enabled={workspace.canLoadWorkspaceData}
        guardEnterpriseSession={workspace.guardEnterpriseSession}
        locale={workspace.locale}
        projectId={project.id}
        projectName={project.name}
        teamId={team.id}
      />
    </div>
  )
}
