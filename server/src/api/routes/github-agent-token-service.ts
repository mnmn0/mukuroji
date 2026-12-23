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
  isSameWorkItemGeneration,
  type AgentRunTransactItem,
  type StoredAgentDispatch,
  type WorkItemGeneration,
} from '../../modules/agent-runs'
import {
  createMutationAuditEventPut,
  getConfiguredAuditTableName,
  type MutationAuditContext,
} from '../../modules/audit/audit'
import {
  DeveloperPlatformError,
  decidePersonalCredentialIssuance,
  type ExternalCredentialConditionCheck,
  type PersonalCredentialEligibility,
} from '../../modules/developer-platform'
import { PublicApiServiceError } from '../../modules/developer-platform/public-api'
import { normalizeProjectMemberKey } from '../../modules/directory'
import type { GitHubActionsTokenClaims } from '../../modules/github-integration'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  createWorkItemRevisionConditionCheck,
  isTeamIssueNotFoundError,
  type TeamIssueResponseItem,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import {
  authenticationDependencies,
  developerPlatformDependencies,
  workItemDependencies,
  workspaceDependencies,
} from '../shared/app-dependencies'
import { resolveWorkspaceMemberPrincipal } from '../shared/developer-platform-access'
import { resolvePersonalCredentialEligibility } from '../shared/personal-credential-eligibility'
import { createEnterpriseAuthorizationConditionChecks, type WorkspacePrincipal } from '../shared/project-access'
import { getTeamIssuesTableName } from '../shared/work-item-access'
import { readWorkItemGeneration } from '../shared/agent-run-cost-limit'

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

  const auditContext = input.createAuditContext(
    { id: `github-actions:${claims.repositoryId}`, displayName: `GitHub Actions ${claims.repository}` },
    request,
    `agent-dispatch-exchange:${dispatch.dispatchId}`,
  )
  const auditPut = createExchangeAuditPut(auditContext, dispatch, claims)
  const exchangeItems = store.createDispatchExchangeItems(dispatch, now)
  // The same condition that the claim still names this reservation fences the key write, so a
  // later reservation that took the expired claim in between stops this hand-off before any key.
  const claimCheck = exchangeItems.find((item) => item.ConditionCheck !== undefined)
  if (!claimCheck) throw new Error('The dispatch exchange has no claim condition.')
  try {
    await store.commit([...exchangeItems, ...(auditPut ? [auditPut] : [])], exchangeItems.length)
  } catch (error) {
    // A concurrent exchange, the deadline, or another dispatch that took the expired claim won the
    // race; the read above saw an older state.
    if (error instanceof AgentRunError && error.reason === 'agent_run_not_active') {
      throw createAgentDispatchExchangeRejectedError('not-dispatched')
    }
    throw error
  }

  // The dispatch is consumed from here on: a refusal below leaves it exchanged, and the member
  // dispatches the Work Item again.
  const checked = await requireDispatcherMayReceiveCredential(dispatch)
  const issue = checked.issue
  const expiresAt = new Date(now.getTime() + AGENT_DISPATCH_CREDENTIAL_HOURS * 3_600_000).toISOString()
  const issued = await issuePersonalApiKey(dispatch, { ...checked, claim: claimCheck }, expiresAt, auditContext.correlationId)
  try {
    await requireSameSignInGroupsAfterIssue(dispatch, checked)
  } catch (error) {
    // The secret is never handed out when the post-write check refuses or fails, so the key is
    // revoked rather than left active and unreachable until it expires.
    await revokeWithheldApiKey(dispatch, issued.apiKey.id, auditContext.correlationId)
    throw error
  }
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
      createdAt: dispatch.workItemCreatedAt,
      revision: issue.revision,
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

/** What the checks before the key write read, which the write is fenced on. */
type DispatcherCredentialCheck = {
  /** Work Item as read. */
  issue: TeamIssueResponseItem
  /** Dispatcher's access as resolved. */
  principal: WorkspacePrincipal
  /** Condition that the dispatcher's member row is still the version read before the eligibility. */
  membership: AgentRunTransactItem
}

