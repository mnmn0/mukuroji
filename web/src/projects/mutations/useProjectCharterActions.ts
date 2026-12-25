import { useCallback } from 'react'
import { unstable_serialize, useSWRConfig } from 'swr'
import type { ProjectCharterState, ProjectLifecycleState, UpdateProjectCharterInput } from '@mukuroji/contracts'
import { createMutationRequestContext } from '../../shared/api/mutationHeaders'
import { transitionProjectLifecycle, updateProjectCharter } from '../api'
import { newerProjectCharterState } from '../model/projectCharterView'
import { useProjectCharter } from '../queries/useProjectCharter'
import { isProjectDirectoryKey } from '../queries/useProjectDirectory'

/** Inputs accepted by the Project charter controller. */
export type UseProjectCharterActionsOptions = {
  /** Cognito access token. */
  accessToken?: string
  /** Team that owns the Project; nothing loads while it is unknown. */
  teamId?: string
  /** Project identifier. */
  projectId: string
  /** Whether the current authentication state permits the requests. */
  enabled: boolean
  /**
   * Receives every failed load, save, and transition before the panel shows it, so the page can
   * send an expired or revoked session to sign in again.
   */
  onSessionError?: (error: unknown, requestAccessToken: string) => void
}

/**
 * Matches the SWR keys of the Planning snapshot, which holds the Project update owners.
 *
 * @param key - SWR cache key.
 * @returns Whether the key reads a Planning snapshot.
 */
function isPlanningSnapshotKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'planning-snapshot'
}

/**
 * Loads one Project's charter and exposes its save and lifecycle actions.
 *
 * Every committed change replaces the cached charter with the server's state and starts
 * revalidating the Project directory in every locale, so the sidebar, the directory, and Work
 * Item creation see the new lifecycle state. The action resolves once the charter is cached,
 * without waiting for the directory, and after the Planning snapshot when the save moved the
 * Project's update owner.
 *
 * @param options - Session and Project identity.
 * @returns The charter state with reload, save, and transition actions.
 */
export function useProjectCharterActions({
  accessToken,
  teamId,
  projectId,
  enabled,
  onSessionError,
}: UseProjectCharterActionsOptions) {
  const { cache, mutate: mutateGlobal } = useSWRConfig()
  const charter = useProjectCharter({ accessToken, teamId, projectId, enabled, onError: onSessionError })
  const { key, mutate } = charter

  // The cache entry is the one the request started from, so a response that arrives after the
  // viewer moved to another Team or Project never lands in that other Project's cache. A response
  // that arrives after a newer revision was cached keeps the newer state.
  const commit = useCallback(async (
    requestKey: NonNullable<typeof key>,
    next: ProjectCharterState,
  ) => {
    await mutateGlobal(
      requestKey,
      (current: ProjectCharterState | undefined) => newerProjectCharterState(current, next),
      { revalidate: false },
    )
    // The directory refreshes in the background, so the caller gets the committed state without
    // waiting for it, and a draft typed during the save moves to the new revision before the
    // viewer can show the Project again, however slow that read is.
    void mutateGlobal(isProjectDirectoryKey)
    // A charter owner change can also move the Project's health update owner, which advances the
    // Planning revision (ADR 0084). That read is awaited, so an update published from the
    // overview right after the save sends the new revision instead of failing with a conflict.
    if (next.updateOwnerSync === 'synced') await mutateGlobal(isPlanningSnapshotKey)
    return next
  }, [mutateGlobal])

  const save = useCallback(async (input: UpdateProjectCharterInput) => {
    if (!key) return undefined
    const [, token, requestTeamId, requestProjectId] = key
    return await commit(key, await reportingSessionError(updateProjectCharter(
      token,
      requestTeamId,
      requestProjectId,
      input,
      createMutationRequestContext(),
    ), token, onSessionError))
  }, [commit, key, onSessionError])

  const transition = useCallback(async (expectedRevision: number, state: ProjectLifecycleState) => {
    if (!key) return undefined
    const [, token, requestTeamId, requestProjectId] = key
    return await commit(key, await reportingSessionError(transitionProjectLifecycle(
      token,
      requestTeamId,
      requestProjectId,
      expectedRevision,
      state,
      createMutationRequestContext(),
    ), token, onSessionError))
  }, [commit, key, onSessionError])

  const reload = useCallback(() => {
    void mutate()
  }, [mutate])

  /** Reads the charter again and resolves with it, or `undefined` when the read failed. */
  const refresh = useCallback(async () => {
    if (!key) return undefined
    const state = await mutate()
    // A failed read still resolves with the state cached before it, so the error the read left in
    // the cache tells whether this read succeeded.
    return cache.get(unstable_serialize(key))?.error === undefined ? state : undefined
  }, [cache, key, mutate])

  return {
    state: charter.data,
    isLoading: charter.isLoading,
    hasLoadError: Boolean(charter.error),
    reload,
    refresh,
    save,
    transition,
  }
}

/**
 * Hands a failed request to the session error handler and rethrows it for the panel.
 *
 * @param request - Pending charter request.
 * @param requestAccessToken - Access token the request was sent with.
 * @param onSessionError - Optional handler for failed requests.
 * @returns The request's result.
 */
async function reportingSessionError<Result>(
  request: Promise<Result>,
  requestAccessToken: string,
  onSessionError: ((error: unknown, requestAccessToken: string) => void) | undefined,
) {
  try {
    return await request
  } catch (error) {
    onSessionError?.(error, requestAccessToken)
    throw error
  }
}
