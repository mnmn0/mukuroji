import type { AgentRunDispatchOptionsResponse } from '@mukuroji/contracts'
import type { GitHubAgentDispatchOptionsState } from './GitHubAgentDispatchAction'

/**
 * Builds the options state from the latest read. A failed refresh wins over options kept from an
 * earlier read, which may block the dispatch for a reason that no longer holds, so the retry shows.
 *
 * Options kept from an earlier revision while the current one loads are marked stale, so they are
 * shown but cannot be sent: a repository chosen for the earlier revision may not be the one the
 * member would choose now.
 *
 * @param data - Options from the last read that answered, if any.
 * @param error - Failure of the latest read, if any.
 * @param isLoading - Whether the read for the current revision has not answered yet.
 * @returns The state the action shows.
 */
export function toGitHubAgentDispatchOptionsState(
  data: AgentRunDispatchOptionsResponse | undefined,
  error: unknown,
  isLoading = false,
): GitHubAgentDispatchOptionsState {
  if (error) return { status: 'failed' }
  if (!data) return { status: 'loading' }
  return isLoading ? { status: 'loaded', value: data, stale: true } : { status: 'loaded', value: data }
}
