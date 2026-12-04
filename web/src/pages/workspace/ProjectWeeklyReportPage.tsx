import { useParams, useSearchParams } from 'react-router'
import { ProjectWeeklyReportSection } from '../../features/weekly-report-forms/ui/ProjectWeeklyReportSection'
import { resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the "週報" tab of a Project: the weekly report items asked this week, a change already
 * waiting for next week, the editor a manager decides them in, and the Workspace templates.
 *
 * @returns The tab content, or nothing while the Project is unknown.
 */
export function ProjectWeeklyReportPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  // A link without `teamId` still opens when only one Team lists the Project, as in the layout.
  const target = resolveProjectTabsTarget(workspace.teams, params.projectId ?? '', searchParams.get('teamId') ?? undefined)
  if (!target) return null
  const { team, project } = target
  return (
    <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-weekly-report-tab">
      <ProjectWeeklyReportSection
        key={`${team.id}/${project.id}`}
        accessToken={workspace.accessToken}
        enabled={workspace.canLoadWorkspaceData}
        locale={workspace.locale}
        projectId={project.id}
        teamId={team.id}
      />
    </div>
  )
}
