import { useMemo, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { aiAssistanceUiEnabled } from '../../features/ai-assistance/model/aiAssistanceRollout'
import { AutomationManagementPanelContainer } from '../../automation/ui/AutomationManagementPanelContainer'
import { TeamAutomationPanelContainer } from '../../automation/ui/TeamAutomationPanelContainer'
import { DeveloperPlatformSettingsPanelContainer } from '../../developer-platform/ui/DeveloperPlatformSettingsPanelContainer'
import { AccountSecurityPanelContainer } from '../../features/account-security/ui/AccountSecurityPanel'
import { AuditLogPanelContainer } from '../../features/audit-log/ui/AuditLogPanelContainer'
import { CalendarFeedsPanelContainer } from '../../features/calendar-feeds/ui/CalendarFeedsPanelContainer'
import { CalendarTimeOffPanelContainer } from '../../features/calendar-time-off/ui/CalendarTimeOffPanelContainer'
import {
  GitHubLoginPanelContainer,
  GitHubRepositoryLinksPanelContainer,
} from '../../features/github-reviews/ui/GitHubSettingsContainers'
import { resolveBrowserTimeZone } from '../../features/time-tracking/model/timePeriod'
import { WorkspaceTimePeriodContainer } from '../../features/time-tracking/ui/WorkspaceTimePeriodContainer'
import { AgentSettingsPanelContainer } from '../../features/agent-settings/ui/AgentSettingsPanelContainer'
import { AiAssistanceSettingsPanelContainer } from '../../features/ai-assistance/ui'
import { NotificationSettingsPanelContainer } from '../../notifications/ui/NotificationSettingsPanelContainer'
import { DirectoryAdministrationPanelContainer } from '../../projects/ui/DirectoryAdministrationPanel'
import { OrgStructurePanelContainer } from '../../projects/ui/OrgStructurePanel'
import { TeamProfilePanelContainer } from '../../projects/ui/TeamProfilePanel'
import { createTranslator } from '../../shared/i18n/i18n'
import { useAppBadgePermission } from '../../shared/lib/pwa/badgePermission'
import { useAppInstallPrompt } from '../../shared/lib/pwa/installPrompt'
import { AppInstallCard } from '../../shared/ui/AppInstallCard'
import { WorkItemConfigurationPanelContainer } from '../../work-items/ui/WorkItemConfigurationPanelContainer'
import { WorkItemKeyPrefixPanelContainer } from '../../work-items/ui/WorkItemKeyPrefixPanelContainer'
import { WorkspaceAccessPanelContainer } from '../../workspace/ui/WorkspaceAccessPanel'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { settingsPanelAnchorId, type SettingsPanelId, type SettingsSectionId } from '../../workspace/model/settingsSections'
import { EnterpriseSecuritySettingsLink } from '../../workspace/ui/EnterpriseSecuritySettingsLink'
import { SettingsGroupSection, SettingsSectionNav, type SettingsGroup } from '../../workspace/ui/SettingsSectionNav'
import { MemberProfileSectionContainer } from '../../workspace/ui/MemberProfileSection'
import { SlackIngestPanelContainer } from '../../features/slack-ingest/ui/SlackIngestPanelContainer'
import { SettingsPanelAnchor } from '../../workspace/ui/SettingsPanelAnchor'
import { useRevalidateAutomationManagement } from '../../automation/mutations/useRevalidateAutomationManagement'
import { useAutomationManagementScopes } from '../../automation/queries/useAutomationManagementScopes'
import { useSettingsPanelScroll } from '../../workspace/ui/useSettingsPanelScroll'
import { WorkspaceSettingsView } from '../../workspace/ui/WorkspaceSettingsView'
import { TenantAdministrationPanelContainer } from '../../workspace/ui/TenantAdministrationPanel'
import { WorkCalendarPanelContainer } from '../../workspace/ui/WorkCalendarPanelContainer'
import { WorkspaceWorkCalendarAdjustment } from '../../workspace/ui/WorkspaceWorkCalendarAdjustment'

/**
 * Renders the one settings page (`/settings`): personal, Team, and Workspace administration
 * settings in that order, with in-page links to every panel. Groups the member can only read are
 * marked as read only.
 *
 * @returns Every settings group, inside the shared Workspace shell.
 */
export function SettingsPage() {
  const workspace = useWorkspaceRouteContext()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  // Automation snapshots statuses, fields and configuration revisions, and both stay on this page.
  const revalidateAutomationManagement = useRevalidateAutomationManagement()
  const appInstall = useAppInstallPrompt()
  const badgePermission = useAppBadgePermission()
  const [installOutcome, setInstallOutcome] = useState<'accepted' | 'dismissed' | 'failed'>()
  const developerPlatformInitialSection =
    searchParams.get('developerSection') === 'connectors'
      ? 'connectors'
      : undefined
  // The Developer Platform deep link (returned by the server after connector OAuth) has no
  // fragment, so it scrolls to its panel on the long page.
  useSettingsPanelScroll(
    location.hash || (searchParams.has('developerSection') ? `#${settingsPanelAnchorId('developer-platform')}` : ''),
    location.key,
  )
  // Team Automation can be delegated per Team, so a delegated manager can change part of the Team group.
  const automationScopes = useAutomationManagementScopes(workspace.accessToken)
  const groups = listSettingsGroups({
    accessToken: Boolean(workspace.accessToken),
    aiAssistance: aiAssistanceUiEnabled,
    auditLog: workspace.canReadAuditLog || workspace.canExportAuditLog,
    workspaceConfiguration: workspace.canManageWorkspaceConfiguration,
    softwareFactory: workspace.softwareFactoryEnabled,
    teamConfiguration: workspace.canMutateTeamConfiguration,
    teamManagement: workspace.canManageTeams,
    // Unknown until the scopes are read; a failed read is not taken as having none.
    teamAutomationManagement: automationScopes.data
      ? automationScopes.data.workspace || automationScopes.data.teamIds.length > 0
      : undefined,
    workspaceTimePeriods: workspace.canManageWorkspaceTimePeriods,
  })
  const personalGroup = findSettingsGroup(groups, 'personal')
  const teamGroup = groups.find((group) => group.section === 'team')
  const workspaceGroup = findSettingsGroup(groups, 'workspace')

  return (
    <WorkspaceRouteContent>
      <div className="grid gap-6 px-[clamp(20px,3vw,34px)] py-5 min-[1280px]:grid-cols-[220px_minmax(0,1fr)]">
        <SettingsSectionNav groups={groups} t={t} />
        <div className="grid min-w-0 gap-10">
        <SettingsGroupSection group={personalGroup} t={t}>
          <WorkspaceSettingsView
            accountSections={workspace.accessToken ? (
              <>
                <SettingsPanelAnchor panel="account-security">
                  <AccountSecurityPanelContainer
                    accessToken={workspace.accessToken}
                    locale={workspace.locale}
                  />
                </SettingsPanelAnchor>
                <SettingsPanelAnchor panel="github">
                  <GitHubLoginPanelContainer accessToken={workspace.accessToken} locale={workspace.locale} />
                </SettingsPanelAnchor>
                {aiAssistanceUiEnabled ? (
                  <SettingsPanelAnchor panel="ai-assistance">
                  <AiAssistanceSettingsPanelContainer
                    accessToken={workspace.accessToken}
                    canManagePolicy={workspace.canManageAiAssistance}
                    cacheScope={workspace.userKey ?? workspace.userIdentityAliases.at(-1)}
                    guardRequest={workspace.guardEnterpriseSession}
                    locale={workspace.locale}
                    workspaceId={workspace.workspaceId}
                  />
                  </SettingsPanelAnchor>
                ) : null}
              </>
            ) : undefined}
            appInstallSection={(
              <AppInstallCard
                badgePermission={{
                  offered: badgePermission.offered,
                  pending: badgePermission.pending,
                  blocked: badgePermission.blocked,
                  ...(badgePermission.result ? { result: badgePermission.result } : {}),
                  description: t('workspace.settings.install.badge.description'),
                  actionLabel: t('workspace.settings.install.badge.action'),
                  pendingLabel: t('workspace.settings.install.badge.pending'),
                  grantedMessage: t('workspace.settings.install.badge.granted'),
                  deniedMessage: t('workspace.settings.install.badge.denied'),
                  dismissedMessage: t('workspace.settings.install.badge.dismissed'),
                  unsupportedMessage: t('workspace.settings.install.badge.unsupported'),
                  onRequest: badgePermission.request,
                }}
                acceptedMessage={t('workspace.settings.install.accepted')}
                description={t('workspace.settings.install.description')}
                dismissedMessage={t('workspace.settings.install.dismissed')}
                failedMessage={t('workspace.settings.install.failed')}
                installedMessage={t('workspace.settings.install.installed')}
                installLabel={t('workspace.settings.install.action')}
                outcome={installOutcome}
                pendingLabel={t('workspace.settings.install.pending')}
                status={appInstall.status}
                title={t('workspace.settings.install.title')}
                onInstall={() => {
                  // The previous result stays announced, even after a new install offer, until the next attempt.
                  setInstallOutcome(undefined)
                  void appInstall.install().then((outcome) => {
                    if (outcome !== 'unavailable') setInstallOutcome(outcome)
                  })
                }}
              />
            )}
            calendarFeedsSection={workspace.accessToken ? (
              <>
                <SettingsPanelAnchor panel="calendar-integration">
                  <CalendarTimeOffPanelContainer
                    accessToken={workspace.accessToken}
                    locale={workspace.locale}
                    {...(workspace.timeZone ? { timeZone: workspace.timeZone } : {})}
                  />
                </SettingsPanelAnchor>
                <CalendarFeedsPanelContainer
                  accessToken={workspace.accessToken}
                  locale={workspace.locale}
                  teams={workspace.teams}
                />
              </>
            ) : undefined}
            fontSizePreference={workspace.fontSizePreference}
            themePreference={workspace.themePreference}
            timeZone={workspace.timeZone}
            locale={workspace.locale}
            notificationSettingsSection={workspace.accessToken ? (
              <NotificationSettingsPanelContainer
                accessToken={workspace.accessToken}
                locale={workspace.locale}
                guardRequest={workspace.guardEnterpriseSession}
                memberTimeZone={workspace.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
                muteTargets={workspace.teams}
                onSessionError={workspace.reportNotificationPreferencesError}
              />
            ) : undefined}
            onFontSizePreferenceChange={workspace.onFontSizePreferenceChange}
            onThemePreferenceChange={workspace.onThemePreferenceChange}
            onLocaleChange={workspace.onLocaleChange}
            onTimeZoneChange={workspace.onTimeZoneChange}
            profileSection={workspace.accessToken ? (
              <MemberProfileSectionContainer
                accessToken={workspace.accessToken}
                t={t}
                userLabel={workspace.userLabel}
              />
            ) : undefined}
            isPreferencesSaveFailed={workspace.isMemberPreferencesSaveFailed}
            onRetryPreferencesSave={workspace.onRetryMemberPreferencesSave}
            t={t}
            userLabel={workspace.userLabel}
          />
        </SettingsGroupSection>
        {teamGroup && workspace.accessToken ? (
          <SettingsGroupSection group={teamGroup} t={t}>
            {workspace.canManageTeams ? (
              <SettingsPanelAnchor panel="team-profile">
                <TeamProfilePanelContainer accessToken={workspace.accessToken} locale={workspace.locale} />
              </SettingsPanelAnchor>
            ) : null}
            <SettingsPanelAnchor panel="work-item-configuration">
              <WorkItemConfigurationPanelContainer
                accessToken={workspace.accessToken}
                canManageWorkspaceConfiguration={
                  workspace.canManageWorkspaceConfiguration
                }
                canMutateTeamConfiguration={workspace.canMutateTeamConfiguration}
                locale={workspace.locale}
                onSaved={() => { void revalidateAutomationManagement() }}
                teams={workspace.teams}
              />
            </SettingsPanelAnchor>
            <SettingsPanelAnchor panel="work-calendar">
              <WorkCalendarPanelContainer
                accessToken={workspace.accessToken}
                locale={workspace.locale}
                teams={workspace.teams}
              />
            </SettingsPanelAnchor>
            <SettingsPanelAnchor panel="work-item-key-prefix">
              <WorkItemKeyPrefixPanelContainer
                accessToken={workspace.accessToken}
                locale={workspace.locale}
                teams={workspace.teams}
              />
            </SettingsPanelAnchor>
            <SettingsPanelAnchor panel="team-automation">
              <TeamAutomationPanelContainer
                accessToken={workspace.accessToken}
                locale={workspace.locale}
                teams={workspace.teams}
              />
            </SettingsPanelAnchor>
            {workspace.softwareFactoryEnabled ? (
              <SettingsPanelAnchor panel="agent-settings">
                <AgentSettingsPanelContainer
                  accessToken={workspace.accessToken}
                  canManageWorkspaceConfiguration={workspace.canManageWorkspaceConfiguration}
                  canMutateTeamConfiguration={workspace.canMutateTeamConfiguration}
                  locale={workspace.locale}
                  teams={workspace.teams}
                />
              </SettingsPanelAnchor>
            ) : null}
          </SettingsGroupSection>
        ) : null}
        <SettingsGroupSection group={workspaceGroup} t={t}>
            <SettingsPanelAnchor panel="enterprise-security">
              <EnterpriseSecuritySettingsLink t={t} />
            </SettingsPanelAnchor>
            {workspace.accessToken ? (
              <>
                <SettingsPanelAnchor panel="members">
                  <WorkspaceAccessPanelContainer
                    accessToken={workspace.accessToken}
                    locale={workspace.locale}
                    workspaceId={workspace.workspaceId}
                  />
                </SettingsPanelAnchor>
                {workspace.canManageWorkspaceConfiguration ? (
                  <SettingsPanelAnchor panel="tenant">
                    <TenantAdministrationPanelContainer
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                    />
                    <WorkspaceWorkCalendarAdjustment
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                    />
                  </SettingsPanelAnchor>
                ) : null}
                {workspace.canManageWorkspaceConfiguration ? (
                  <SettingsPanelAnchor panel="directory">
                    <DirectoryAdministrationPanelContainer
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                    />
                    <OrgStructurePanelContainer
                      accessToken={workspace.accessToken}
                      guardRequest={workspace.guardEnterpriseSession}
                      locale={workspace.locale}
                      teams={workspace.teams}
                    />
                  </SettingsPanelAnchor>
                ) : null}
                {workspace.canManageWorkspaceTimePeriods ? (
                  <SettingsPanelAnchor panel="time-periods">
                    <WorkspaceTimePeriodContainer
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                      timeZone={workspace.timeZone ?? resolveBrowserTimeZone()}
                    />
                  </SettingsPanelAnchor>
                ) : null}
                <SettingsPanelAnchor panel="developer-platform">
                  <DeveloperPlatformSettingsPanelContainer
                    accessToken={workspace.accessToken}
                    initialSection={developerPlatformInitialSection}
                    locale={workspace.locale}
                    teams={workspace.teams}
                  />
                </SettingsPanelAnchor>
                {workspace.canManageWorkspaceConfiguration ? (
                  <SettingsPanelAnchor panel="slack-ingest">
                    <SlackIngestPanelContainer
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                      teams={workspace.teams}
                    />
                  </SettingsPanelAnchor>
                ) : null}
                {workspace.canManageWorkspaceConfiguration ? (
                  <SettingsPanelAnchor panel="github-repositories">
                    <GitHubRepositoryLinksPanelContainer
                      accessToken={workspace.accessToken}
                      locale={workspace.locale}
                      teams={workspace.teams}
                    />
                  </SettingsPanelAnchor>
                ) : null}
                <SettingsPanelAnchor panel="automation">
                  <AutomationManagementPanelContainer
                    accessToken={workspace.accessToken}
                    canManage={workspace.canManageWorkspaceConfiguration}
                    locale={workspace.locale}
                    teams={[...workspace.teams]}
                  />
                </SettingsPanelAnchor>
                {workspace.canReadAuditLog || workspace.canExportAuditLog ? (
                  <SettingsPanelAnchor panel="audit-log">
                    <AuditLogPanelContainer
                      accessToken={workspace.accessToken}
                      canExport={workspace.canExportAuditLog}
                      canSearch={workspace.canReadAuditLog}
                      guardRequest={workspace.guardEnterpriseSession}
                      locale={workspace.locale}
                      timeZone={workspace.timeZone}
                    />
                  </SettingsPanelAnchor>
                ) : null}
              </>
            ) : null}
        </SettingsGroupSection>
        </div>
      </div>
    </WorkspaceRouteContent>
  )
}

/** Which conditionally shown settings panels are on the page. */
type SettingsPanelAvailability = {
  /** Whether the member is signed in, which every API-backed panel needs. */
  accessToken: boolean
  /** Whether the AI assistance panel is rolled out. */
  aiAssistance: boolean
  /** Whether the member can search or export the audit log. */
  auditLog: boolean
  /** Whether the member manages the Workspace configuration. */
  workspaceConfiguration: boolean
  /** Whether the Software factory is enabled. */
  softwareFactory: boolean
  /** Whether the member changes Team Work Item and Agent settings, which any non-guest member can. */
  teamConfiguration: boolean
  /** Whether the member manages Teams, which shows the Team profile panel and makes the Team group editable. */
  teamManagement: boolean
  /**
   * Whether the member changes Automation for at least one Team, which also makes the Team group
   * editable; undefined while that is not known, when the group is not marked read only.
   */
  teamAutomationManagement: boolean | undefined
  /** Whether the member closes months for every Team. */
  workspaceTimePeriods: boolean
}

/**
 * Lists the groups of the settings page with the panels each shows, in page order.
 *
 * The Team group needs a signed-in member and is left out otherwise. A group is read only when
 * the member can change none of its settings.
 *
 * @param available - Which conditional panels are shown and what the member can change.
 * @returns The groups on the page.
 */
function listSettingsGroups(available: SettingsPanelAvailability): SettingsGroup[] {
  const signedIn = available.accessToken
  /**
   * Drops the panels that are not available.
   *
   * @param panels - Panels, with `false` for those left out.
   * @returns The available panels in order.
   */
  const keep = (panels: Array<SettingsPanelId | false>) => panels.filter((panel) => panel !== false)
  const groups: SettingsGroup[] = [{
    section: 'personal',
    readOnly: false,
    panels: keep([
      'profile',
      'display',
      // The install card hides itself where the browser cannot install the app, so it is not linked.
      signedIn && 'notifications',
      signedIn && 'calendar-integration',
      signedIn && 'account-security',
      signedIn && 'github',
      signedIn && available.aiAssistance && 'ai-assistance',
      'agent-connection',
    ]),
  }]
  if (signedIn) {
    groups.push({
      section: 'team',
      // Members who write Work Items change Team Work Item and Agent settings; Team managers and
      // delegated Team Automation managers change the rest.
      readOnly: !available.teamConfiguration && !available.teamManagement &&
        available.teamAutomationManagement === false,
      panels: keep([
        available.teamManagement && 'team-profile',
        'work-item-configuration',
        'work-calendar',
        'work-item-key-prefix',
        'team-automation',
        available.softwareFactory && 'agent-settings',
      ]),
    })
  }
  groups.push({
    section: 'workspace',
    // Month-end close can be granted on its own, so it alone makes the group editable.
    readOnly: !available.workspaceConfiguration && !available.workspaceTimePeriods,
    panels: keep([
      'enterprise-security',
      signedIn && 'members',
      signedIn && available.workspaceConfiguration && 'tenant',
      signedIn && available.workspaceConfiguration && 'directory',
      signedIn && available.workspaceTimePeriods && 'time-periods',
      signedIn && 'developer-platform',
      signedIn && available.workspaceConfiguration && 'slack-ingest',
      signedIn && available.workspaceConfiguration && 'github-repositories',
      signedIn && 'automation',
      signedIn && available.auditLog && 'audit-log',
    ]),
  })
  return groups
}

/**
 * Finds a group that {@link listSettingsGroups} always lists.
 *
 * @param groups - Groups on the page.
 * @param section - Group to find.
 * @returns The group.
 * @throws Error when the group is missing, which would be a bug in {@link listSettingsGroups}.
 */
function findSettingsGroup(groups: readonly SettingsGroup[], section: SettingsSectionId): SettingsGroup {
  const group = groups.find((item) => item.section === section)
  if (!group) throw new Error(`Settings group ${section} is missing.`)
  return group
}
