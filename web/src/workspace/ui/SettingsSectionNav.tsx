import type { ReactNode } from 'react'
import { Link } from 'react-router'
import type { MessageKey } from '../../shared/i18n/i18n'
import {
  settingsPanelPath,
  settingsSectionAnchorId,
  type SettingsPanelId,
  type SettingsSectionId,
} from '../model/settingsSections'

/** One group of the settings page and the panels it shows. */
export type SettingsGroup = {
  /** Group shown under its heading. */
  section: SettingsSectionId
  /** Panels shown in the group, in page order. */
  panels: readonly SettingsPanelId[]
  /** Whether the member can only read this group's settings. */
  readOnly: boolean
}

/**
 * Inputs for the settings page navigation.
 */
export type SettingsSectionNavProps = {
  /** Groups on the page, in page order. */
  groups: readonly SettingsGroup[]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Heading of each settings group. */
const settingsSectionLabelKeys: Record<SettingsSectionId, MessageKey> = {
  personal: 'workspace.settings.section.personal',
  team: 'workspace.settings.section.team',
  workspace: 'workspace.settings.section.workspace',
}

const settingsPanelLabelKeys: Record<SettingsPanelId, MessageKey> = {
  'profile': 'workspace.settings.panel.profile',
  'display': 'workspace.settings.panel.display',
  'install': 'workspace.settings.panel.install',
  'notifications': 'workspace.settings.panel.notifications',
  'calendar-integration': 'workspace.settings.panel.calendar-integration',
  'account-security': 'workspace.settings.panel.account-security',
  'ai-assistance': 'workspace.settings.panel.ai-assistance',
  'agent-connection': 'workspace.settings.panel.agent-connection',
  'enterprise-security': 'workspace.settings.panel.enterprise-security',
  'members': 'workspace.settings.panel.members',
  'tenant': 'workspace.settings.panel.tenant',
  'directory': 'workspace.settings.panel.directory',
  'time-periods': 'workspace.settings.panel.time-periods',
  'developer-platform': 'workspace.settings.panel.developer-platform',
  'slack-ingest': 'workspace.settings.panel.slack-ingest',
  'automation': 'workspace.settings.panel.automation',
  'audit-log': 'workspace.settings.panel.audit-log',
  'team-profile': 'workspace.settings.panel.team-profile',
  'work-item-configuration': 'workspace.settings.panel.work-item-configuration',
  'work-calendar': 'workspace.settings.panel.work-calendar',
  'work-item-key-prefix': 'workspace.settings.panel.work-item-key-prefix',
  'team-automation': 'workspace.settings.panel.team-automation',
  'agent-settings': 'workspace.settings.panel.agent-settings',
  github: 'workspace.settings.panel.github',
  'github-repositories': 'workspace.settings.panel.github-repositories',
}

/**
 * Renders the in-page navigation of the settings page: each group with links to its panels.
 * On a narrow screen it folds into one horizontally scrolling row of group links.
 *
 * @param props - Groups on the page and message resolver.
 * @returns Navigation to every group and panel on the settings page.
 */
export function SettingsSectionNav({ groups, t }: SettingsSectionNavProps) {
  return (
    <nav
      aria-label={t('workspace.settings.section.aria')}
      className="min-w-0 min-[1280px]:sticky min-[1280px]:top-4 min-[1280px]:max-h-[calc(100vh-2rem)] min-[1280px]:self-start min-[1280px]:overflow-y-auto"
      data-testid="settings-section-nav"
    >
      <ul className="grid gap-4 max-[1279px]:-mx-1 max-[1279px]:flex max-[1279px]:gap-2 max-[1279px]:overflow-x-auto max-[1279px]:px-1 max-[1279px]:pb-1">
        {groups.map((group) => (
          <li className="min-w-0 max-[1279px]:flex-none" key={group.section}>
            <Link
              className="flex min-h-[44px] items-center gap-2 rounded-lg px-3 text-sm font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] focus-visible:outline-2 focus-visible:outline-offset-2 max-[1279px]:border max-[1279px]:border-[var(--workbench-border-strong)] max-[1279px]:bg-surface"
              data-testid={`settings-section-${group.section}`}
              to={`#${settingsSectionAnchorId(group.section)}`}
            >
              {t(settingsSectionLabelKeys[group.section])}
              {group.readOnly ? <SettingsReadOnlyBadge t={t} /> : null}
            </Link>
            {group.panels.length > 0 ? (
              <ul
                aria-label={t(settingsSectionLabelKeys[group.section])}
                className="mt-1 grid gap-0.5 border-l border-[var(--workbench-border)] pl-2 max-[1279px]:hidden"
              >
                {group.panels.map((panel) => (
                  <li key={panel}>
                    <Link
                      className="flex min-h-9 items-center rounded-md px-3 text-sm font-medium text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)] hover:text-[var(--workbench-text)] focus-visible:outline-2 focus-visible:outline-offset-2"
                      data-testid={`settings-panel-link-${panel}`}
                      to={settingsPanelPath(panel)}
                    >
                      {t(settingsPanelLabelKeys[panel])}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** Inputs for the read-only badge. */
type SettingsReadOnlyBadgeProps = {
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Marks settings the member can read but not change.
 *
 * @param props - Message resolver.
 * @returns The "read only" badge.
 */
function SettingsReadOnlyBadge({ t }: SettingsReadOnlyBadgeProps) {
  return (
    <span className="inline-flex items-center rounded-full border border-[var(--workbench-border-strong)] px-2 py-0.5 text-xs font-semibold text-[var(--workbench-muted)]">
      {t('workspace.settings.readOnly')}
    </span>
  )
}

/** Inputs for one group of the settings page. */
export type SettingsGroupSectionProps = {
  /** Group shown. */
  group: SettingsGroup
  /** Panels of the group. */
  children: ReactNode
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders one group of the settings page under its heading, marked when the member can only read it.
 *
 * @param props - Group, its panels, and message resolver.
 * @returns The group section with an ID the navigation links to.
 */
export function SettingsGroupSection({ children, group, t }: SettingsGroupSectionProps) {
  const headingId = `${settingsSectionAnchorId(group.section)}-title`
  return (
    <section
      aria-labelledby={headingId}
      className="grid min-w-0 scroll-mt-4 gap-4"
      data-testid={`settings-group-${group.section}`}
      id={settingsSectionAnchorId(group.section)}
    >
      <h2
        className="flex flex-wrap items-center gap-2 border-b border-[var(--workbench-border)] pb-2 text-lg font-semibold text-[var(--workbench-text)]"
        id={headingId}
      >
        {t(settingsSectionLabelKeys[group.section])}
        {group.readOnly ? <SettingsReadOnlyBadge t={t} /> : null}
      </h2>
      {children}
    </section>
  )
}
