import { useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { ProjectBudgetReportSection } from '../../features/time-tracking/ui/ProjectBudgetReportSection'
import { createTranslator } from '../../shared/i18n/i18n'
import { resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { ProjectTabTargetMissing } from '../../projects/ui/ProjectTabTargetMissing'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the "予算と経費" tab of a Project: the outlook, budget against actual with earned value,
 * and the Project expenses. Only Project managers may read them, so other viewers see a note.
 *
 * @returns The tab content.
 */
export function ProjectBudgetPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  // A link without `teamId` still opens when only one Team lists the Project, as in the layout.
  const target = resolveProjectTabsTarget(workspace.teams, params.projectId ?? '', searchParams.get('teamId') ?? undefined)
  if (!target) {
    // The Teams are still loading; once they are in, a link naming no single Team gets a way out.
    if (workspace.isLoading) return null
    return (
      <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-budget-tab">
        <ProjectTabTargetMissing t={t} />
      </div>
    )
  }
  const { team, project } = target
  return (
    <div className="grid gap-5 px-[clamp(16px,3vw,32px)] py-5" data-testid="project-budget-tab">
      <ProjectBudgetReportSection
        key={`${team.id}/${project.id}`}
        accessToken={workspace.accessToken}
        enabled={workspace.canLoadWorkspaceData}
        forbiddenFallback={
          <p className="workbench-panel px-5 py-4 text-sm text-[var(--workbench-muted)]" role="status">
            {t('timeTracking.projectBudget.managersOnly')}
          </p>
        }
        locale={workspace.locale}
        projectId={project.id}
        teamId={team.id}
      />
    </div>
  )
}
