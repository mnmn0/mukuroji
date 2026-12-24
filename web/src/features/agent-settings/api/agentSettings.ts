import {
  AGENT_SETTINGS_SCHEMA_VERSION,
  isWorkItemCostLimitMicroUsd,
  type AgentSettings,
  type TeamAgentSettingsResponse,
  type UpdateAgentSettingsRequest,
  type UpdateWorkspaceAgentDefaultsRequest,
  type WorkspaceAgentDefaults,
} from '@mukuroji/contracts'
import {
  isNonnegativeSafeInteger,
  isPositiveSafeInteger,
  isRecord,
} from '../../../shared/api/jsonValidation'
import {
  createMutationHeaders,
  type MutationRequestContext,
} from '../../../shared/api/mutationHeaders'
import { AgentSettingsApiError } from './errors'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'

const apiBaseUrl = resolveApiBaseUrl()

/** Web API path of the Workspace agent defaults. */
const workspaceAgentDefaultsPath = `${apiBaseUrl}/workspace/agent-defaults`

/**
 * Reads the Agent settings of one Team. Project briefs are limited to Projects the caller can view.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team whose settings are read.
 * @returns Validated settings; revision `0` means the defaults were never saved.
 */
export async function getTeamAgentSettings(
  accessToken: string,
  teamId: string,
): Promise<TeamAgentSettingsResponse> {
  const data = await requestJson(createAgentSettingsPath(teamId), accessToken)
  return requireAgentSettings(data, teamId)
}

/**
 * Replaces the Agent settings of one Team. Omitted optional fields are cleared, and the save is
 * rejected with `409` when `expectedRevision` is no longer the saved revision.
 *
 * @param accessToken - Session access token of a Team manager.
 * @param teamId - Team whose settings are replaced.
 * @param input - Complete, revision-fenced replacement.
 * @param mutationContext - Idempotency and correlation identifiers shared by retries of this save.
 * @returns The saved settings as the server returned them.
 */
export async function updateTeamAgentSettings(
  accessToken: string,
  teamId: string,
  input: UpdateAgentSettingsRequest,
  mutationContext: MutationRequestContext,
): Promise<TeamAgentSettingsResponse> {
  const data = await requestJson(createAgentSettingsPath(teamId), accessToken, {
    body: JSON.stringify(input),
    headers: {
      'Content-Type': 'application/json',
      ...createMutationHeaders(mutationContext),
    },
    method: 'PUT',
  })
  return requireAgentSettings(data, teamId)
}

/**
 * Validates Agent settings read from an untrusted response.
 *
 * @param value - Unknown JSON value.
 * @returns The settings, or undefined when the shape is not supported.
 */
