import { useParams, useSearchParams } from 'react-router'
import { ProjectMembersSection } from '../../projects/ui/ProjectMembersSection'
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
  const teamId = searchParams.get('teamId') ?? undefined
  const team = workspace.teams.find((candidate) => candidate.id === teamId)
  const project = team?.projects.find((candidate) => candidate.id === params.projectId)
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
