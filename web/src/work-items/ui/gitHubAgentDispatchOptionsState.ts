import type { AgentRunDispatchOptionsResponse } from '@mukuroji/contracts'
import type { GitHubAgentDispatchOptionsState } from './GitHubAgentDispatchAction'

/**
 * Builds the options state from the latest read. A failed refresh wins over options kept from an
 * earlier read, which may block the dispatch for a reason that no longer holds, so the retry shows.
 *
 * @param data - Options from the last read that answered, if any.
 * @param error - Failure of the latest read, if any.
 * @returns The state the action shows.
 */
export function toGitHubAgentDispatchOptionsState(
  data: AgentRunDispatchOptionsResponse | undefined,
  error: unknown,
): GitHubAgentDispatchOptionsState {
  if (error) return { status: 'failed' }
  return data ? { status: 'loaded', value: data } : { status: 'loading' }
}
