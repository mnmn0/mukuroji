import { useMemo } from 'react'
import { createTranslator } from '../../shared/i18n/i18n'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Stands in for a Project tab whose page has not been built yet.
 *
 * @returns A short notice inside the Project tab frame.
 */
export function ProjectTabPlaceholderPage() {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])

  return (
    <p
      className="px-[clamp(16px,3vw,32px)] py-5 text-sm font-semibold text-[var(--workbench-muted)]"
      data-testid="project-tab-placeholder"
      role="status"
    >
      {t('projects.tabs.placeholder')}
    </p>
  )
}
