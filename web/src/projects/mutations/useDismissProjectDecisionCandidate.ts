import type { ProjectDecisionCandidatesResponse } from '@mukuroji/contracts'
import { useCallback } from 'react'
import { useSWRConfig } from 'swr'
import { dismissProjectDecisionCandidate } from '../api/decisionLog'
import { projectDecisionCandidatesKey } from '../queries/useProjectDecisionLog'

/** Session and Project whose candidates are dismissed. */
export type ProjectDecisionCandidateDismissScope = {
  /** Cognito access token; dismissing fails without it. */
  accessToken?: string
  /** Team that owns the Project. */
  teamId: string
  /** Project the candidates belong to. */
  projectId: string
}

/**
 * Returns a function that dismisses one decision candidate and drops it from the cached list.
 *
 * When the list was cut short, the candidates are read again so the ones past the cut replace
 * the dismissed one.
 *
 * @param scope - Session and Project.
 * @returns The dismiss function, which rejects when the request fails.
 */
export function useDismissProjectDecisionCandidate({ accessToken, teamId, projectId }: ProjectDecisionCandidateDismissScope) {
  const { mutate } = useSWRConfig()
  return useCallback(async (candidateId: string): Promise<void> => {
    if (!accessToken) throw new Error('Signed out.')
    await dismissProjectDecisionCandidate(accessToken, teamId, projectId, candidateId)
    let truncated = false
    await mutate<ProjectDecisionCandidatesResponse>(
      projectDecisionCandidatesKey(accessToken, teamId, projectId),
      (current) => {
        if (!current) return current
        truncated = current.truncated
        return { ...current, candidates: current.candidates.filter((item) => item.id !== candidateId) }
      },
      { revalidate: false },
    )
    // More candidates than were shown are read again, so they replace the dismissed one.
    if (truncated) await mutate(projectDecisionCandidatesKey(accessToken, teamId, projectId))
  }, [accessToken, mutate, projectId, teamId])
}
