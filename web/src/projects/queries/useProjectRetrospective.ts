import type { ProjectRetrospectiveResponse } from '@mukuroji/contracts'
import useSWR from 'swr'
import { getProjectRetrospective } from '../api/retrospective'

/**
 * Builds the SWR key of a Project retrospective.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns The scope-bound cache key.
 */
export function projectRetrospectiveKey(accessToken: string, teamId: string, projectId: string) {
  const key: readonly ['project-retrospective', string, string, string] = ['project-retrospective', accessToken, teamId, projectId]
  return key
}

/**
 * Reads a Project's retrospective (ADR 0130).
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Project; reading is skipped without it.
 * @param projectId - Project ID.
 * @param enabled - Whether the current session may load the retrospective.
 * @param callbacks - Called when a read of the current key fails or succeeds.
 * @returns SWR state of the retrospective response.
 */
export function useProjectRetrospective(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string,
  enabled: boolean,
  callbacks: ProjectRetrospectiveReadCallbacks = {},
) {
  return useSWR(
    accessToken && teamId && enabled ? projectRetrospectiveKey(accessToken, teamId, projectId) : null,
    async ([, token, currentTeamId, currentProjectId]) => await getProjectRetrospective(token, currentTeamId, currentProjectId),
    {
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      ...(callbacks.onError ? { onError: callbacks.onError } : {}),
      ...(callbacks.onSuccess ? { onSuccess: callbacks.onSuccess } : {}),
    },
  )
}

/** Callbacks a caller of `useProjectRetrospective` can pass to follow each read. */
export type ProjectRetrospectiveReadCallbacks = {
  /** Called with the error of a failed read of the current key. */
  onError?: (error: unknown) => void
  /** Called with the response of a successful read of the current key. */
  onSuccess?: (response: ProjectRetrospectiveResponse) => void
}