export function readAgentSettings(value: unknown): AgentSettings | undefined {
  if (!isRecord(value) || value.schemaVersion !== AGENT_SETTINGS_SCHEMA_VERSION) return undefined
  const {
    acceptanceCriteriaFieldId,
    acceptNewRuns,
    allowTakeoverAfterLeaseExpiry,
    artifactRepositories,
    brief,
    fileFailedRunsToTriage,
    fileStalledRunsToTriage,
    leaseMinutes,
    notifyAssigneeOfRunEvents,
    readyStatusIds,
    requireAcceptanceCriteria,
    requireOriginReview,
    resumableStatusIds,
    revision,
    teamId,
    updatedAt,
    updatedBy,
    workItemCostLimitMicroUsd,
    workspaceBrief,
  } = value
  const projectBriefs = readProjectBriefs(value.projectBriefs)
  if (
    !isNonEmptyString(teamId) ||
    !isNonnegativeSafeInteger(revision) ||
    !isPositiveSafeInteger(leaseMinutes) ||
    typeof allowTakeoverAfterLeaseExpiry !== 'boolean' ||
    !Array.isArray(readyStatusIds) ||
    !readyStatusIds.every(isNonEmptyString) ||
    // Servers older than resuming omit the list, which then reads as any started status.
    (resumableStatusIds !== undefined && (!Array.isArray(resumableStatusIds) || !resumableStatusIds.every(isNonEmptyString))) ||
    typeof requireAcceptanceCriteria !== 'boolean' ||
    typeof requireOriginReview !== 'boolean' ||
    // Servers older than Triage filing omit the flags, which then read as off.
    (fileFailedRunsToTriage !== undefined && typeof fileFailedRunsToTriage !== 'boolean') ||
    (fileStalledRunsToTriage !== undefined && typeof fileStalledRunsToTriage !== 'boolean') ||
    // Servers older than Agent Run notifications omit the flag, which then reads as off.
    (notifyAssigneeOfRunEvents !== undefined && typeof notifyAssigneeOfRunEvents !== 'boolean') ||
    // Servers older than the switch omit it and always accept new runs.
    (acceptNewRuns !== undefined && typeof acceptNewRuns !== 'boolean') ||
    // Servers older than pull request verification omit the list, which then reads as any repository.
    (artifactRepositories !== undefined && (!Array.isArray(artifactRepositories) || !artifactRepositories.every(isNonEmptyString))) ||
    (acceptanceCriteriaFieldId !== undefined && !isNonEmptyString(acceptanceCriteriaFieldId)) ||
    (workItemCostLimitMicroUsd !== undefined && !isWorkItemCostLimitMicroUsd(workItemCostLimitMicroUsd)) ||
    (brief !== undefined && typeof brief !== 'string') ||
    !projectBriefs ||
    // Servers older than Workspace defaults omit the inherited brief.
    (workspaceBrief !== undefined && typeof workspaceBrief !== 'string') ||
    (updatedAt !== undefined && !(isNonEmptyString(updatedAt) && Number.isFinite(Date.parse(updatedAt)))) ||
    (updatedBy !== undefined && !isNonEmptyString(updatedBy))
  ) {
    return undefined
  }
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    teamId,
    revision,
    leaseMinutes,
    acceptNewRuns: acceptNewRuns !== false,
    artifactRepositories: Array.isArray(artifactRepositories) ? artifactRepositories.filter(isNonEmptyString) : [],
    allowTakeoverAfterLeaseExpiry,
    readyStatusIds: [...readyStatusIds],
    resumableStatusIds: Array.isArray(resumableStatusIds) ? resumableStatusIds.filter(isNonEmptyString) : [],
    requireAcceptanceCriteria,
    ...(acceptanceCriteriaFieldId === undefined ? {} : { acceptanceCriteriaFieldId }),
    requireOriginReview,
    ...(isWorkItemCostLimitMicroUsd(workItemCostLimitMicroUsd) ? { workItemCostLimitMicroUsd } : {}),
    ...(brief === undefined ? {} : { brief }),
    projectBriefs,
    ...(workspaceBrief === undefined ? {} : { workspaceBrief }),
    fileFailedRunsToTriage: fileFailedRunsToTriage === true,
    fileStalledRunsToTriage: fileStalledRunsToTriage === true,
    notifyAssigneeOfRunEvents: notifyAssigneeOfRunEvents === true,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(updatedBy === undefined ? {} : { updatedBy }),
  }
}

/**
 * Reads the Workspace agent defaults. Only Workspace administrators may read them.
 *
 * @param accessToken - Session access token of a Workspace administrator.
 * @returns Validated defaults; revision `0` means they were never saved.
 */
export async function getWorkspaceAgentDefaults(accessToken: string): Promise<WorkspaceAgentDefaults> {
  return requireWorkspaceAgentDefaults(await requestJson(workspaceAgentDefaultsPath, accessToken))
}

/**
 * Replaces the Workspace agent defaults. The save is rejected with `409` when `expectedRevision`
 * is no longer the saved revision.
 *
 * @param accessToken - Session access token of a Workspace administrator.
 * @param input - Complete, revision-fenced replacement.
 * @param mutationContext - Idempotency and correlation identifiers shared by retries of this save.
 * @returns The saved defaults as the server returned them.
 */
