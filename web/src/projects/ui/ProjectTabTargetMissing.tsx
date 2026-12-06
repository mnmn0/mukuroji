import { Link } from 'react-router'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createProjectsPath } from '../../shared/routing/paths'

/** Props of {@link ProjectTabTargetMissing}. */
export type ProjectTabTargetMissingProps = {
  /** Translator. */
  t: (key: MessageKey) => string
}

/**
 * Tells that a Project tab cannot tell which Project to show, such as when several Teams use the
 * Project ID and the link names none of them, and links to the Project list to pick it there.
 *
 * @param props - Translator.
 * @returns The notice.
 */
export function ProjectTabTargetMissing({ t }: ProjectTabTargetMissingProps) {
  return (
    <div className="workbench-panel grid justify-items-start gap-3 px-5 py-4" data-testid="project-tab-target-missing" role="status">
      <p className="text-sm text-[var(--workbench-muted)]">{t('projects.tabs.targetMissing')}</p>
      <Link className="workbench-button" to={createProjectsPath()}>
        {t('projects.tabs.openProjects')}
      </Link>
    </div>
  )
}
