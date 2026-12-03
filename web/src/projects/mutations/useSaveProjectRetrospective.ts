import type { ProjectRetrospectiveResponse, SaveProjectRetrospectiveRequest } from '@mukuroji/contracts'
import { useCallback } from 'react'
import { useSWRConfig } from 'swr'
import { createMutationRequestContext } from '../../shared/api/mutationHeaders'
import { saveProjectRetrospective } from '../api/retrospective'
import { projectRetrospectiveKey } from '../queries/useProjectRetrospective'

/**
 * Saves a Project's retrospective and puts the stored response in the read cache.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns A save function; it resolves with the stored response.
 */
export function useSaveProjectRetrospective(accessToken: string | undefined, teamId: string | undefined, projectId: string) {
  const { mutate } = useSWRConfig()
  return useCallback(async (request: SaveProjectRetrospectiveRequest): Promise<ProjectRetrospectiveResponse> => {
    if (!accessToken || !teamId) throw new Error('The session or Team is not ready.')
    const response = await saveProjectRetrospective(accessToken, teamId, projectId, request, createMutationRequestContext())
    await mutate(projectRetrospectiveKey(accessToken, teamId, projectId), response, { revalidate: false })
    return response
  }, [accessToken, mutate, projectId, teamId])
}