export async function updateWorkspaceAgentDefaults(
  accessToken: string,
  input: UpdateWorkspaceAgentDefaultsRequest,
  mutationContext: MutationRequestContext,
): Promise<WorkspaceAgentDefaults> {
  const data = await requestJson(workspaceAgentDefaultsPath, accessToken, {
    body: JSON.stringify(input),
    headers: {
      'Content-Type': 'application/json',
      ...createMutationHeaders(mutationContext),
    },
    method: 'PUT',
  })
  return requireWorkspaceAgentDefaults(data)
}

/**
 * Validates Workspace agent defaults read from an untrusted response.
 *
 * @param value - Unknown JSON value.
 * @returns The defaults, or undefined when the shape is not supported.
 */
export function readWorkspaceAgentDefaults(value: unknown): WorkspaceAgentDefaults | undefined {
  if (!isRecord(value) || value.schemaVersion !== AGENT_SETTINGS_SCHEMA_VERSION) return undefined
  const { allowTakeoverAfterLeaseExpiry, brief, leaseMinutes, requireAcceptanceCriteria, revision, updatedAt, updatedBy } = value
  if (
    !isNonnegativeSafeInteger(revision) ||
    !isPositiveSafeInteger(leaseMinutes) ||
    typeof allowTakeoverAfterLeaseExpiry !== 'boolean' ||
    typeof requireAcceptanceCriteria !== 'boolean' ||
    (brief !== undefined && typeof brief !== 'string') ||
    (updatedAt !== undefined && !(isNonEmptyString(updatedAt) && Number.isFinite(Date.parse(updatedAt)))) ||
    (updatedBy !== undefined && !isNonEmptyString(updatedBy))
  ) {
    return undefined
  }
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    revision,
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry,
    requireAcceptanceCriteria,
    ...(brief === undefined ? {} : { brief }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(updatedBy === undefined ? {} : { updatedBy }),
  }
}

/**
 * Validates a Workspace agent defaults response body.
 *
 * @param data - Parsed response body.
 * @returns Validated defaults.
 */
function requireWorkspaceAgentDefaults(data: unknown): WorkspaceAgentDefaults {
  const defaults = readWorkspaceAgentDefaults(data)
  if (!defaults) throw new AgentSettingsApiError(502, 'Workspace agent defaults returned an unexpected response.')
  return defaults
}

/**
 * Validates a response body and checks that it belongs to the requested Team.
 *
 * @param data - Parsed response body.
 * @param teamId - Team that was requested.
 * @returns Validated settings and whether the caller may change them.
 */
function requireAgentSettings(data: unknown, teamId: string): TeamAgentSettingsResponse {
  const settings = readAgentSettings(data)
  if (!settings || settings.teamId !== teamId) {
    throw new AgentSettingsApiError(502, 'Agent settings returned an unexpected response.')
  }
  // Only an explicit grant makes the panel editable; anything else stays read-only.
  return { ...settings, canManage: isRecord(data) && data.canManage === true }
}

/**
 * Validates the map of Project briefs.
 *
 * @param value - Unknown JSON value.
 * @returns Briefs keyed by Project ID, or undefined when the shape is not supported.
 */
function readProjectBriefs(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value)
  if (!entries.every(([projectId, brief]) => projectId !== '' && typeof brief === 'string')) return undefined
  // Built as own properties, so a Project ID such as `__proto__` stays an ordinary entry.
  return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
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
 * Builds the Web API path of a Team's Agent settings.
 *
 * @param teamId - Team ID.
 * @returns Request URL.
 */
function createAgentSettingsPath(teamId: string): string {
  return `${apiBaseUrl}/teams/${encodeURIComponent(teamId)}/agent-settings`
}

/**
 * Sends an authenticated request and converts failures to {@link AgentSettingsApiError}.
 *
 * @param path - Request URL.
 * @param accessToken - Session access token.
 * @param init - Request options.
 * @returns Parsed JSON body.
 */
export async function requestJson(path: string, accessToken: string, init: RequestInit = {}): Promise<unknown> {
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
      : 'Unable to complete the Agent settings request.'
    throw new AgentSettingsApiError(
      response.status,
      message,
      isRecord(data) && typeof data.code === 'string' ? data.code : undefined,
    )
  }
  return data
}
