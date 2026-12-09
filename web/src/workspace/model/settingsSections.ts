/**
 * Group of panels on the settings page.
 */
export type SettingsSectionId = 'personal' | 'team' | 'workspace'

/**
 * Settings groups in page order: what only affects me, then my Team, then the whole Workspace.
 */
export const settingsSectionIds: readonly SettingsSectionId[] = [
  'personal',
  'team',
  'workspace',
]

/** Path of the one settings page. */
export const SETTINGS_PATH = '/settings'

/**
 * Builds the element ID, and URL fragment without `#`, of a settings group heading.
 *
 * @param section - Settings group.
 * @returns The ID, prefixed so it does not collide with panel IDs.
 */
export function settingsSectionAnchorId(section: SettingsSectionId): string {
  return `settings-group-${section}`
}

/**
 * Settings panel that can be opened directly with a URL fragment, such as
 * `/settings#settings-members`.
 */
export type SettingsPanelId =
  | 'profile'
  | 'display'
  | 'install'
  | 'notifications'
  | 'calendar-integration'
  | 'account-security'
  | 'ai-assistance'
  | 'agent-connection'
  | 'enterprise-security'
  | 'members'
  | 'tenant'
  | 'directory'
  | 'time-periods'
  | 'developer-platform'
  | 'slack-ingest'
  | 'automation'
  | 'audit-log'
  | 'team-profile'
  | 'work-item-configuration'
  | 'work-calendar'
  | 'work-item-key-prefix'
  | 'team-automation'
  | 'agent-settings'
  | 'github'
  | 'github-repositories'

/**
 * Builds the element ID, and URL fragment without `#`, of a settings panel.
 *
 * @param panel - Settings panel.
 * @returns The ID, prefixed so it does not collide with other IDs on the page.
 */
export function settingsPanelAnchorId(panel: SettingsPanelId): string {
  return `settings-${panel}`
}

/**
 * Builds the URL that opens a settings panel on the settings page.
 *
 * @param panel - Settings panel.
 * @returns Path with the panel's fragment.
 */
export function settingsPanelPath(panel: SettingsPanelId): string {
  return `${SETTINGS_PATH}#${settingsPanelAnchorId(panel)}`
}
