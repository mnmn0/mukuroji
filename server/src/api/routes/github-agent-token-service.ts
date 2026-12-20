import {
  PERSONAL_API_KEY_SCOPES,
  parseExchangeAgentRunDispatchRequest,
  type AgentRunDispatchExchangeForbiddenReason,
  type ExchangeAgentRunDispatchRequest,
  type ExchangeAgentRunDispatchResponse,
} from '@mukuroji/contracts'
import {
  AGENT_DISPATCH_AGENT_NAME,
  AGENT_DISPATCH_CREDENTIAL_HOURS,
  AGENT_DISPATCH_RUNTIME,
  AgentDispatchExchangeError,
  AgentRunError,
  createAgentDispatchExchangeForbiddenError,
  createAgentDispatchExchangeRejectedError,
  decideAgentDispatchExchange,
  type AgentRunTransactItem,
  type StoredAgentDispatch,
} from '../../modules/agent-runs'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import {
  DeveloperPlatformError,
  decidePersonalCredentialIssuance,
  type PersonalCredentialEligibility,
} from '../../modules/developer-platform'
import { PublicApiServiceError } from '../../modules/developer-platform/public-api'
import type { GitHubActionsTokenClaims } from '../../modules/github-integration'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  isTeamIssueNotFoundError,
  type TeamIssueResponseItem,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { developerPlatformDependencies, workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { resolveWorkspaceMemberPrincipal } from '../shared/developer-platform-access'
import { resolvePersonalCredentialEligibility } from '../shared/personal-credential-eligibility'

/** Largest exchange body read; `{ teamId, dispatchId }` needs well under this. */
export const GITHUB_AGENT_TOKEN_MAX_BODY_BYTES = 1_024

/** Workflow that exchanges a dispatch, as the audit trail records it. */
export type GitHubAgentTokenAuditActor = {
  /** Stable actor ID derived from the repository. */
  id: string
  /** Display name: the repository the workflow runs in. */
  displayName: string
}

/** Input of {@link exchangeGitHubAgentToken}. */
export type GitHubAgentTokenExchangeInput = {
  /** Workspace this deployment's GitHub App serves; dispatches are looked up only there. */
  workspaceId: string
  /** Untrusted bearer token from the `Authorization` header, if any. */
  bearerToken: string | undefined
  /** Untrusted request body, at most {@link GITHUB_AGENT_TOKEN_MAX_BODY_BYTES}. */
  body: Uint8Array
  /**
   * Builds the audit context of the exchange once the workflow is verified.
   *
   * @param actor - Workflow that exchanges the dispatch.
   * @param request - Parsed request, recorded in the request fingerprint.
   * @param idempotencyKey - Key the audit event ID is derived from; one per dispatch.
   * @returns The audit context.
   */
  createAuditContext: (
    actor: GitHubAgentTokenAuditActor,
    request: ExchangeAgentRunDispatchRequest,
    idempotencyKey: string,
  ) => MutationAuditContext
}

/**
 * Exchanges a dispatch for the coding agent's credential once (ADR 0147): verifies the workflow's
 * GitHub Actions OIDC token, consumes the dispatch it names, re-checks that the dispatcher may still
 * receive a personal API key, and issues one for 6 hours with the MCP settings of the agent.
 *
 * @param input - Workspace, untrusted token and body, and the audit context builder.
 * @returns The personal API key and the agent's MCP settings.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeRejected` for any token or dispatch that
 *   cannot be exchanged, `InvalidAgentTokenExchange` for a malformed body after a valid token,
 *   `AgentTokenExchangeForbidden` when the dispatch was consumed but the dispatcher may no longer
 *   receive the credential, or `AgentTokenExchangeUnavailable` when a dependency failed.
 */
export async function exchangeGitHubAgentToken(input: GitHubAgentTokenExchangeInput): Promise<ExchangeAgentRunDispatchResponse> {
  // The workflow requests its token for the origin the dispatch named in `client_payload`.
  const origin = loadServerConfig().webAppOrigins[0]
  if (origin === undefined) {
    throw new AgentDispatchExchangeError('AgentTokenExchangeUnavailable', 'The agent token exchange is not configured.', {
      detail: 'WEB_APP_ORIGINS is empty',
    })
  }
  const claims = await verifyWorkflowToken(input.bearerToken, origin)
  const request = readExchangeRequest(input.body)
  const store = workItemDependencies.agentRuns
  const dispatch = await store.getDispatch(input.workspaceId, request.teamId, request.dispatchId)
  const now = new Date()
  const rejection = decideAgentDispatchExchange(dispatch, claims, now)
  if (rejection !== undefined || dispatch === undefined) throw createAgentDispatchExchangeRejectedError(rejection ?? 'unknown-dispatch')

  const auditPut = createExchangeAuditPut(
    input.createAuditContext(
      { id: `github-actions:${claims.repositoryId}`, displayName: `GitHub Actions ${claims.repository}` },
      request,
      `agent-dispatch-exchange:${dispatch.dispatchId}`,
    ),
    dispatch,
    claims,
  )
  try {
    await store.commit([store.createDispatchExchangeItem(dispatch, now), ...(auditPut ? [auditPut] : [])], 1)
  } catch (error) {
    // A concurrent exchange or the deadline won the race; the read above saw an older state.
    if (error instanceof AgentRunError && error.reason === 'agent_run_not_active') {
      throw createAgentDispatchExchangeRejectedError('not-dispatched')
    }
    throw error
  }

  // The dispatch is consumed from here on: a refusal below leaves it exchanged, and the member
  // dispatches the Work Item again.
  const issue = await requireDispatcherMayReceiveCredential(dispatch)
  const expiresAt = new Date(now.getTime() + AGENT_DISPATCH_CREDENTIAL_HOURS * 3_600_000).toISOString()
  const issued = await issuePersonalApiKey(dispatch, expiresAt)
  await requireUnchangedAfterIssue(dispatch, issue, issued.apiKey.id)
  const projectId = issue.assignedProjectId
  return {
    token: issued.secret,
    expiresAt: issued.apiKey.expiresAt ?? expiresAt,
    mcp: {
      url: origin,
      teamId: dispatch.teamId,
      assigneeId: dispatch.memberId,
      ...(projectId === undefined ? {} : { projectId }),
      runtime: AGENT_DISPATCH_RUNTIME,
      agentName: AGENT_DISPATCH_AGENT_NAME,
      instanceId: dispatch.dispatchId,
    },
    workItem: {
      id: dispatch.workItemId,
      ...(dispatch.workItemKey === undefined ? {} : { key: dispatch.workItemKey }),
    },
  }
}

/**
 * Verifies the workflow's OIDC token.
 *
 * @param token - Untrusted bearer token.
 * @param audience - This deployment's origin.
 * @returns The verified claims.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeRejected` for a missing or invalid token.
 */
async function verifyWorkflowToken(token: string | undefined, audience: string): Promise<GitHubActionsTokenClaims> {
  if (!token) throw createAgentDispatchExchangeRejectedError('invalid-token', 'missing')
  const verification = await workItemDependencies.githubIntegration.actionsTokens.verify(token.trim(), audience)
  if (!verification.valid) throw createAgentDispatchExchangeRejectedError('invalid-token', verification.reason)
  return verification.claims
}

/**
 * Parses the request body into an input error the HTTP adapter maps to 400.
 *
 * @param body - Untrusted body bytes.
 * @returns The request.
 */
function readExchangeRequest(body: Uint8Array): ExchangeAgentRunDispatchRequest {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    return parseExchangeAgentRunDispatchRequest(value)
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      throw new AgentDispatchExchangeError('InvalidAgentTokenExchange', 'The body must be { "teamId": ..., "dispatchId": ... }.')
    }
    throw error
  }
}

