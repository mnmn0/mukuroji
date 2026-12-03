import { useState } from 'react'
import useSWR from 'swr'
import { getProjectPrecedent, ProjectPrecedentApiError } from '../api/projectPrecedent'

/**
 * Reads a past Project's procedure. Each visit of the screen reads it again, so access revoked
 * since an earlier visit is checked by the server before anything is shown.
 *
 * @param accessToken - Access token of the member, or `undefined` before sign-in.
 * @param teamId - Team that owns the Project, or `undefined` when the address has none.
 * @param projectId - Project ID, or `undefined` when the address has none.
 * @param onAuthenticatedApiError - Receives 401 and 403 failures for the Workspace session guard.
 * @returns SWR state of the procedure; its `mutate` reads it again.
 */
export function useProjectPrecedent(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string | undefined,
  onAuthenticatedApiError?: (error: unknown) => void,
) {
  // Keys the cache to this visit of the screen.
  const [visit] = useState(() => crypto.randomUUID())
  return useSWR(
    accessToken && teamId && projectId ? ['project-precedent', accessToken, teamId, projectId, visit] as const : null,
    ([, token, team, project]) => getProjectPrecedent(token, team, project),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      onError: (error: unknown) => {
        // A 403 can be an Enterprise session-policy refusal; the guard tells it from a plain denial by its code.
        if (error instanceof ProjectPrecedentApiError && (error.status === 401 || error.status === 403)) {
          onAuthenticatedApiError?.(error)
        }
      },
    },
  )
}
