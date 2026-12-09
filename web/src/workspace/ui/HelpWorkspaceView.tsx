import { Link } from 'react-router'
import { readWebBuildInfo, type WebBuildInfo } from '../../shared/release/webBuild'
import type { MessageKey } from '../../shared/i18n/i18n'
import {
  HELP_GUIDE_BASE_URL,
  helpTroubleshootingTopics,
  listHelpRoles,
  type HelpRole,
} from '../model/helpTopics'
import { CodingAgentGuide } from './CodingAgentGuide'

/**
 * Props for the Workspace help view.
 */
export type HelpWorkspaceViewProps = {
  /** Translator used for help labels. */
  t: (key: MessageKey) => string
  /** Identity of the running Web build. Defaults to the values embedded at build time. */
  webBuild?: WebBuildInfo
  /**
   * Whether the Software factory is enabled, which adds the coding agent role and its setup
   * guide.
   */
  showCodingAgentGuide?: boolean
  /** Team whose screens the Team links open; Team screens are left out without one. */
  teamId?: string
}

/**
 * Renders the Help page by role: each role lists the screens it uses with a one-line summary
 * and a link, and links its user guide. Beside it are the troubleshooting topics from the user
 * guide and the running build number for problem reports.
 *
 * @param props - Translator, running build identity, Software factory switch, and Team.
 * @returns The Workspace help view.
 */
export function HelpWorkspaceView({
  t,
  webBuild = readWebBuildInfo(),
  showCodingAgentGuide = true,
  teamId,
}: HelpWorkspaceViewProps) {
  const roles = listHelpRoles({ teamId, softwareFactory: showCodingAgentGuide })
  return (
    <div className="grid min-w-0 gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="grid min-w-0 content-start gap-6">
        <nav aria-label={t('workspace.help.rolesAria')} className="min-w-0">
          <ul className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
            {roles.map((role) => (
              <li className="flex-none" key={role.id}>
                <a
                  className="flex min-h-[44px] items-center rounded-lg border border-[var(--workbench-border-strong)] bg-surface px-4 text-sm font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] focus-visible:outline-2 focus-visible:outline-offset-2"
                  data-testid={`help-role-link-${role.id}`}
                  href={`#help-role-${role.id}`}
                >
                  {t(role.titleKey)}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="grid min-w-0 gap-6" id="role-guides">
          {roles.map((role) => <HelpRoleSection key={role.id} role={role} t={t} />)}
        </div>
        {showCodingAgentGuide ? <CodingAgentGuide t={t} /> : null}
      </div>
      <aside className="grid min-w-0 content-start gap-4 min-[981px]:sticky min-[981px]:top-4 min-[981px]:self-start">
        <section aria-labelledby="help-trouble-title" className="workbench-panel grid gap-3 p-5" id="help-troubleshooting">
          <h2 className="text-base font-semibold text-[var(--workbench-text)]" id="help-trouble-title">
            {t('workspace.help.troubleTitle')}
          </h2>
          <ul className="grid gap-1">
            {helpTroubleshootingTopics.map((topic) => (
              <li key={topic.id}>
                <a
                  className="flex min-h-[44px] items-center justify-between gap-3 rounded-md px-2 text-sm font-medium text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] focus-visible:outline-2 focus-visible:outline-offset-2"
                  data-testid={`help-trouble-${topic.id}`}
                  href={`${HELP_GUIDE_BASE_URL}${topic.guidePath}`}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {t(topic.titleKey)}
                  <span aria-hidden="true" className="text-[var(--workbench-muted)]">↗</span>
                </a>
              </li>
            ))}
          </ul>
          <Link
            className="text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
            to="/support"
          >
            {t('workspace.help.supportLink')}
          </Link>
        </section>
        <section
          aria-labelledby="web-build-title"
          className="workbench-panel grid gap-2 p-5"
          data-testid="web-build"
          id="web-build"
        >
          <h2 className="text-base font-semibold text-[var(--workbench-text)]" id="web-build-title">
            {t('workspace.help.buildTitle')}
          </h2>
          <p className="text-sm leading-6 text-[var(--workbench-muted)]">
            {t('workspace.help.buildDescription')}
          </p>
          {webBuild.commitSha === undefined ? (
            <p className="text-sm font-medium text-[var(--workbench-text)]">
              {t('workspace.help.buildUnknown')}
            </p>
          ) : (
            <code
              className="w-fit max-w-full select-all break-all rounded border border-[var(--workbench-border-strong)] px-2 py-1 font-mono text-sm text-[var(--workbench-text)]"
            >
              {webBuild.commitSha}
            </code>
          )}
        </section>
      </aside>
    </div>
  )
}

/** Props for one role on the Help page. */
type HelpRoleSectionProps = {
  /** Role and its screens. */
  role: HelpRole
  /** Translator used for help labels. */
  t: (key: MessageKey) => string
}

/**
 * Renders one role: its name, a link to its user guide, and its screens as one-line rows.
 *
 * @param props - Role and translator.
 * @returns The role section, addressable by `#help-role-<id>`.
 */
function HelpRoleSection({ role, t }: HelpRoleSectionProps) {
  const headingId = `help-role-${role.id}-title`
  return (
    <section
      aria-labelledby={headingId}
      className="workbench-panel grid min-w-0 scroll-mt-4"
      data-testid={`help-role-${role.id}`}
      id={`help-role-${role.id}`}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--workbench-border)] px-5 py-3">
        <h2 className="text-base font-semibold text-[var(--workbench-text)]" id={headingId}>
          {t(role.titleKey)}
        </h2>
        <a
          className="inline-flex min-h-[44px] items-center text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
          href={`${HELP_GUIDE_BASE_URL}${role.guideFile}`}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t('workspace.help.roleGuide')}
          <span aria-hidden="true"> ↗</span>
        </a>
      </header>
      <ul className="divide-y divide-[var(--workbench-border)]">
        {role.screens.map((screen) => (
          <li key={screen.id}>
            <Link
              className="grid min-h-[44px] gap-0.5 px-5 py-3 no-underline hover:bg-[var(--workbench-surface-muted)] focus-visible:outline-2 focus-visible:-outline-offset-2 min-[641px]:grid-cols-[180px_minmax(0,1fr)] min-[641px]:items-baseline min-[641px]:gap-4"
              data-testid={`help-screen-${role.id}-${screen.id}`}
              to={screen.to}
            >
              <span className="text-sm font-semibold text-[var(--workbench-text)]">{t(screen.titleKey)}</span>
              <span className="text-sm text-[var(--workbench-muted)]">{t(screen.descriptionKey)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}
