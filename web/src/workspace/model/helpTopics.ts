import type { MessageKey } from '../../shared/i18n/i18n'
import { createTeamRunHistoryPath, createTeamTimeTrackingPath, createTeamViewPath } from '../../shared/routing/paths'
import { settingsPanelPath } from './settingsSections'

/** Base URL of the user guides on the repository's default branch. */
export const HELP_GUIDE_BASE_URL = 'https://github.com/mnmn0/mukuroji/blob/main/docs/guide/'

/** Role the Help page groups its screens by. */
export type HelpRoleId = 'member' | 'pm' | 'admin' | 'agent'

/** A screen the Help page links to, with a one-line summary of what it is for. */
export type HelpScreen = {
  /** Stable ID, unique inside its role. */
  id: string
  /** Translation key of the screen name. */
  titleKey: MessageKey
  /** Translation key of the one-line summary. */
  descriptionKey: MessageKey
  /** Application path that opens the screen. */
  to: string
}

/** One role on the Help page and the screens it uses most. */
export type HelpRole = {
  /** Role ID, also used in the section's element ID. */
  id: HelpRoleId
  /** Translation key of the role name. */
  titleKey: MessageKey
  /** File name of the role's guide inside `docs/guide/`. */
  guideFile: string
  /** Screens the role uses, in the order the role meets them. */
  screens: HelpScreen[]
}

/** One problem from the user guide that the Help page links to. */
export type HelpTroubleshootingTopic = {
  /** Stable ID. */
  id: string
  /** Translation key of the problem, written as the member would say it. */
  titleKey: MessageKey
  /** Guide file and heading anchor inside `docs/guide/`, such as `member.md#通知`. */
  guidePath: string
}

/** What decides which roles and screens the Help page lists. */
export type HelpRoleOptions = {
  /** Team whose screens Team links open; Team screens are left out without one. */
  teamId?: string
  /** Whether the Software factory is enabled, which adds the coding agent role. */
  softwareFactory: boolean
}

/**
 * Lists the roles on the Help page with the screens each one uses.
 *
 * @param options - Team for Team links and whether the Software factory is enabled.
 * @returns Roles in page order, each with at least one screen.
 */
export function listHelpRoles({ teamId, softwareFactory }: HelpRoleOptions): HelpRole[] {
  /**
   * Builds a Team screen path for the chosen Team.
   *
   * @param build - Builds the path from a Team ID.
   * @returns The path, or undefined without a Team.
   */
  const team = (build: (id: string) => string) => (teamId === undefined ? undefined : build(teamId))
  /**
   * Describes one linked screen.
   *
   * @param id - Stable screen ID inside the role.
   * @param to - Application path, or undefined to leave the screen out.
   * @param key - Screen whose messages name and summarize it.
   * @returns The screen, or undefined when it has no path.
   */
  const screen = (id: string, to: string | undefined, key: HelpScreenKey): HelpScreen | undefined => {
    if (to === undefined) return undefined
    return { id, to, titleKey: helpScreenTitleKey(key), descriptionKey: helpScreenDescriptionKey(key) }
  }
  const roles: Array<{ id: HelpRoleId, guideFile: string, screens: Array<HelpScreen | undefined> }> = [
    {
      id: 'member',
      guideFile: 'member.md',
      screens: [
        screen('home', '/home', 'home'),
        screen('tasks', team((id) => createTeamViewPath(id, 'tasks')), 'tasks'),
        screen('time', team((id) => createTeamTimeTrackingPath(id)), 'time'),
        screen('ask', '/ask', 'ask'),
        screen('notifications', settingsPanelPath('notifications'), 'notifications'),
      ],
    },
    {
      id: 'pm',
      guideFile: 'pm.md',
      screens: [
        screen('projects', '/projects', 'projects'),
        screen('plan', team((id) => createTeamViewPath(id, 'tasks')), 'plan'),
        screen('triage', team((id) => createTeamViewPath(id, 'triage')), 'triage'),
        screen('weekly-reports', team((id) => createTeamTimeTrackingPath(id, 'team-weekly-reports')), 'weeklyReports'),
        screen('analytics', team((id) => createTeamViewPath(id, 'analytics')), 'analytics'),
      ],
    },
    {
      id: 'admin',
      guideFile: 'admin.md',
      screens: [
        screen('members', settingsPanelPath('members'), 'members'),
        screen('workflow', settingsPanelPath('work-item-configuration'), 'workflow'),
        screen('tenant', settingsPanelPath('tenant'), 'tenant'),
        screen('security', '/settings/security', 'security'),
        screen('audit-log', settingsPanelPath('audit-log'), 'auditLog'),
      ],
    },
  ]
  if (softwareFactory) {
    roles.push({
      id: 'agent',
      guideFile: 'coding-agent.md',
      screens: [
        screen('connect', '/settings/agent-connection', 'agentConnection'),
        screen('agents', team((id) => createTeamViewPath(id, 'factory')), 'agents'),
        screen('runs', team((id) => createTeamRunHistoryPath(id)), 'runs'),
        screen('agent-settings', settingsPanelPath('agent-settings'), 'agentSettings'),
      ],
    })
  }
  return roles.map((role) => ({
    id: role.id,
    guideFile: role.guideFile,
    titleKey: helpRoleTitleKey(role.id),
    screens: role.screens.filter((item) => item !== undefined),
  }))
}

