import type { ReactNode } from 'react'
import { Link } from 'react-router'
import type { MessageKey } from '../../shared/i18n/i18n'
import type { ProjectTabSlug } from '../../shared/routing/paths'
import { PROJECT_TABS } from '../model/projectTabs'

/** Props of the Project name and tab bar. */
export type ProjectTabsHeaderProps = {
  /** Team that owns the Project, when known. */
  teamName?: string
  /** Project name, or its ID when the directory does not list it. */
  projectName: string
  /** Tab shown below the header. */
  activeTab: ProjectTabSlug
  /** Builds the link of one tab. */
  createTabHref: (tab: ProjectTabSlug) => string
  /** Actions on the whole Project, shown next to its name. */
  actions?: ReactNode
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
}

/**
 * Shows the Project name and its eight tabs. At phone width the tabs scroll sideways.
 *
 * @param props - Names, active tab, and links.
 * @returns The Project header.
 */
export function ProjectTabsHeader({ actions, activeTab, createTabHref, projectName, t, teamName }: ProjectTabsHeaderProps) {
  return (
    <header className="workbench-header flex-none px-[clamp(16px,3vw,32px)] pt-5 max-[600px]:pt-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          {teamName ? (
            <p className="text-xs font-semibold text-[var(--workbench-muted)]">{teamName}</p>
          ) : null}
          <h1 className="workbench-title mt-1 break-words text-page-title" data-testid="project-tabs-name">
            {projectName}
          </h1>
        </div>
        {actions}
      </div>
      <nav
        aria-label={t('projects.tabs.aria')}
        className="-mx-[clamp(16px,3vw,32px)] mt-3 overflow-x-auto px-[clamp(16px,3vw,32px)]"
      >
        <ul className="flex min-w-max gap-1">
          {PROJECT_TABS.map((tab) => {
            const isActive = tab.slug === activeTab
            return (
              <li key={tab.slug}>
                <Link
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative inline-flex min-h-11 items-center px-3 text-sm font-semibold transition ${
                    isActive
                      ? 'text-[var(--workbench-primary-text)]'
                      : 'text-[var(--workbench-muted)] hover:text-[var(--workbench-text)]'
                  }`}
                  data-testid={`project-tab-${tab.slug}`}
                  to={createTabHref(tab.slug)}
                >
                  {t(tab.labelKey)}
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-3 bottom-0 h-0.5 rounded-t-full bg-[var(--workbench-primary)]"
                    />
                  ) : null}
                </Link>
              </li>
            )
          })}
        </ul>
      </nav>
    </header>
  )
}
