import useSWR, { useSWRConfig } from 'swr'
import type { ProjectDirectoryTeam } from '../../projects/api/directory'
import {
  loadAutomationManagementData,
  type AutomationManagementData,
} from '../managementData'
import {
  loadOwnedAutomationExecutions,
  type OwnedAutomationExecutionPage,
} from './loadOwnedAutomationExecutions'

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
 * @returns Function that revalidates every Automation management cache entry.
 */
export function useRevalidateAutomationManagement(): () => Promise<unknown> {
  const { mutate } = useSWRConfig()
  return () => mutate(isAutomationManagementKey)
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
 * Adds a page of older Team runs to the management data, keeping everything else as it is now.
 *
 * The page is applied to the cache value at the time it arrives, so definitions refreshed while it
 * was loading are kept. When the history was reloaded meanwhile, the cursor no longer matches and
 * the page is dropped; the newer first page and its own cursor stay.
 *
 * @param data - Management data currently in the cache.
 * @param cursor - Cursor the page was loaded from.
 * @param page - Older runs found from that cursor.
 * @returns Management data with the new runs appended and the next cursor.
 */
export function appendOwnedAutomationExecutions(
  data: TeamAwareAutomationManagementData,
  cursor: string,
  page: OwnedAutomationExecutionPage,
): TeamAwareAutomationManagementData {
  if (data.executionsNextCursor !== cursor) return data
  const seen = new Set(data.executions.map((execution) => execution.id))
  return {
    ...data,
    executions: [...data.executions, ...page.executions.filter((execution) => !seen.has(execution.id))],
    executionsNextCursor: page.nextCursor,
  }
}