/**
 * Re-checks, after the dispatch is consumed, that the dispatcher is still an active member, still
 * the Work Item's assignee, and may still issue personal API keys.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The Work Item as read now.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeForbidden` naming the first check that fails.
 */
async function requireDispatcherMayReceiveCredential(dispatch: StoredAgentDispatch): Promise<TeamIssueResponseItem> {
  const member = await workspaceDependencies.workspaceAccess.getActiveMember(dispatch.directoryId, dispatch.memberId)
  if (!member) throw createAgentDispatchExchangeForbiddenError('member-inactive')
  const issue = await readWorkItem(dispatch)
  if (issue?.assigneeUserId !== dispatch.memberId) throw createAgentDispatchExchangeForbiddenError('not-assignee')
  const [eligibility, policy] = await Promise.all([
    resolveDispatcherEligibility(dispatch),
    developerPlatformDependencies.apiKeys.getPersonalCredentialPolicy(dispatch.directoryId),
  ])
  if (typeof eligibility !== 'string') throw createAgentDispatchExchangeForbiddenError(eligibility.forbiddenReason)
  if (!decidePersonalCredentialIssuance(eligibility, policy).canIssue) {
    throw createAgentDispatchExchangeForbiddenError('personal-credentials-disabled')
  }
  return issue
}