/**
 * Re-checks, after the dispatch is consumed, that the dispatcher is still an active member, still
 * the Work Item's assignee, and may still issue personal API keys.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The Work Item and the dispatcher's access as read now.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeForbidden` naming the first check that fails.
 */
async function requireDispatcherMayReceiveCredential(dispatch: StoredAgentDispatch): Promise<DispatcherCredentialCheck> {
  // The member row is read, and its version fenced, before the eligibility reads it again, so any
  // change after this read fails the key write.
  const membership = await readDispatcherMembershipCondition(dispatch)
  if (!membership) throw createAgentDispatchExchangeForbiddenError('member-inactive')
  const issue = await readWorkItem(dispatch)
  // A Work Item deleted and created again under the same ID is not the one the member handed off,
  // even with the same assignee: the repository was chosen for the dispatched generation. Nor is
  // one moved to another Project since: the repository was chosen among the first Project's
  // candidates, and the agent's MCP is scoped to the Project read here.
  if (
    issue?.assigneeUserId !== dispatch.memberId ||
    !isSameWorkItemGeneration(readWorkItemGeneration(issue), readDispatchedWorkItemGeneration(dispatch)) ||
    issue.assignedProjectId !== dispatch.workItemProjectId
  ) {
    throw createAgentDispatchExchangeForbiddenError('not-assignee')
  }
  const [eligibility, policy] = await Promise.all([
    resolveDispatcherEligibility(dispatch),
    developerPlatformDependencies.apiKeys.getPersonalCredentialPolicy(dispatch.directoryId),
  ])
  if ('forbiddenReason' in eligibility) throw createAgentDispatchExchangeForbiddenError(eligibility.forbiddenReason)
  if (!decidePersonalCredentialIssuance(eligibility.eligibility, policy).canIssue) {
    throw createAgentDispatchExchangeForbiddenError('personal-credentials-disabled')
  }
  return { issue, principal: eligibility.principal, membership }
}

/**
 * Reads the generation of the Work Item the dispatch was reserved for: its creation time and key.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The generation the dispatch names.
 */
function readDispatchedWorkItemGeneration(dispatch: StoredAgentDispatch): WorkItemGeneration {
  return {
    createdAt: dispatch.workItemCreatedAt,
    ...(dispatch.workItemKey === undefined ? {} : { key: dispatch.workItemKey }),
  }
}

/**
 * Reads the dispatcher's member row as a condition that it is still active at the version read.
 *
 * @param dispatch - Consumed dispatch.
 * @returns The condition, or undefined when the dispatcher is not an active member.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeUnavailable` when the membership cannot be fenced.
 */
