import { useEffect, useMemo } from 'react'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { createTranslator, type Locale } from '../../shared/i18n/i18n'
import { useProjectMemberActions } from '../mutations/useProjectMemberActions'
import { ProjectPermissionsPanel } from './ProjectPermissionsPanel'

/** Props of {@link ProjectMembersSection}. */
export type ProjectMembersSectionProps = {
  /** Cognito access token. */
  accessToken?: string
  /** Team that owns the Project. */
  teamId: string
  /** Project whose members are shown. */
  projectId: string
  /** Project name, used as the member list's label. */
  projectName: string
  /** Display locale. */
  locale: Locale
  /** Whether loading is allowed for the current session. */
  enabled: boolean
  /** Wraps a request so an expired Enterprise session is reported the same way as elsewhere. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /**
   * Hands failures of the member list and candidate search to the shared session handling, so an
   * expired or idle Enterprise session leads to sign-in instead of a permission notice.
   */
  onAuthenticatedApiErrors?: (errors: readonly unknown[]) => void
}

/**
 * Connects the Project members and their roles to the member APIs for the members tab.
 *
 * Project members and managers read the list; a viewer is told that only members can, and only
 * those the server lets manage the Project change it.
 *
 * @param props - Session, Project identity, and locale.
 * @returns The section.
 */
export function ProjectMembersSection({
  accessToken,
  enabled,
  guardEnterpriseSession,
  locale,
  onAuthenticatedApiErrors,
  projectId,
  projectName,
  teamId,
}: ProjectMembersSectionProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const currentUser = useCurrentUser(enabled ? accessToken : undefined)
  const user = currentUser.data
  const actions = useProjectMemberActions({
    accessToken,
    currentUser: user,
    enabled,
    guardEnterpriseSession,
    projectId,
    teamId,
  })
  const [listError, usersError] = actions.sessionErrors
  useEffect(() => {
    if (!onAuthenticatedApiErrors || (!listError && !usersError)) return
    onAuthenticatedApiErrors([listError, usersError].filter(Boolean))
  }, [listError, onAuthenticatedApiErrors, usersError])
  const failureMessage = actions.listFailure
    ? t(actions.listFailure === 'denied' ? 'workspace.permissions.memberOnly' : 'workspace.permissions.loadError')
    : undefined

  return (
    <ProjectPermissionsPanel
      canManageMembers={actions.canManage}
      isLoading={actions.isLoading || currentUser.isLoading}
      // A failed reload keeps the last list on screen and says it may be out of date.
      loadErrorMessage={actions.hasMembers ? undefined : failureMessage}
      reloadErrorMessage={actions.hasMembers && actions.listFailure
        ? actions.listFailure === 'denied' ? failureMessage : t('workspace.permissions.reloadError')
        : undefined}
      onRetryLoad={actions.listFailure === 'denied' ? undefined : actions.reloadMembers}
      isSystemAdmin={Boolean(user?.isSystemAdmin)}
      isUsersLoading={actions.isUsersLoading}
      locale={locale}
      members={actions.members}
      projectId={projectId}
      projectName={projectName}
      t={t}
      userQuery={actions.userQuery}
      users={actions.users}
      usersErrorMessage={actions.usersFailed ? t('workspace.permissions.usersError') : undefined}
      onRetryUsers={actions.reloadUsers}
      usersNextToken={actions.usersNextToken}
      onLoadMoreUsers={actions.loadMoreUsers}
      onRemoveMember={actions.removeMember}
      onUpdateMember={actions.updateMember}
      onUserQueryChange={actions.setUserQuery}
    />
  )
}