/**
 * Reads the dispatched Work Item without a member's access check: only its assignee and Project are
 * used, and the issued key is checked on every Public API call.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The Work Item, or undefined when it no longer exists.
 */
async function readWorkItem(dispatch: StoredAgentDispatch): Promise<TeamIssueResponseItem | undefined> {
  try {
    const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
      dispatch.directoryId, dispatch.teamId, dispatch.workItemId, { consistentIssueRead: true, includeEvents: false },
    )
    return detail.issue
  } catch (error) {
    if (isTeamIssueNotFoundError(error)) return undefined
    throw error
  }
}

/**
 * Resolves whether the dispatcher's own access lets them issue a personal API key, the way a
 * signed-in `POST /api/developer/me/api-keys` decides it: `work-items.write` at the Workspace.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The eligibility, or the forbidden reason of a member the directory deprovisioned.
 */
async function resolveDispatcherEligibility(dispatch: StoredAgentDispatch): Promise<PersonalCredentialEligibility | {
  /** Reason the dispatcher cannot receive any credential. */
  forbiddenReason: AgentRunDispatchExchangeForbiddenReason
}> {
  try {
    const principal = await resolveWorkspaceMemberPrincipal(dispatch.directoryId, dispatch.memberId, {
      permission: 'work-items.write',
    })
    return resolvePersonalCredentialEligibility(principal)
  } catch (error) {
    if (error instanceof PublicApiServiceError && error.status === 403) return { forbiddenReason: 'member-inactive' }
    if (error instanceof WorkspaceAccessError && error.status === 403) {
      return error.code === 'WorkspaceDirectoryMemberDeprovisioned'
        ? { forbiddenReason: 'member-inactive' }
        : 'missing-permission'
    }
    throw error
  }
}

/**
 * Issues the dispatcher's personal API key for the agent.
 *
 * @param dispatch - Consumed dispatch.
 * @param expiresAt - Expiry of the key.
 * @returns The key and its one-time secret.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeForbidden` when the Workspace turned
 *   personal keys off after the check, including when the write lost to that policy change.
 */