async function readDispatcherMembershipCondition(dispatch: StoredAgentDispatch): Promise<AgentRunTransactItem | undefined> {
  const workspaceAccess = workspaceDependencies.workspaceAccess
  if (!workspaceAccess.createActiveMemberConditionCheck) {
    throw new AgentDispatchExchangeError('AgentTokenExchangeUnavailable', 'The agent token exchange is not configured.', {
      detail: 'membership fencing is unavailable',
    })
  }
  return workspaceAccess.createActiveMemberConditionCheck(dispatch.directoryId, normalizeProjectMemberKey(dispatch.memberId))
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
 * @returns The eligibility with the access it was decided from, or the reason the dispatcher cannot
 *   receive any credential.
 */
async function resolveDispatcherEligibility(dispatch: StoredAgentDispatch): Promise<{
  /** Whether the dispatcher may issue personal keys. */
  eligibility: PersonalCredentialEligibility
  /** Dispatcher's access the eligibility was decided from. */
  principal: WorkspacePrincipal
} | {
  /** Reason the dispatcher cannot receive any credential. */
  forbiddenReason: AgentRunDispatchExchangeForbiddenReason
}> {
  try {
    const principal = await resolveWorkspaceMemberPrincipal(dispatch.directoryId, dispatch.memberId, {
      permission: 'work-items.write',
    })
    return { eligibility: resolvePersonalCredentialEligibility(principal), principal }
  } catch (error) {
    if (error instanceof PublicApiServiceError && error.status === 403) return { forbiddenReason: 'member-inactive' }
    if (error instanceof WorkspaceAccessError && error.status === 403) {
      // An access error leaves no principal to issue for; it is the same refusal as a missing permission.
      return error.code === 'WorkspaceDirectoryMemberDeprovisioned'
        ? { forbiddenReason: 'member-inactive' }
        : { forbiddenReason: 'personal-credentials-disabled' }
    }
    throw error
  }
}

/** What the key write is fenced on: the checks' reads and the claim of the consumed reservation. */
type FencedDispatcherCredentialCheck = DispatcherCredentialCheck & {
  /** Condition that the Work Item's claim still names the consumed reservation. */
  claim: AgentRunTransactItem
}

/**
 * Issues the dispatcher's personal API key for the agent, in a transaction that also requires every
 * row the checks read to be unchanged: the Workspace policy, the Work Item (any change that commits
 * in between, a reassignment even one later undone, moves its revision), the dispatcher's
 * membership and role, the Enterprise grants their eligibility came from, and the claim, which a
 * later reservation takes once this one expires.
 *
 * @param dispatch - Consumed dispatch.
 * @param checked - What the checks read, with the claim condition.
 * @param expiresAt - Expiry of the key.
 * @param correlationId - Correlation ID of the exchange, kept on the key's `api-key.created` event.
 * @returns The key and its one-time secret.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeRejected` when a later reservation took the
 *   claim, or `AgentTokenExchangeForbidden` naming the check that fails now when a row changed after
 *   the check, including `not-assignee` for a Work Item changed and back.
 */
async function issuePersonalApiKey(
  dispatch: StoredAgentDispatch,
  checked: FencedDispatcherCredentialCheck,
  expiresAt: string,
  correlationId: string,
) {
  const externalConditionChecks = createDispatcherCredentialConditionChecks(dispatch, checked)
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
      externalConditionChecks,
      correlationId,
    })
  } catch (error) {
    if (error instanceof DeveloperPlatformError && error.code === 'PersonalCredentialIssuanceDisabled') {
      throw createAgentDispatchExchangeForbiddenError('personal-credentials-disabled')
    }
    // A condition failed: run the checks again to tell which row changed.
    if (error instanceof DeveloperPlatformError && error.code === 'DeveloperPlatformConcurrentMutation') {
      const claim = await workItemDependencies.agentRuns.getDispatchClaim(dispatch.directoryId, dispatch.teamId, dispatch.workItemId)
      // The same answer as an exchange that loses the claim when it consumes the dispatch.
      if (claim?.dispatchId !== dispatch.dispatchId || claim.expiresAt !== dispatch.exchangeDeadline) {
        throw createAgentDispatchExchangeRejectedError('not-dispatched')
      }
      const { issue } = await requireDispatcherMayReceiveCredential(dispatch)
      if (
        issue.revision !== checked.issue.revision ||
        !isSameWorkItemGeneration(readWorkItemGeneration(issue), readWorkItemGeneration(checked.issue))
      ) {
        throw createAgentDispatchExchangeForbiddenError('not-assignee')
      }
    }
    throw error
  }
}

/**
 * Builds the conditions the key write is fenced on, from the rows the checks read: the Work Item's
 * revision and creation time, the dispatcher's member row at the version read before the
 * eligibility, and the Enterprise revisions their access was resolved at, with the claim of the
 * consumed reservation. The owning modules build each condition.
 *
 * @param dispatch - Consumed dispatch.
 * @param checked - What the checks read, with the claim condition.
 * @returns The conditions.
 */
