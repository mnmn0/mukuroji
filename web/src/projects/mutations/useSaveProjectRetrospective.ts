import type { ProjectRetrospectiveResponse, SaveProjectRetrospectiveRequest } from '@mukuroji/contracts'
import { useCallback, useState } from 'react'
import { useSWRConfig } from 'swr'
import { createMutationFingerprint, createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { ProjectDirectoryApiError } from '../api/errors'
import { saveProjectRetrospective } from '../api/retrospective'
import { projectRetrospectiveKey } from '../queries/useProjectRetrospective'

/**
 * Tells whether a failed save may have reached the server, so a retry of the same body must reuse
 * its Idempotency-Key and receive the committed save instead of a revision conflict.
 *
 * @param error - Failure of the save request.
 * @returns Whether to keep the request context for a retry.
 */
export function shouldRetainRetrospectiveSaveContext(error: unknown): boolean {
  return !(error instanceof ProjectDirectoryApiError) || error.status >= 500
}

/**
 * Saves a Project's retrospective and puts the stored response in the read cache. Each new body
 * gets a fresh Idempotency-Key; saving the identical body again after a network or server failure
 * reuses the previous key, so a save whose response was lost comes back as stored.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns A save function; it resolves with the stored response.
 */
export function useSaveProjectRetrospective(accessToken: string | undefined, teamId: string | undefined, projectId: string) {
  const { mutate } = useSWRConfig()
  const [runner] = useState(() => createMutationRequestRunner())
  return useCallback(async (request: SaveProjectRetrospectiveRequest): Promise<ProjectRetrospectiveResponse> => {
    if (!accessToken || !teamId) throw new Error('The session or Team is not ready.')
    const fingerprint = await createMutationFingerprint(JSON.stringify(request))
    const response = await runner.run(
      // The session is part of the key, so a save never joins a request of an earlier session.
      `project-retrospective:${accessToken}:${teamId}:${projectId}`,
      fingerprint,
      (context) => saveProjectRetrospective(accessToken, teamId, projectId, request, context),
      shouldRetainRetrospectiveSaveContext,
    )
    await mutate(projectRetrospectiveKey(accessToken, teamId, projectId), response, { revalidate: false })
    return response
  }, [accessToken, mutate, projectId, runner, teamId])
}
