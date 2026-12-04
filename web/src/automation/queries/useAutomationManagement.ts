import useSWR, { useSWRConfig } from 'swr'
import { isWorkItemConfigurationSettingsKey } from '../../work-items/queries/useWorkItemConfigurations'
import type { ProjectDirectoryTeam } from '../../projects/api/directory'
import {
  loadAutomationManagementData,
  type AutomationManagementData,
} from '../managementData'
import { loadOwnedAutomationExecutions } from './loadOwnedAutomationExecutions'

/** Management data with the cursor where the Team's run search continues. */
export type TeamAwareAutomationManagementData = AutomationManagementData & {
  /** Cursor for older runs of the Team, present while history remains unsearched (Team view only). */
  executionsNextCursor?: string
}

/** First element of every Automation management SWR key. */
const automationManagementKeyPrefix = 'automation-management'

/**
 * Returns a function that revalidates every loaded Automation management view.
 *
 * The settings page shows the Team and Workspace views together, and they share rules and
 * templates, so a change made in one view must refresh the other too.
 *
 * @returns Function that revalidates every Automation management and settings Work Item
 *   configuration cache entry.
 */
export function useRevalidateAutomationManagement(): () => Promise<unknown> {
  const { mutate } = useSWRConfig()
  // Applying a workflow template saves a Work Item configuration, whose editor is on the same page.
  return () => Promise.all([mutate(isAutomationManagementKey), mutate(isWorkItemConfigurationSettingsKey)])
}

/**
 * Tells whether an SWR key belongs to an Automation management view.
 *
 * @param key - SWR key as passed to the cache filter.
 * @returns True for keys created by {@link useAutomationManagement}.
 */
export function isAutomationManagementKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === automationManagementKeyPrefix
}

/**
 * Automation management panelに必要なrules・templates・executionsを取得します。
 *
 * @param accessToken - Automation API の access token です。
 * @param teams - Workflow target解決に利用するTeam一覧です。
 * @param canManage - 管理者向けresourceを取得できるかどうかです。
 * @param ownerTeamId - Team settings で表示する所有 Team です。
 * @returns Automation management data の SWR state です。
 */
export function useAutomationManagement(
  accessToken: string,
  teams: ProjectDirectoryTeam[],
  canManage: boolean,
  ownerTeamId?: string,
) {
  return useSWR<TeamAwareAutomationManagementData>(
    [automationManagementKeyPrefix, accessToken, canManage, teams.map((team) => team.id).join('\0'), ownerTeamId ?? ''],
    () => ownerTeamId === undefined
      ? loadAutomationManagementData(accessToken, teams, canManage)
      : loadTeamAutomationManagementData(accessToken, teams, ownerTeamId),
  )
}

/**
 * Loads the management data for the Team settings view, replacing the first Workspace execution
 * page with the runs collected for the owner Team.
 *
 * @param accessToken - Automation API access token.
 * @param teams - Teams used to resolve Workflow targets.
 * @param ownerTeamId - Team whose definitions are shown.
 * @returns Management data whose executions belong to the owner Team.
 */
async function loadTeamAutomationManagementData(
  accessToken: string,
  teams: ProjectDirectoryTeam[],
  ownerTeamId: string,
): Promise<TeamAwareAutomationManagementData> {
  const [data, page] = await Promise.all([
    loadAutomationManagementData(accessToken, teams, false),
    loadOwnedAutomationExecutions(accessToken, ownerTeamId),
  ])
  return { ...data, executions: page.executions, executionsNextCursor: page.nextCursor }
}

/**
 * Places older Team runs after the first page kept in the management cache.
 *
 * The older runs are held apart from the cache, so refreshing the cache after a change elsewhere
 * on the page never competes with loading more history. A run on both lists keeps its first-page
 * version, which is the fresher one.
 *
 * @param executions - Runs of the first page from the management cache.
 * @param olderExecutions - Older runs loaded afterwards.
 * @returns The runs to show, newest first.
 */
export function mergeOlderAutomationExecutions<T extends { id: string }>(
  executions: readonly T[],
  olderExecutions: readonly T[],
): T[] {
  const seen = new Set(executions.map((execution) => execution.id))
  return [...executions, ...olderExecutions.filter((execution) => !seen.has(execution.id))]
}