function createDispatcherCredentialConditionChecks(
  dispatch: StoredAgentDispatch,
  checked: FencedDispatcherCredentialCheck,
): ExternalCredentialConditionCheck[] {
  const items: AgentRunTransactItem[] = [
    checked.claim,
    createWorkItemRevisionConditionCheck(
      getTeamIssuesTableName(), dispatch.directoryId, dispatch.teamId, dispatch.workItemId,
      checked.issue.revision, readWorkItemGeneration(checked.issue),
    ),
    checked.membership,
  ]
  // The Enterprise state is read for every member, also one the legacy Workspace role authorizes: a
  // role assignment added after the read could otherwise leave the eligibility it decided stale.
  items.push(...createEnterpriseAuthorizationConditionChecks(checked.principal))
  return items.map(toExternalCredentialConditionCheck)
}

/**
 * Reads the dispatcher's sign-in groups again after the key is written and refuses when a change to
 * them removed the eligibility. The groups (system administrator, and the directory groups
 * Enterprise grants map) live in the identity provider, outside any table, so they cannot be a
 * condition of the write. A change after this read is the same as one after a finished exchange.
 * The caller revokes the key whenever this throws.
 *
 * @param dispatch - Consumed dispatch.
 * @param checked - What the checks read.
 * @throws AgentDispatchExchangeError `AgentTokenExchangeForbidden` naming the reason when the
 *   dispatcher is no longer eligible; a failed read rethrows its error.
 */
async function requireSameSignInGroupsAfterIssue(
  dispatch: StoredAgentDispatch,
  checked: DispatcherCredentialCheck,
): Promise<void> {
  const groups = await authenticationDependencies.cognito.getUserGroups(checked.principal.userKey)
  const before = new Set(checked.principal.groups)
  if (groups.length === before.size && groups.every((group) => before.has(group))) return
  const eligibility = await resolveDispatcherEligibility(dispatch)
  if (!('forbiddenReason' in eligibility) && eligibility.eligibility === 'eligible') return
  throw createAgentDispatchExchangeForbiddenError(
    'forbiddenReason' in eligibility ? eligibility.forbiddenReason : 'personal-credentials-disabled',
  )
}

/**
 * Revokes a key whose secret the exchange withheld. Revoking is best effort: a failure is logged and
 * the key, whose secret no one received, stays active until it expires.
 *
 * @param dispatch - Consumed dispatch.
 * @param apiKeyId - Key to revoke.
 * @param correlationId - Correlation ID of the exchange request, logged with a failure.
 */
async function revokeWithheldApiKey(dispatch: StoredAgentDispatch, apiKeyId: string, correlationId: string): Promise<void> {
  await developerPlatformDependencies.apiKeys.revokeApiKey({
    workspaceId: dispatch.directoryId,
    apiKeyId,
    actorUserId: dispatch.memberId,
  }).catch((error: unknown) => {
    console.warn(JSON.stringify({
      message: 'Could not revoke the withheld agent dispatch API key',
      correlationId,
      dispatchId: dispatch.dispatchId,
      apiKeyId,
      error: error instanceof Error ? error.name : 'unknown',
    }))
  })
}

/**
 * Restates a condition another module built as a transaction item in the form the Developer
 * Platform write accepts.
 *
 * @param item - Condition check item.
 * @returns The condition.
 * @throws Error when the item is not a condition check, which is a programming error.
 */
function toExternalCredentialConditionCheck(item: AgentRunTransactItem): ExternalCredentialConditionCheck {
  const check = item.ConditionCheck
  if (check?.TableName === undefined || check.Key === undefined || check.ConditionExpression === undefined) {
    throw new Error('A credential write can only be fenced on a condition check.')
  }
  return {
    tableName: check.TableName,
    key: check.Key,
    conditionExpression: check.ConditionExpression,
    ...(check.ExpressionAttributeNames === undefined ? {} : { expressionAttributeNames: check.ExpressionAttributeNames }),
    ...(check.ExpressionAttributeValues === undefined ? {} : { expressionAttributeValues: check.ExpressionAttributeValues }),
  }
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
