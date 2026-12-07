import useSWR from 'swr'
import { getProjectMemberList, getProjectMembers } from '../api/members'
import { getProjectUsers } from '../api/users'
import {
  loadActiveDirectoryMembers,
  loadActiveProjectMembers,
  loadTeamProjectMembers,
  loadPlanningProjectRoles,
  loadWorkspaceProjectMembers,
} from './projectMembers'
import type { ProjectDirectoryProject, ProjectDirectoryTeam } from '../api/directory'
import type { PlanningProjectRoleScope } from '../../planning/model/permissions'

const projectMemberQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * 単一 Project の member を取得します。
 *
 * @param accessToken - Project API の access token です。
 * @param projectId - 取得対象の Project ID です。
 * @param enabled - Query を実行するかどうかです。
 * @param teamId - Optional Team that qualifies a Project ID shared by several Teams.
 * @returns Project member の SWR state です。
 */
export function useProjectMembers(
  accessToken: string | undefined,
  projectId: string | undefined,
  enabled = true,
  teamId?: string,
) {
  const key = accessToken && projectId && enabled
    ? ['project-members', accessToken, projectId, teamId ?? ''] as const
    : null

  const queryResult = useSWR(
    key,
    ([, token, currentProjectId, currentTeamId]) => currentTeamId
      ? getProjectMembers(token, currentProjectId, currentTeamId)
      : getProjectMembers(token, currentProjectId),
    projectMemberQueryConfig,
  )

  return { ...queryResult, key }
}

/**
 * Loads one Project's members with whether the caller may change them, for the members tab.
 *
 * @param accessToken - Project API access token.
 * @param projectId - Project to load.
 * @param enabled - Whether the query runs.
 * @param teamId - Team that owns the Project.
 * @returns SWR state of the member list.
 */
export function useProjectMemberList(
  accessToken: string | undefined,
  projectId: string | undefined,
  enabled: boolean,
  teamId: string,
) {
  const key = accessToken && projectId && enabled
    ? ['project-member-list', accessToken, projectId, teamId] as const
    : null

  return useSWR(
    key,
    ([, token, currentProjectId, currentTeamId]) => getProjectMemberList(token, currentProjectId, currentTeamId),
    projectMemberQueryConfig,
  )
}

/**
 * Project member 候補ユーザーの先頭 page を取得します。
 *
 * @param accessToken - Project API の access token です。
 * @param projectId - 取得対象の Project ID です。
 * @param query - User 検索文字列です。
 * @param enabled - Query を実行するかどうかです。
 * @returns Project user page の SWR state です。
 */
export function useProjectUsers(
  accessToken: string | undefined,
  projectId: string | undefined,
  query: string,
  enabled = true,
) {
  const key = accessToken && projectId && enabled
    ? ['project-users', accessToken, projectId, query] as const
    : null

  const queryResult = useSWR(
    key,
    ([, token, currentProjectId, currentQuery]) =>
      getProjectUsers(token, currentProjectId, {
        limit: 20,
        query: currentQuery,
      }),
    projectMemberQueryConfig,
  )

  return { ...queryResult, key }
}

/**
 * 複数 Project の active member を重複除外して取得します。
 *
 * @param accessToken - Project API の access token です。
 * @param projectIds - 取得対象の Project ID 一覧です。
 * @param enabled - Query を実行するかどうかです。
 * @returns Active Project member の集約結果です。
 */
export function useActiveProjectMembers(
  accessToken: string | undefined,
  projectIds: readonly string[],
  enabled = true,
) {
  const key = accessToken && enabled && projectIds.length > 0
    ? ['active-project-members', accessToken, projectIds.join('\0')] as const
    : null

  const query = useSWR(
    key,
    ([, token]) => loadActiveProjectMembers(token, projectIds),
    projectMemberQueryConfig,
  )

  return { ...query, key }
}

/**
 * Loads the active members of every Project in a Team directory, such as for an owner picker.
 *
 * @param accessToken - Bearer token for the Project member API.
 * @param teams - Teams, each with the Projects whose members to load.
 * @param enabled - Whether the query runs.
 * @returns SWR state of the de-duplicated active members and request errors.
 */
export function useActiveDirectoryMembers(
  accessToken: string | undefined,
  teams: readonly ProjectDirectoryTeam[],
  enabled = true,
) {
  const scopeKey = teams
    .flatMap((team) => team.projects.map((project) => `${team.id}\0${project.id}`))
    .join('\n')
  const key = accessToken && enabled && scopeKey
    ? ['active-directory-members', accessToken, scopeKey] as const
    : null

  const query = useSWR(
    key,
    ([, token]) => loadActiveDirectoryMembers(token, teams),
    projectMemberQueryConfig,
  )

  return { ...query, key }
}

/**
 * Team 表示に必要な複数 Project の member を取得します。
 *
 * @param accessToken - Project API の access token です。
 * @param teamId - SWR key を分離する Team ID です。
 * @param projects - 取得対象の Project 一覧です。
 * @param enabled - Query を実行するかどうかです。
 * @returns Project 情報付き member の集約結果です。
 */
export function useWorkspaceProjectMembers(
  accessToken: string | undefined,
  teamId: string | undefined,
  projects: readonly ProjectDirectoryProject[],
  enabled = true,
) {
  const key = accessToken && enabled && projects.length > 0
    ? [
        'workspace-team-project-members',
        accessToken,
        teamId,
        projects.map((project) => project.id).join('\0'),
      ] as const
    : null

  const query = useSWR(
    key,
    ([, token]) => loadWorkspaceProjectMembers(token, projects),
    projectMemberQueryConfig,
  )

  return { ...query, key }
}

/**
 * Loads Project members through the exact Team-qualified scope used by triage adoption checks.
 *
 * @param accessToken - Bearer token for the Project member API.
 * @param teamId - Team identifier that qualifies duplicate Project IDs.
 * @param projects - Projects currently visible in the Team directory.
 * @param enabled - Whether the query is enabled.
 * @returns Team-qualified Project member query state.
 */
export function useTeamProjectMembers(
  accessToken: string | undefined,
  teamId: string | undefined,
  projects: readonly ProjectDirectoryProject[],
  enabled = true,
) {
  const key = accessToken && teamId && enabled && projects.length > 0
    ? [
        'team-qualified-project-members',
        accessToken,
        teamId,
        projects.map((project) => project.id).join('\0'),
      ] as const
    : null

  const query = useSWR(
    key,
    ([, token, currentTeamId]) => loadTeamProjectMembers(token, currentTeamId, projects),
    projectMemberQueryConfig,
  )

  return { ...query, key }
}

/**
 * Planning access 判定に必要な Project role を取得します。
 *
 * @param accessToken - Project API の access token です。
 * @param memberKey - Role を解決する member key です。
 * @param projectIds - 取得対象の Project ID 一覧です。
 * @param enabled - Query を実行するかどうかです。
 * @returns Project ID ごとの role 集約結果です。
 */
export function usePlanningProjectRoles(
  accessToken: string | undefined,
  memberKey: string,
  projectScopes: readonly (string | PlanningProjectRoleScope)[],
  enabled = true,
) {
  const key = accessToken && enabled
    ? ['planning-project-roles', accessToken, memberKey, JSON.stringify(projectScopes)] as const
    : null

  const query = useSWR(
    key,
    ([, token]) => loadPlanningProjectRoles(token, memberKey, projectScopes),
    projectMemberQueryConfig,
  )

  return { ...query, key }
}
