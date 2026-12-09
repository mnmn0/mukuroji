import {
  PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  isAgentRunRuntime,
  type AgentRunRuntime,
  type ProjectAgentPolicyResponse,
  type UpdateProjectAgentPolicyRequest,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { isNonnegativeSafeInteger, isRecord } from '../../../shared/api/jsonValidation'
import {
  createMutationHeaders,
  type MutationRequestContext,
} from '../../../shared/api/mutationHeaders'
import { ProjectAgentPolicyApiError } from './errors'

const apiBaseUrl = resolveApiBaseUrl()

/**
 * Reads one Project's agent runtime policy. A Project the caller cannot see answers `404`, the same
 * as a Project of another Team.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose policy is read.
 * @returns The saved policy, or the default that allows every runtime, with `canEdit`.
 */
export async function getProjectAgentPolicy(
  accessToken: string,
  teamId: string,
  projectId: string,
): Promise<ProjectAgentPolicyResponse> {
  const data = await requestJson(createPolicyPath(teamId, projectId), accessToken)
  return requirePolicy(data, teamId, projectId)
}

/**
 * Replaces one Project's agent runtime policy. The save is rejected with `409` when
 * `expectedRevision` is no longer the saved revision, and with `403` for a caller who is not a
 * Project manager.
 *
 * @param accessToken - Session access token of a Project manager.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose policy is replaced.
 * @param input - Complete, revision-fenced replacement.
 * @param mutationContext - Idempotency and correlation identifiers shared by retries of this save.
 * @returns The saved policy as the server returned it.
 */
export async function updateProjectAgentPolicy(
  accessToken: string,
  teamId: string,
  projectId: string,
  input: UpdateProjectAgentPolicyRequest,
  mutationContext: MutationRequestContext,
): Promise<ProjectAgentPolicyResponse> {
  const data = await requestJson(createPolicyPath(teamId, projectId), accessToken, {
    body: JSON.stringify(input),
    headers: {
      'Content-Type': 'application/json',
      ...createMutationHeaders(mutationContext),
    },
    method: 'PUT',
  })
  return requirePolicy(data, teamId, projectId)
}

/**
 * Validates a Project agent policy read from an untrusted response.
 *
 * @param value - Unknown JSON value.
 * @returns The policy, or undefined when the shape is not supported.
 */
export function readProjectAgentPolicyResponse(value: unknown): ProjectAgentPolicyResponse | undefined {
  if (!isRecord(value) || value.schemaVersion !== PROJECT_AGENT_POLICY_SCHEMA_VERSION) return undefined
  const { allowedRuntimes, canEdit, projectId, revision, teamId, updatedAt, updatedBy } = value
  if (
    !isNonEmptyString(teamId) ||
    !isNonEmptyString(projectId) ||
    !isNonnegativeSafeInteger(revision) ||
    typeof canEdit !== 'boolean' ||
    !isRuntimeList(allowedRuntimes) ||
    (updatedAt !== undefined && !(isNonEmptyString(updatedAt) && Number.isFinite(Date.parse(updatedAt)))) ||
    (updatedBy !== undefined && !isNonEmptyString(updatedBy))
  ) {
    return undefined
  }
  return {
    schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
    teamId,
    projectId,
    revision,
    allowedRuntimes: [...allowedRuntimes],
    canEdit,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(updatedBy === undefined ? {} : { updatedBy }),
  }
}

/**
 * Validates a response body and checks that it belongs to the requested Project.
 *
 * @param data - Parsed response body.
 * @param teamId - Team that was requested.
 * @param projectId - Project that was requested.
 * @returns The validated policy.
 */
function requirePolicy(data: unknown, teamId: string, projectId: string): ProjectAgentPolicyResponse {
  const policy = readProjectAgentPolicyResponse(data)
  if (!policy || policy.teamId !== teamId || policy.projectId !== projectId) {
    throw new ProjectAgentPolicyApiError(502, 'The Project agent policy returned an unexpected response.')
  }
  return policy
}

/**
 * Returns whether a value is a list of distinct client runtimes.
 *
 * @param value - Unknown value.
 * @returns Whether the value may be read as an allowlist.
 */
function isRuntimeList(value: unknown): value is AgentRunRuntime[] {
  return Array.isArray(value) && value.every(isAgentRunRuntime) && new Set(value).size === value.length
}

/**
 * Returns whether a value is a non-empty string.
 *
 * @param value - Unknown value.
 * @returns Whether the value is a string with at least one character.
 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * Builds the Web API path of one Project's agent policy.
 *
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @returns Request URL.
 */
function createPolicyPath(teamId: string, projectId: string): string {
  return `${apiBaseUrl}/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projectId)}/agent-policy`
}

/**
 * Sends an authenticated request and converts failures to {@link ProjectAgentPolicyApiError}.
 *
 * @param path - Request URL.
 * @param accessToken - Session access token.
 * @param init - Request options.
 * @returns Parsed JSON body.
 */
async function requestJson(path: string, accessToken: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${accessToken}`, ...init.headers },
  })
  const text = await response.text()
  let data: unknown
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = undefined
  }
  if (!response.ok) {
    const message = isRecord(data) && typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : 'Unable to complete the Project agent policy request.'
    throw new ProjectAgentPolicyApiError(
      response.status,
      message,
      isRecord(data) && typeof data.code === 'string' ? data.code : undefined,
    )
  }
  return data
}
