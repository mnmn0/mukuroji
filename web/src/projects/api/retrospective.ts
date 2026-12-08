import {
  parseProjectRetrospective,
  type ProjectRetrospectiveResponse,
  type SaveProjectRetrospectiveRequest,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../shared/api/apiBaseUrl'
import { createMutationHeaders, type MutationRequestContext } from '../../shared/api/mutationHeaders'
import { ProjectDirectoryApiError } from './errors'

const projectsApiBaseUrl = resolveApiBaseUrl('projects')

/**
 * Builds the API path of one Project's retrospective.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns The API path below the projects base URL.
 */
function createRetrospectivePath(teamId: string, projectId: string) {
  return `/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projectId)}/retrospective`
}

/**
 * Reads one Project's retrospective.
 *
 * @param accessToken - Bearer token of the current session.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns The validated response; `retrospective` is `null` before anyone saved one.
 * @throws ProjectDirectoryApiError when the request fails or the response is malformed.
 */
export async function getProjectRetrospective(
  accessToken: string,
  teamId: string,
  projectId: string,
): Promise<ProjectRetrospectiveResponse> {
  const response = await fetch(`${projectsApiBaseUrl}${createRetrospectivePath(teamId, projectId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  return readRetrospectiveResponse(response, teamId, projectId)
}

/**
 * Replaces one Project's retrospective.
 *
 * @param accessToken - Bearer token of the current session.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @param request - Whole retrospective with the revision that was read.
 * @param mutationContext - Idempotency and correlation identifiers.
 * @returns The validated response with the stored retrospective.
 * @throws ProjectDirectoryApiError when the request fails or the response is malformed.
 */
export async function saveProjectRetrospective(
  accessToken: string,
  teamId: string,
  projectId: string,
  request: SaveProjectRetrospectiveRequest,
  mutationContext: MutationRequestContext,
): Promise<ProjectRetrospectiveResponse> {
  const response = await fetch(`${projectsApiBaseUrl}${createRetrospectivePath(teamId, projectId)}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...createMutationHeaders(mutationContext),
    },
    body: JSON.stringify(request),
  })
  return readRetrospectiveResponse(response, teamId, projectId)
}

/**
 * Reads and validates a retrospective response or throws its API error.
 *
 * @param response - Fetch response.
 * @param teamId - Team the request named.
 * @param projectId - Project the request named.
 * @returns The validated response.
 */
async function readRetrospectiveResponse(
  response: Response,
  teamId: string,
  projectId: string,
): Promise<ProjectRetrospectiveResponse> {
  const text = await response.text()
  let data: unknown
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = undefined
  }
  if (!response.ok) {
    throw new ProjectDirectoryApiError(
      response.status,
      readStringField(data, 'message') ?? 'projects.closure.error.load',
      readStringField(data, 'code'),
    )
  }
  const raw = typeof data === 'object' && data !== null ? data : {}
  const rawRetrospective: unknown = Reflect.get(raw, 'retrospective')
  const retrospective = rawRetrospective === null ? null : parseProjectRetrospective(rawRetrospective)
  const viewer: unknown = Reflect.get(raw, 'viewer')
  const canEdit: unknown = typeof viewer === 'object' && viewer !== null ? Reflect.get(viewer, 'canEdit') : undefined
  if (
    Reflect.get(raw, 'teamId') !== teamId ||
    Reflect.get(raw, 'projectId') !== projectId ||
    (rawRetrospective !== null && retrospective === null) ||
    typeof canEdit !== 'boolean'
  ) {
    throw new ProjectDirectoryApiError(502, 'projects.closure.error.load')
  }
  return { teamId, projectId, retrospective, viewer: { canEdit } }
}

/**
 * Reads one optional string field from an untrusted object.
 *
 * @param value - Untrusted value.
 * @param key - Field name.
 * @returns The string value, if present.
 */
function readStringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field: unknown = Reflect.get(value, key)
  return typeof field === 'string' ? field : undefined
}