async function issuePersonalApiKey(dispatch: StoredAgentDispatch, expiresAt: string) {
  try {
    return await developerPlatformDependencies.apiKeys.createApiKey({
      workspaceId: dispatch.directoryId,
      createdByUserId: dispatch.memberId,
      input: {
        name: `GitHub agent ${dispatch.workItemKey ?? dispatch.dispatchId}`,
        scopes: [...PERSONAL_API_KEY_SCOPES],
        expiresAt,
      },
      issuance: 'personal',
    })
  } catch (error) {
    if (error instanceof DeveloperPlatformError && error.code === 'PersonalCredentialIssuanceDisabled') {
      throw createAgentDispatchExchangeForbiddenError('personal-credentials-disabled')
    }
    // The policy row changed between the check and the write; a policy that turned personal keys
    // off is the same refusal as one the check saw.
    if (error instanceof DeveloperPlatformError && error.code === 'DeveloperPlatformConcurrentMutation') {
      const policy = await developerPlatformDependencies.apiKeys.getPersonalCredentialPolicy(dispatch.directoryId)
      if (policy.selfIssuanceEnabled !== true) throw createAgentDispatchExchangeForbiddenError('personal-credentials-disabled')
    }
    throw error
  }
}

/**
 * Reads the Work Item again after the key is written and withholds the key unless the Work Item is
 * the same revision the check read. Any change that committed between the check and the key write
 * (a reassignment, even one later undone) moves the revision, and this strongly consistent read sees
 * it, so the key reaches the workflow only if the Work Item the check approved was still current when
 * the key was issued; a later change is the same as one after a successful exchange.
 *
 * @param dispatch - Consumed dispatch.
 * @param checked - Work Item as the check read it.
 * @param apiKeyId - Key just issued.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeForbidden` `not-assignee` after revoking the key.
 */
async function requireUnchangedAfterIssue(
  dispatch: StoredAgentDispatch,
  checked: TeamIssueResponseItem,
  apiKeyId: string,
): Promise<void> {
  const issue = await readWorkItem(dispatch)
  if (
    issue?.assigneeUserId === dispatch.memberId &&
    issue.revision === checked.revision &&
    issue.createdAt === checked.createdAt
  ) return
  // The secret is never returned, so the key is unusable even if revoking it fails; revoking keeps
  // the member's key list clean.
  await developerPlatformDependencies.apiKeys.revokeApiKey({
    workspaceId: dispatch.directoryId,
    apiKeyId,
    actorUserId: dispatch.memberId,
  }).catch((error: unknown) => {
    console.warn(JSON.stringify({
      message: 'Could not revoke the withheld agent dispatch API key',
      dispatchId: dispatch.dispatchId,
      apiKeyId,
      error: error instanceof Error ? error.name : 'unknown',
    }))
  })
  throw createAgentDispatchExchangeForbiddenError('not-assignee')
}

/**
 * Builds the audit event of an exchange, written in the transaction that consumes the dispatch.
 *
 * @param auditContext - Audit context of the request.
 * @param dispatch - Dispatch being consumed.
 * @param claims - Verified claims of the workflow's token.
 * @returns Audit put, or undefined when auditing is not configured.
 */
function createExchangeAuditPut(
  auditContext: MutationAuditContext,
  dispatch: StoredAgentDispatch,
  claims: GitHubActionsTokenClaims,
): AgentRunTransactItem | undefined {
  return createMutationAuditEventPut(getConfiguredAuditTableName(), auditContext, {
    directoryId: dispatch.directoryId,
    eventType: 'agent-run.dispatch-exchanged',
    entityType: 'agent-dispatch',
    entityId: `team/${dispatch.teamId}/agent-dispatch/${dispatch.dispatchId}`,
    action: 'dispatch-exchanged',
    summary: 'A GitHub Actions workflow exchanged the hand-off of the Work Item for the agent credential.',
    changes: [],
    metadata: {
      adapter: 'agent-run',
      teamId: dispatch.teamId,
      issueId: dispatch.workItemId,
      workItemEntityId: createTeamIssueAuditEntityId(dispatch.teamId, dispatch.workItemId),
      deepLink: createTeamIssueDeepLink(dispatch.teamId, dispatch.workItemId),
      dispatchId: dispatch.dispatchId,
      repository: dispatch.repository,
      runtime: AGENT_DISPATCH_RUNTIME,
      state: 'exchanged',
      githubRunId: claims.runId,
      githubRepository: claims.repository,
      githubActor: claims.actor,
    },
  })
}
