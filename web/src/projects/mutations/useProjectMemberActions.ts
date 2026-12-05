import { useMemo, useState } from 'react'
import { canMutateWorkspaceContent, type CurrentUser } from '../../auth/api'
import { resolveEnterpriseSessionErrorAction } from '../../auth/enterpriseSessionErrors'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { ProjectDirectoryApiError } from '../api/errors'
import {
  removeProjectMember,
  updateProjectMember,
  type ProjectMember,
  type UpdateProjectMemberInput,
} from '../api/members'
import { getProjectUsers, type ProjectUser } from '../api/users'
import { useProjectMemberList, useProjectUsers } from '../queries/useProjectMembers'

/** Inputs of {@link useProjectMemberActions}. */
export type ProjectMemberActionsInput = {
  /** Cognito access token. */
  accessToken?: string
  /** Signed-in user, once loaded. */
  currentUser?: CurrentUser
  /** Whether loading is allowed for the current session. */
  enabled: boolean
  /** Team that owns the Project. */
  teamId: string
  /** Project whose members are shown and changed. */
  projectId: string
  /** Wraps a request so an expired Enterprise session is reported the same way as elsewhere. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
}

/** Why the member list could not be loaded. */
export type ProjectMemberListFailure =
  /** The caller may not read the list, such as a viewer, so reloading cannot help. */
  | 'denied'
  /** The request failed and may succeed when retried. */
  | 'failed'

/** State and actions of the Project members tab. */
export type ProjectMemberActions = {
  /** Whether the member list is loading for the first time. */
  isLoading: boolean
  /** Members of the Project; the last loaded list stays here when a reload fails. */
  members: ProjectMember[]
  /** Whether a member list has been loaded, so a failure is a failed reload. */
  hasMembers: boolean
  /** Why the last load or reload of the member list failed, if it did. */
  listFailure?: ProjectMemberListFailure
  /** Loads the member list again. */
  reloadMembers: () => void
  /** Whether the caller may change the Project's members. */
  canManage: boolean
  /** Member candidates of the current search, with the further pages loaded. */
  users: ProjectUser[]
  /** Whether the first page of member candidates is loading. */
  isUsersLoading: boolean
  /** Whether loading the first page of member candidates failed. */
  usersFailed: boolean
  /** Loads the first page of member candidates again. */
  reloadUsers: () => void
  /** Cursor of the next page of member candidates, if any. */
  usersNextToken?: string
  /** Current member-candidate search. */
  userQuery: string
  /** Changes the member-candidate search. */
  setUserQuery: (query: string) => void
  /** Saves one member's role and reloads the list; absent when the caller may not manage. */
  updateMember?: (projectId: string, memberKey: string, input: UpdateProjectMemberInput) => Promise<void>
  /** Removes one member and reloads the list; absent when the caller may not manage. */
  removeMember?: (projectId: string, memberKey: string) => Promise<void>
  /** Loads the next page of member candidates; absent when the caller may not manage. */
  loadMoreUsers?: () => Promise<void>
  /** Failures of the member list and of the candidate search, for the shared session handling. */
  sessionErrors: readonly [listError: unknown, usersError: unknown]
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
 * Loads a Project's members and member candidates and changes the members' roles, reloading the
 * list after each change.
 *
 * Only callers the server lets manage the Project get the change actions.
 *
 * @param input - Session, signed-in user, and Project identity.
 * @returns The list state and the actions.
 */
export function useProjectMemberActions({
  accessToken,
  currentUser,
  enabled,
  guardEnterpriseSession,
  projectId,
  teamId,
}: ProjectMemberActionsInput): ProjectMemberActions {
  const [runner] = useState(() => createMutationRequestRunner())
  const [userQuery, setUserQuery] = useState('')
  const [extraPage, setExtraPage] = useState<ExtraUsersPage>()
  const members = useProjectMemberList(accessToken, projectId, enabled && Boolean(currentUser), teamId)
  const memberList = useMemo(() => members.data?.members ?? emptyMembers, [members.data?.members])
  // The server decides with the same checks as the member APIs, so Enterprise roles that grant
  // Project management count the same as a legacy manager row.
  const canManage = canMutateWorkspaceContent(currentUser) && (
    Boolean(currentUser?.isSystemAdmin) || members.data?.viewerCanManage === true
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

  return {
    isLoading: members.isLoading,
    members: memberList,
    hasMembers: members.data !== undefined,
    ...(members.error ? { listFailure: isDenied(members.error) ? 'denied' : 'failed' } : {}),
    reloadMembers: () => void members.mutate(),
    canManage,
    users,
    isUsersLoading: firstUsersPage.isLoading,
    usersFailed: Boolean(firstUsersPage.error),
    reloadUsers: () => void firstUsersPage.mutate(),
    ...(usersNextToken ? { usersNextToken } : {}),
    userQuery,
    setUserQuery,
    ...(canManage ? { updateMember, removeMember, loadMoreUsers } : {}),
    sessionErrors: [members.error, firstUsersPage.error],
  }
}

/**
 * Checks whether a member list failure means the caller may not read the list, such as a viewer.
 *
 * A 403 that asks the user to sign in again, such as an idle Enterprise session, is not a denial:
 * the shared session handling sends the user to sign in, and the list can load afterwards.
 *
 * @param error - Failure of the member list request.
 * @returns Whether reloading cannot help.
 */
function isDenied(error: unknown): boolean {
  return error instanceof ProjectDirectoryApiError &&
    error.status === 403 &&
    resolveEnterpriseSessionErrorAction(error, '/').kind === 'stay'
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
