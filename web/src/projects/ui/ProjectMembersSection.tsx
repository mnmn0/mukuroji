import { useMemo, useState } from 'react'
import { canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createTranslator, type Locale } from '../../shared/i18n/i18n'
import {
  getProjectUsers,
  ProjectDirectoryApiError,
  removeProjectMember,
  updateProjectMember,
  type ProjectMember,
  type ProjectUser,
  type UpdateProjectMemberInput,
} from '../api'
import { useProjectMemberList, useProjectUsers } from '../queries/useProjectMembers'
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
}

/** Further pages of member candidates loaded for one search query. */
type ExtraUsersPage = {
  /** Search query the pages belong to. */
  query: string
  /** Users of the further pages. */
  users: ProjectUser[]
  /** Cursor of the next page, if any. */
  nextToken?: string
}

const emptyUsers: ProjectUser[] = []
const emptyMembers: ProjectMember[] = []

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
  projectId,
  projectName,
  teamId,
}: ProjectMembersSectionProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const [runner] = useState(() => createMutationRequestRunner())
  const [userQuery, setUserQuery] = useState('')
  const [extraPage, setExtraPage] = useState<ExtraUsersPage>()
  const currentUser = useCurrentUser(enabled ? accessToken : undefined)
  const user = currentUser.data
  const members = useProjectMemberList(accessToken, projectId, enabled && Boolean(user), teamId)
  const memberList = useMemo(() => members.data?.members ?? emptyMembers, [members.data?.members])
  // The server decides with the same checks as the member APIs, so Enterprise roles that grant
  // Project management count the same as a legacy manager row.
  const canManage = canMutateWorkspaceContent(user) && (
    Boolean(user?.isSystemAdmin) || members.data?.viewerCanManage === true
  )
  const firstUsersPage = useProjectUsers(accessToken, projectId, userQuery, enabled && canManage)
  const activeExtraPage = extraPage?.query === userQuery ? extraPage : undefined
  const users = useMemo(
    () => mergeUsers(firstUsersPage.data?.users ?? emptyUsers, activeExtraPage?.users ?? emptyUsers),
    [activeExtraPage?.users, firstUsersPage.data?.users],
  )
  const usersNextToken = activeExtraPage ? activeExtraPage.nextToken : firstUsersPage.data?.nextToken

  /**
   * Saves one member's role and reloads the list.
   *
   * @param currentProjectId - Project of the member.
   * @param memberKey - Member to change.
   * @param input - New role.
   */
  const updateMember = async (currentProjectId: string, memberKey: string, input: UpdateProjectMemberInput) => {
    if (!accessToken) return
    await guardEnterpriseSession(runner.run(
      `member:update:${currentProjectId}:${memberKey}`,
      JSON.stringify(input),
      (context) => updateProjectMember(accessToken, currentProjectId, memberKey, input, context),
    ))
    await members.mutate()
  }

  /**
   * Removes one member from the Project and reloads the list.
   *
   * @param currentProjectId - Project of the member.
   * @param memberKey - Member to remove.
   */
  const removeMember = async (currentProjectId: string, memberKey: string) => {
    if (!accessToken) return
    await guardEnterpriseSession(runner.run(
      `member:remove:${currentProjectId}:${memberKey}`,
      memberKey,
      (context) => removeProjectMember(accessToken, currentProjectId, memberKey, context),
    ))
    await members.mutate()
  }

  /** Loads the next page of member candidates for the current query. */
  const loadMoreUsers = async () => {
    if (!accessToken || !usersNextToken) return
    const response = await guardEnterpriseSession(getProjectUsers(accessToken, projectId, {
      limit: 20,
      nextToken: usersNextToken,
      query: userQuery,
    }))
    setExtraPage({
      query: userQuery,
      users: mergeUsers(activeExtraPage?.users ?? emptyUsers, response.users),
      ...(response.nextToken ? { nextToken: response.nextToken } : {}),
    })
  }

  return (
    <ProjectPermissionsPanel
      canManageMembers={canManage}
      isLoading={members.isLoading || currentUser.isLoading}
      loadErrorMessage={members.error && !members.data ? t(isDenied(members.error) ? 'workspace.permissions.memberOnly' : 'workspace.permissions.loadError') : undefined}
      onRetryLoad={members.error && isDenied(members.error) ? undefined : () => void members.mutate()}
      isSystemAdmin={Boolean(user?.isSystemAdmin)}
      isUsersLoading={firstUsersPage.isLoading}
      locale={locale}
      members={memberList}
      projectId={projectId}
      projectName={projectName}
      t={t}
      userQuery={userQuery}
      users={users}
      usersErrorMessage={firstUsersPage.error ? t('workspace.permissions.usersError') : undefined}
      onRetryUsers={() => void firstUsersPage.mutate()}
      usersNextToken={usersNextToken}
      onLoadMoreUsers={canManage ? loadMoreUsers : undefined}
      onRemoveMember={canManage ? removeMember : undefined}
      onUpdateMember={canManage ? updateMember : undefined}
      onUserQueryChange={setUserQuery}
    />
  )
}

/**
 * Checks whether a member list failure means the caller may not read the list, such as a viewer.
 *
 * @param error - Failure of the member list request.
 * @returns Whether reloading cannot help.
 */
function isDenied(error: unknown): boolean {
  return error instanceof ProjectDirectoryApiError && error.status === 403
}

/**
 * Merges pages of member candidates by ID, keeping first-seen order.
 *
 * @param current - Users already shown.
 * @param next - Users of the next page.
 * @returns The deduplicated users.
 */
function mergeUsers(current: readonly ProjectUser[], next: readonly ProjectUser[]): ProjectUser[] {
  const byId = new Map(current.map((user) => [user.id, user]))
  for (const user of next) byId.set(user.id, user)
  return [...byId.values()]
}