/** The six problems from the user guide that the Help page answers first. */
export const helpTroubleshootingTopics: readonly HelpTroubleshootingTopic[] = [
  { id: 'signed-out', titleKey: 'workspace.help.trouble.signedOut', guidePath: 'member.md#ログインが切れたとき' },
  { id: 'maintenance', titleKey: 'workspace.help.trouble.maintenance', guidePath: 'member.md#メンテナンス中の表示' },
  { id: 'version', titleKey: 'workspace.help.trouble.version', guidePath: 'member.md#画面とサーバーのバージョンが違うとき' },
  { id: 'notifications', titleKey: 'workspace.help.trouble.notifications', guidePath: 'member.md#通知' },
  { id: 'permission', titleKey: 'workspace.help.trouble.permission', guidePath: 'admin.md#権限のしくみ' },
  { id: 'agent', titleKey: 'workspace.help.trouble.agent', guidePath: 'coding-agent.md#困ったとき' },
]

/** Screen whose name and summary have Help messages. */
type HelpScreenKey =
  | 'home' | 'tasks' | 'time' | 'ask' | 'notifications'
  | 'projects' | 'plan' | 'triage' | 'weeklyReports' | 'analytics'
  | 'members' | 'workflow' | 'tenant' | 'security' | 'auditLog'
  | 'agentConnection' | 'agents' | 'runs' | 'agentSettings'

/**
 * Builds the message key of a screen name on the Help page.
 *
 * @param key - Screen.
 * @returns Message key; the return type makes a missing message a type error.
 */
function helpScreenTitleKey(key: HelpScreenKey): `workspace.help.screen.${HelpScreenKey}.title` & MessageKey {
  return `workspace.help.screen.${key}.title`
}

/**
 * Builds the message key of a screen summary on the Help page.
 *
 * @param key - Screen.
 * @returns Message key; the return type makes a missing message a type error.
 */
function helpScreenDescriptionKey(
  key: HelpScreenKey,
): `workspace.help.screen.${HelpScreenKey}.description` & MessageKey {
  return `workspace.help.screen.${key}.description`
}

/**
 * Builds the message key of a role name on the Help page.
 *
 * @param role - Role.
 * @returns Message key; the return type makes a missing message a type error.
 */
function helpRoleTitleKey(role: HelpRoleId): `workspace.help.role.${HelpRoleId}` & MessageKey {
  return `workspace.help.role.${role}`
}
