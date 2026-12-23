import {
  hasWorkItemAcceptanceCriteria,
  isProjectAgentRuntimeAllowed,
  isWorkItemOriginUnreviewed,
  parseCreateAgentRunDispatchRequest,
  type AgentRunDispatchOptionsResponse,
  type AgentRunDispatchRepository,
  type CreateAgentRunDispatchRequest,
  type CreateAgentRunDispatchResponse,
  type ProjectAgentPolicy,
} from '@mukuroji/contracts'
import {
  AGENT_DISPATCH_EVENT_TYPE,
  AGENT_DISPATCH_RUNTIME,
  AgentDispatchError,
  AgentRunError,
  createAgentDispatch,
  createAgentDispatchBlockedError,
  createAgentDispatchWorkItemChangedError,
  decideAgentDispatchBlock,
  deriveAgentDispatchId,
  isAgentDispatchPending,
  isSameWorkItemGeneration,
  isWorkItemReadyForAgentRun,
  toAgentRunDispatch,
  type AgentDispatchFacts,
  type AgentRunTransactItem,
  type ResolvedAgentSettings,
  type StoredAgentDispatch,
  type WorkItemGeneration,
} from '../../modules/agent-runs'
import {
  createAuditEventId,
  createMutationAuditEventPut,
  deriveMutationAuditPartContext,
  getConfiguredAuditTableName,
  type AuditEventEntityType,
  type MutationAuditContext,
} from '../../modules/audit'
import { createPersonalCredentialPolicyConditionCheck, decidePersonalCredentialIssuance } from '../../modules/developer-platform'
import { ProjectDataError } from '../../modules/directory'
import {
  createGitHubRepositoryLinkRevisionConditionCheck,
  GitHubIntegrationError,
  type GitHubRepositoryLinkRecord,
} from '../../modules/github-integration'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  createWorkItemRevisionConditionCheck,
  type TeamIssueResponseItem,
} from '../../modules/work-items'
import { WorkspaceAccessError } from '../../modules/workspace-access'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { readWorkItemGeneration } from '../shared/agent-run-cost-limit'
import { developerPlatformDependencies, workItemDependencies, workspaceDependencies } from '../shared/app-dependencies'
import { createCollaborationCommentAuthorizationConditionChecks } from '../shared/collaboration-access'
import { resolvePersonalCredentialEligibility } from '../shared/personal-credential-eligibility'
import {
  createEnterpriseAuthorizationConditionChecks,
  hasEnterprisePermissionAtResource,
  requireWorkspaceBusinessWrite,
  type WorkspacePrincipal,
} from '../shared/project-access'
import { getTeamIssuesTableName, loadAuthorizedTeamIssue } from '../shared/work-item-access'
import { projectAccessAllows, projectAccessAppliesToTeam, type TeamPermissionContext } from '../shared/workspace-access'

/** Longest Idempotency-Key the audit trail accepts. */
const IDEMPOTENCY_KEY_MAX_LENGTH = 256

/** Attempts to record the outcome of a send (taken or refused) before leaving the dispatch `sending`. */
const DISPATCH_OUTCOME_RECORD_ATTEMPTS = 3

/**
 * Age after which a replay treats a `sending` dispatch as abandoned. The API answers within 20
 * seconds (its Lambda timeout), so a request that recorded the dispatch cannot still be sending it
 * after a minute; a younger dispatch may still be in flight, and failing it then would let a new
 * request send a second event while GitHub takes the first.
 */
const SENDING_SETTLE_AFTER_MILLISECONDS = 60_000

/** Milliseconds the POST to GitHub may take (the gateway's request timeout). */
const DISPATCH_POST_MILLISECONDS = 10_000

/** Milliseconds kept after the POST to record whether GitHub took the event. */
const DISPATCH_OUTCOME_RECORD_MILLISECONDS = 3_000

/**
 * Milliseconds after the request began that the POST may still start when the invocation's
 * remaining time is unknown: the API Lambda stops after 20 seconds.
 */
const DISPATCH_SEND_START_LIMIT_MILLISECONDS = 20_000 - DISPATCH_POST_MILLISECONDS - DISPATCH_OUTCOME_RECORD_MILLISECONDS

/**
 * Decides the latest time a dispatch may start its POST to GitHub, so that the POST and the record
 * of its outcome still fit in the invocation. A request slower than this sends nothing and records
 * the dispatch failed.
 *
 * @param now - Time the request began, in epoch milliseconds.
 * @param remainingMilliseconds - Time the Lambda invocation has left, when known.
 * @returns The latest time the POST may start.
 */
export function decideAgentDispatchSendBefore(now: number, remainingMilliseconds: number | undefined): Date {
  const budget = remainingMilliseconds === undefined
    ? DISPATCH_SEND_START_LIMIT_MILLISECONDS
    : remainingMilliseconds - DISPATCH_POST_MILLISECONDS - DISPATCH_OUTCOME_RECORD_MILLISECONDS
  return new Date(now + budget)
}

/** Audit sequence of the failure event, which shares the dispatch's Idempotency-Key. */
const DISPATCH_FAILURE_AUDIT_SEQUENCE = 1

/** Audit sequence of the event recording that GitHub took the dispatch. */
const DISPATCH_CONFIRMATION_AUDIT_SEQUENCE = 2

/**
 * Derives the audit identity of a dispatch's outcome events from its reservation. The reservation
 * event keeps the Idempotency-Key's own ID, which is what refuses a reused key; the outcome events
 * are bound to the dispatch that was reserved, so an outcome event of an earlier dispatch with the
 * same key, kept after its row and reservation event expired, never blocks the outcome of a new one.
 * Every request that records an outcome of the same dispatch derives the same IDs, and the events
 * keep the reservation's correlation ID, so one ID follows the dispatch from its reservation to its
 * outcome. A resent request that records the outcome logs its own correlation ID beside it.
 *
 * @param auditContext - Audit context of the request recording the outcome.
 * @param dispatch - Dispatch whose outcome is recorded.
 * @returns The audit context of the outcome events.
 */
function deriveDispatchOutcomeAuditContext(
  auditContext: MutationAuditContext,
  dispatch: StoredAgentDispatch,
): MutationAuditContext {
  if (auditContext.correlationId !== dispatch.correlationId) {
    console.info('Recording the outcome of an agent dispatch reserved by another request.', {
      correlationId: auditContext.correlationId,
      dispatchCorrelationId: dispatch.correlationId,
      dispatchId: dispatch.dispatchId,
    })
  }
  return {
    ...deriveMutationAuditPartContext(auditContext, `agent-dispatch-outcome\0${dispatch.dispatchId}\0${dispatch.createdAt}`),
    correlationId: dispatch.correlationId,
  }
}

/** What the server read to decide a dispatch, with what the dispatch transaction fences. */
type AgentDispatchContext = {
  /** Facts the decision is made from. */
  facts: AgentDispatchFacts
  /** Repositories linked to the Work Item's Team and Project, by name. */
  links: GitHubRepositoryLinkRecord[]
  /** Team Agent settings as read. */
  settings: ResolvedAgentSettings
  /** Policy of the Work Item's Project as read; undefined for a Work Item outside any Project. */
  policy?: ProjectAgentPolicy
  /** Version of the Workspace personal credential policy row as read; undefined when none is stored. */
  credentialPolicyVersion?: number
  /** Origin the workflow exchanges the dispatch at; undefined when `WEB_APP_ORIGINS` names none. */
  webAppOrigin?: string
}

/**
 * Reads the Idempotency-Key a dispatch requires.
 *
 * @param value - Raw header value.
 * @returns The trimmed key.
 * @throws AgentDispatchError `IdempotencyKeyRequired` when it is missing or longer than 256 characters.
 */
export function readAgentDispatchIdempotencyKey(value: string | undefined): string {
  const key = value?.trim()
  if (!key || key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new AgentDispatchError('IdempotencyKeyRequired', 'An Idempotency-Key of 1 to 256 characters is required.')
  }
  return key
}

/**
 * Tells the Web application whether the caller can hand a Work Item to a coding agent on GitHub
 * Actions now, and to which repositories (ADR 0147).
 *
 * @param principal - Viewer of the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns The first reason that blocks a dispatch, if any, and the candidate repositories.
 */
export async function getWebAgentRunDispatchOptions(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
): Promise<AgentRunDispatchOptionsResponse> {
  const { context: permissionContext, detail } = await loadViewableTeamIssue(principal, teamId, workItemId)
  const context = await readAgentDispatchContext(
    principal, teamId, detail.issue, new Date(), await canEditTeamIssue(principal, permissionContext, detail.issue),
  )
  const repositories = context.links.map(toDispatchRepository)
  const blockedReason = decideAgentDispatchBlock(context.facts)
  return blockedReason === undefined
    ? { available: true, repositories }
    : { available: false, blockedReason, repositories }
}

/**
 * Reads a Work Item the caller can view for the dispatch options. A Work Item whose Team or Project
 * the caller cannot view answers as missing, so the options do not reveal that it exists (ADR 0147).
 *
 * @param principal - Viewer of the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns The authorized Work Item.
 * @throws ProjectDataError `TeamIssueNotFound` when it is missing or the caller cannot view it.
 */
async function loadViewableTeamIssue(principal: WorkspacePrincipal, teamId: string, workItemId: string) {
  try {
    return await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'viewer')
  } catch (error) {
    // A Team the caller cannot see answers like a missing one: the same 404 for both.
    if (error instanceof ProjectDataError && (error.code === 'ProjectAccessDenied' || error.code === 'TeamNotFound')) {
      throw new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
    }
    throw error
  }
}

/**
 * Hands a Work Item to a coding agent on GitHub Actions: records the dispatch and the claim that
 * keeps a second one from starting, then sends `repository_dispatch` to the chosen repository
 * (ADR 0147). A request resent with the same Idempotency-Key returns the recorded dispatch without
 * sending the event again.
 *
 * @param principal - Assignee of the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param body - Untrusted request body.
 * @param idempotencyKey - Validated Idempotency-Key.
 * @param auditContext - Audit context of the request, keyed by the same Idempotency-Key.
 * @param sendBefore - Latest time the POST to GitHub may start (see {@link decideAgentDispatchSendBefore}).
 * @returns The dispatch and the repository's GitHub Actions page.
 */
export async function createWebAgentRunDispatch(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  body: unknown,
  idempotencyKey: string,
  auditContext: MutationAuditContext,
  sendBefore: Date,
): Promise<CreateAgentRunDispatchResponse> {
  requireWorkspaceBusinessWrite(principal)
  const { context: permissionContext, detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'member')
  const request = readCreateDispatchRequest(body)
  const requested = toRequestedAgentDispatch(request)
  const store = workItemDependencies.agentRuns
  const dispatchId = deriveAgentDispatchId({
    directoryId: principal.directoryId,
    teamId,
    workItemId,
    memberId: principal.userKey,
    idempotencyKey,
  })
  const recorded = await store.getDispatch(principal.directoryId, teamId, dispatchId)
  if (recorded) {
    return await replayAgentDispatch(recorded, requested, detail.issue.assignedProjectId, sendBefore, auditContext)
  }
  // A key whose dispatch row expired is answered by what it recorded, whatever the Work Item allows now.
  const key = await readIdempotencyKeyUse(
    { directoryId: principal.directoryId, teamId, dispatchId, ...requested },
    auditContext,
  )
  // A concurrent request recorded the row after the reads above; the Work Item may have moved since.
  if (key.state === 'recorded') {
    return await replayAuthorized(principal, teamId, workItemId, key.dispatch, requested, sendBefore, auditContext)
  }

  const now = new Date()
  // The request is already authorized to edit the Work Item.
  const context = await readAgentDispatchContext(principal, teamId, detail.issue, now, true)
  const blockedReason = decideAgentDispatchBlock(context.facts)
  let link: GitHubRepositoryLinkRecord
  try {
    // The assignee chose the Work Item the screen showed; another one created since under the same
    // ID is not handed off, even when it would pass every other check.
    if (!isSameWorkItemGeneration(readWorkItemGeneration(detail.issue), readRequestedGeneration(requested))) {
      throw createAgentDispatchWorkItemChangedError()
    }
    if (blockedReason !== undefined) throw createAgentDispatchBlockedError(blockedReason)
    link = requireDispatchLink(context, request.repositoryId)
  } catch (error) {
    // A concurrent request with the same key may have reserved after the reads above, whatever
    // refuses this one now (its claim, or a setting that changed after it reserved).
    const replayed = await replayConcurrentReservation(
      principal, teamId, workItemId, dispatchId, requested, sendBefore, auditContext,
    )
    if (replayed) return replayed
    // The key may have recorded a request whose answer comes before the current refusal; only a
    // request that can be sent finds out in the reservation, whose audit put fails on a used key.
    if (key.state === 'unreadable') throw key.error
    throw error
  }
  // The decision above already refused a deployment without an origin; this narrows it.
  const origin = context.webAppOrigin
  if (origin === undefined) throw createAgentDispatchBlockedError('web-app-origin-not-configured')
  const dispatch = createAgentDispatch({
    directoryId: principal.directoryId,
    teamId,
    dispatchId,
    workItemId,
    ...(detail.issue.key === undefined ? {} : { workItemKey: detail.issue.key }),
    workItemCreatedAt: detail.issue.createdAt,
    ...(detail.issue.assignedProjectId === undefined ? {} : { workItemProjectId: detail.issue.assignedProjectId }),
    memberId: principal.userKey,
    repositoryId: link.repositoryId,
    installationId: link.installationId,
    repository: link.repository,
    correlationId: auditContext.correlationId,
    now,
  })
  const dispatchItems = store.createDispatchItems(dispatch)
  const auditPut = createAgentDispatchAuditPut(
    auditContext,
    dispatch,
    'dispatched',
    // Recorded before the event is sent; the dispatch is `sending` until GitHub takes it.
    'A hand-off of the Work Item to a coding agent on GitHub Actions was reserved before sending it to GitHub.',
    { projectId: detail.issue.assignedProjectId },
  )
  // The caller's membership, Project access, and Enterprise grants as authorized above.
  const authorizationConditionChecks = withEnterpriseControlFence(principal, [
    ...await createCollaborationCommentAuthorizationConditionChecks(
      principal, permissionContext, teamId, detail.issue.assignedProjectId,
    ),
    ...await createUnassignedWorkItemAccessChecks(principal, permissionContext, teamId, detail.issue.assignedProjectId),
  ])
  // Authentication and the reads above may have used up the time to send. A reservation made now
  // could outlive the invocation before its failure is recorded, so nothing is reserved.
  if (Date.now() >= sendBefore.getTime()) {
    // A concurrent request with the same key may have reserved meanwhile; its answer comes first.
    const replayed = await replayConcurrentReservation(
      principal, teamId, workItemId, dispatchId, requested, sendBefore, auditContext,
    )
    if (replayed) return replayed
    // Nothing is reserved either way; a key that could not be checked keeps that failure.
    if (key.state === 'unreadable') throw key.error
    throw createAgentDispatchOutOfTimeError()
  }
  try {
    await store.commit([
      ...dispatchItems,
      store.createClaimAbsentCheck(principal.directoryId, teamId, workItemId),
      // The decision above holds only while the Team settings, the Project's runtime policy, the
      // Work Item (its assignee, status, and Project), and the link that names the repository are as read.
      ...store.createSettingsRevisionChecks(principal.directoryId, teamId, context.settings),
      ...(context.policy === undefined
        ? []
        : [store.createProjectAgentPolicyRevisionCheck(
            principal.directoryId, teamId, context.policy.projectId, context.policy.revision,
          )]),
      // The creation generation tells a Work Item deleted and created again with the same ID and
      // revision apart from the one the decision read.
      createWorkItemRevisionConditionCheck(
        getTeamIssuesTableName(), principal.directoryId, teamId, workItemId, detail.issue.revision,
        readWorkItemGeneration(detail.issue),
      ),
      createGitHubRepositoryLinkRevisionConditionCheck(
        getPlanningTableName(), principal.directoryId, link.repositoryId, link.revision,
      ),
      // The dispatch ends in a personal API key, so the Workspace must still allow issuing one.
      createPersonalCredentialPolicyConditionCheck(
        getDeveloperPlatformTableName(), principal.directoryId, context.credentialPolicyVersion,
      ),
      ...authorizationConditionChecks,
      ...(auditPut ? [auditPut] : []),
    ], dispatchItems.length)
  } catch (error) {
    if (error instanceof AgentRunError) {
      return await explainDispatchCommitFailure(
        principal, teamId, detail.issue, dispatch, requested, sendBefore, auditContext,
      )
    }
    await requireReservationNotRecorded(dispatch)
    throw error
  }
  const repository = await sendAgentDispatch(dispatch, origin, sendBefore, auditContext)
  return toDispatchResponse(await confirmAgentDispatchSent(dispatch, repository, auditContext))
}

/** What a dispatch request names, in the terms a recorded dispatch keeps: the repository and the Work Item generation. */
type RequestedAgentDispatch = Pick<StoredAgentDispatch, 'repositoryId' | 'workItemCreatedAt' | 'workItemKey'>

/**
 * Reads what a dispatch request names. The Work Item generation is the one the assignee's screen showed.
 *
 * @param request - Validated dispatch request.
 * @returns The repository and the Work Item's creation time and key.
 */
function toRequestedAgentDispatch(request: CreateAgentRunDispatchRequest): RequestedAgentDispatch {
  return {
    repositoryId: request.repositoryId,
    workItemCreatedAt: request.expectedCreatedAt,
    ...(request.expectedKey === null ? {} : { workItemKey: request.expectedKey }),
  }
}

/**
 * Reads the Work Item generation a dispatch request names.
 *
 * @param requested - What the request names.
 * @returns Its creation time and key.
 */
function readRequestedGeneration(requested: RequestedAgentDispatch): WorkItemGeneration {
  return { createdAt: requested.workItemCreatedAt, ...(requested.workItemKey === undefined ? {} : { key: requested.workItemKey }) }
}

/**
 * Tells whether a request resent with a recorded dispatch's Idempotency-Key is the same request:
 * the same repository and the same Work Item generation. A key reused for the Work Item created
 * again under the ID is another request, not a replay.
 *
 * @param dispatch - Recorded dispatch.
 * @param requested - What the resent request names.
 * @returns Whether they match.
 */
function isSameAgentDispatchRequest(dispatch: RequestedAgentDispatch, requested: RequestedAgentDispatch): boolean {
  return dispatch.repositoryId === requested.repositoryId &&
    dispatch.workItemCreatedAt === requested.workItemCreatedAt &&
    dispatch.workItemKey === requested.workItemKey
}

/**
 * Parses the request body into an input error the HTTP adapter maps to 400.
 *
 * @param body - Untrusted request body.
 * @returns The request.
 */
function readCreateDispatchRequest(body: unknown) {
  try {
    return parseCreateAgentRunDispatchRequest(body)
  } catch (error) {
    if (error instanceof TypeError) throw new AgentDispatchError('InvalidAgentDispatch', error.message)
    throw error
  }
}

/**
 * Answers a request resent with an Idempotency-Key that already names a dispatch.
 *
 * @param dispatch - Recorded dispatch.
 * @param requested - Repository and Work Item generation the resent request names.
 * @param projectId - Project of the Work Item now, if any.
 * @param nameReadBefore - Time after which GitHub is no longer asked for the repository's name.
 * @param auditContext - Audit context of the resent request.
 * @returns The recorded dispatch, with the repository's current name while its link still serves
 *   the Work Item and GitHub answers in time, or the recorded name otherwise.
 * @throws AgentDispatchError when the key was used for another repository, or the dispatch failed
 *   or was never confirmed.
 */
async function replayAgentDispatch(
  dispatch: StoredAgentDispatch,
  requested: RequestedAgentDispatch,
  projectId: string | undefined,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<CreateAgentRunDispatchResponse> {
  if (!isSameAgentDispatchRequest(dispatch, requested)) {
    throw new AgentDispatchError('IdempotencyKeyReused', 'The Idempotency-Key was used for a dispatch to another repository or Work Item.')
  }
  if (dispatch.state === 'sending') {
    if (Date.now() - Date.parse(dispatch.createdAt) < SENDING_SETTLE_AFTER_MILLISECONDS) {
      throw new AgentDispatchError('AgentDispatchConflict', 'This dispatch is still being sent. Retry the request in a minute.')
    }
    return await settleUnconfirmedDispatch(dispatch, requested, projectId, nameReadBefore, auditContext)
  }
  if (dispatch.state === 'failed') throw createAgentDispatchFailedError()
  // A replay reads GitHub only while the link still lets the Work Item use the repository; once an
  // administrator removed or moved it, the answer keeps what was recorded.
  if (!await isDispatchLinkCurrent(dispatch, projectId)) return toDispatchResponse(dispatch)
  // The first answer may not have recorded a rename; read the name again without sending anything.
  const repository = await readCurrentRepositoryName(dispatch, nameReadBefore, auditContext)
  return toDispatchResponse(repository === undefined
    ? dispatch
    : await recordDispatchRepository(dispatch, repository, projectId, nameReadBefore, auditContext))
}

/**
 * Answers a replay of a dispatch GitHub never confirmed a minute after it was recorded: the first
 * request stopped before it recorded the outcome, or failed to record it. The dispatch is marked failed, so the workflow cannot exchange it
 * even if GitHub took the event; when the first request confirmed it meanwhile, the replay answers
 * as that request did.
 *
 * @param dispatch - Recorded dispatch in the `sending` state.
 * @param requested - Repository and Work Item generation the resent request names.
 * @param projectId - Project of the Work Item now, if any.
 * @param nameReadBefore - Time after which GitHub is no longer asked for the repository's name.
 * @param auditContext - Audit context of the resent request.
 * @returns The dispatch when the first request confirmed it meanwhile.
 * @throws AgentDispatchError `AgentDispatchFailed` once the dispatch is failed, or a retryable conflict.
 */
async function settleUnconfirmedDispatch(
  dispatch: StoredAgentDispatch,
  requested: RequestedAgentDispatch,
  projectId: string | undefined,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<CreateAgentRunDispatchResponse> {
  const outcome = await recordAgentDispatchFailure(dispatch, auditContext)
  if (outcome === 'recorded') throw createAgentDispatchFailedError()
  if (outcome === 'unrecorded') {
    throw new AgentDispatchError('AgentDispatchConflict', 'The outcome of this dispatch could not be recorded. Retry the request.')
  }
  let current: StoredAgentDispatch | undefined
  try {
    current = await workItemDependencies.agentRuns.getDispatch(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
  } catch {
    throw createAgentDispatchUnsettledError()
  }
  // A later reservation with the same ID is not the outcome of this one: a retry replays it as it is.
  if (!current || current.state === 'sending' || current.createdAt !== dispatch.createdAt) {
    throw new AgentDispatchError('AgentDispatchConflict', 'The outcome of this dispatch could not be recorded. Retry the request.')
  }
  return await replayAgentDispatch(current, requested, projectId, nameReadBefore, auditContext)
}

/**
 * Builds the answer for a dispatch that is failed: GitHub refused it, or the server could not
 * confirm that GitHub took it. A refusal on the first request answers `AgentDispatchGitHubRejected`
 * or `AgentDispatchGitHubUnavailable` instead.
 *
 * @returns The error.
 */
function createAgentDispatchFailedError(): AgentDispatchError {
  return new AgentDispatchError(
    'AgentDispatchFailed',
    'The hand-off of this Work Item could not be confirmed. Send a new request to try again.',
  )
}

/**
 * Reports whether a dispatch's repository is still linked so that the Work Item can use it: to the
 * dispatch's Team without a Project, or to the Work Item's Project, by the same installation.
 *
 * @param dispatch - Recorded dispatch.
 * @param projectId - Project of the Work Item now, if any.
 * @returns Whether the link still serves the Work Item; false when the links cannot be read.
 */
async function isDispatchLinkCurrent(dispatch: StoredAgentDispatch, projectId: string | undefined): Promise<boolean> {
  try {
    const links = await workItemDependencies.githubIntegration.store.listRepositoryLinks(dispatch.directoryId)
    return links.some((link) =>
      link.repositoryId === dispatch.repositoryId &&
      link.installationId === dispatch.installationId &&
      link.teamId === dispatch.teamId &&
      (link.projectId === undefined || link.projectId === projectId)
    )
  } catch {
    return false
  }
}

/**
 * Reads the current name of a dispatch's repository for a replay. A failure, or no answer by the
 * deadline, keeps the recorded name, so the replay still answers before the invocation ends.
 *
 * @param dispatch - Recorded dispatch.
 * @param readBefore - Time after which the read is abandoned.
 * @param auditContext - Audit context of the resent request, for its correlation ID.
 * @returns `owner/repo` now, or undefined when it cannot be read in time.
 */
async function readCurrentRepositoryName(
  dispatch: StoredAgentDispatch,
  readBefore: Date,
  auditContext: MutationAuditContext,
): Promise<string | undefined> {
  const remaining = readBefore.getTime() - Date.now()
  if (remaining <= 0) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const repository = await Promise.race([
      workItemDependencies.githubIntegration.dispatcher.readRepositoryName({
        installationId: dispatch.installationId, repositoryId: dispatch.repositoryId, repository: dispatch.repository,
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining)
      }),
    ])
    return repository ?? undefined
  } catch (error) {
    console.warn('Reading the current name of a dispatched repository failed.', {
      correlationId: auditContext.correlationId,
      dispatchId: dispatch.dispatchId,
      error: error instanceof Error ? error.name : 'unknown',
    })
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Adds the Enterprise CONTROL and OrgUnit fences once, whatever grant authorized the request. The
 * comment fences add them only for some grants; an Enterprise grant removed after the decision must
 * still cancel the dispatch.
 *
 * @param principal - Caller.
 * @param checks - Fences built for the caller.
 * @returns The fences, each row checked once.
 */
function withEnterpriseControlFence(
  principal: WorkspacePrincipal,
  checks: readonly AgentRunTransactItem[],
): AgentRunTransactItem[] {
  if (principal.enterprisePermissions === undefined) return [...checks]
  /**
   * Names the row a condition check reads.
   *
   * @param item - Transaction item.
   * @returns Table and key of the checked row.
   */
  const keyOf = (item: AgentRunTransactItem) => JSON.stringify([item.ConditionCheck?.TableName, item.ConditionCheck?.Key])
  const seen = new Set(checks.map(keyOf))
  return [...checks, ...createEnterpriseAuthorizationConditionChecks(principal).filter((item) => !seen.has(keyOf(item)))]
}

/**
 * Fences the Project grant that let the caller edit a Work Item outside any Project. Such a Work
 * Item is editable through any Project of the Team, and the shared comment fences check none, so a
 * membership removed, or a Project archived or moved, after the authorization above would
 * otherwise still let the dispatch commit.
 *
 * @param principal - Caller.
 * @param context - Team authorization the request was granted with.
 * @param teamId - Team that owns the Work Item.
 * @param projectId - Project of the Work Item, if any.
 * @returns Checks that the granting Project is still active in the Team and, for a membership, that
 *   the caller's member row still grants `member`; none when the Work Item has a Project, or the
 *   grant is a system or Team one that other fences cover.
 * @throws ProjectDataError 403 when no active Project of the Team grants the access any more.
 */
async function createUnassignedWorkItemAccessChecks(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  teamId: string,
  projectId: string | undefined,
): Promise<AgentRunTransactItem[]> {
  if (projectId !== undefined || principal.isSystemAdmin || context.directTeamGrant === true) return []
  const projectDirectory = workspaceDependencies.projectDirectory
  if (!projectDirectory.createProjectAccessConditionCheck || !projectDirectory.createActiveReferenceConditionChecks) {
    throw new ProjectDataError(503, 'ProjectAccessUnavailable', 'Project access fencing is unavailable. Retry the request.')
  }
  for (const access of context.projectAccesses ?? []) {
    if (!projectAccessAllows(access, 'member')) continue
    const memberCheck = await projectDirectory.createProjectAccessConditionCheck(
      principal.directoryId, access.projectId, principal.userKey, 'member',
    )
    // Without a member row only an Enterprise role on the Project, which the CONTROL fence covers, grants it.
    if (!memberCheck && !hasEnterpriseProjectMemberGrant(principal, teamId, access.projectId)) continue
    let projectChecks: AgentRunTransactItem[]
    try {
      projectChecks = await projectDirectory.createActiveReferenceConditionChecks(
        principal.directoryId, teamId, access.projectId,
      )
    } catch (error) {
      if (error instanceof ProjectDataError && error.code === 'ProjectNotFound') continue
      throw error
    }
    // The first check is the Team's, which the comment fences already hold.
    return [...(memberCheck ? [memberCheck] : []), ...projectChecks.slice(1)]
  }
  throw new ProjectDataError(403, 'ProjectAccessDenied', 'The caller can no longer edit the Work Item.')
}

/**
 * Reports whether an Enterprise role, not a membership, grants the caller `member` on a Project.
 *
 * @param principal - Caller.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns Whether an Enterprise Project grant applies.
 */
function hasEnterpriseProjectMemberGrant(principal: WorkspacePrincipal, teamId: string, projectId: string): boolean {
  return (principal.enterpriseProjectAccesses ?? []).some((access) =>
    access.projectId === projectId && projectAccessAppliesToTeam(access, teamId) && projectAccessAllows(access, 'member')
  )
}

/**
 * Reports whether an authorization failure refuses access, as opposed to failing to decide.
 *
 * @param error - Thrown value.
 * @returns Whether the caller lacks access.
 */
function isAccessRefusal(error: unknown): boolean {
  return (error instanceof ProjectDataError || error instanceof WorkspaceAccessError) &&
    (error.status === 403 || error.status === 404)
}

/**
 * Finds the link that lets the Work Item be dispatched to a repository.
 *
 * @param context - What the decision read.
 * @param repositoryId - Repository the request names.
 * @returns The link of that repository among the candidates.
 * @throws AgentDispatchError `AgentDispatchRepositoryNotLinked` when no candidate link names it.
 */
function requireDispatchLink(context: AgentDispatchContext, repositoryId: string): GitHubRepositoryLinkRecord {
  const link = context.links.find((candidate) => candidate.repositoryId === repositoryId)
  if (!link) {
    throw new AgentDispatchError(
      'AgentDispatchRepositoryNotLinked',
      "The repository is not linked to the Work Item's Team and Project.",
    )
  }
  return link
}

/**
 * Reads the name of the Developer Platform table, which holds the personal credential policy.
 *
 * @returns The table name.
 */
function getDeveloperPlatformTableName(): string {
  return loadServerConfig().environment.DEVELOPER_PLATFORM_TABLE_NAME?.trim() || 'mukuroji-developer-platform-local'
}

/**
 * Reads the name of the Planning table, which holds the repository links (ADR 0079).
 *
 * @returns The table name.
 */
function getPlanningTableName(): string {
  return loadServerConfig().environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local'
}

/**
 * Checks, after the reservation failed without an answer, that it was not written anyway. A row
 * that exists may be this request's or a concurrent one's with the same key; sending it now could
 * send a second event, so the caller is asked to resend the same key, which settles it.
 *
 * @param dispatch - Dispatch whose reservation failed.
 * @throws AgentDispatchError retryable `AgentDispatchConflict` when the reservation was written, or
 *   when that cannot be read.
 */
async function requireReservationNotRecorded(dispatch: StoredAgentDispatch): Promise<void> {
  let recorded: StoredAgentDispatch | undefined
  try {
    recorded = await workItemDependencies.agentRuns.getDispatch(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
  } catch {
    throw createAgentDispatchUnsettledError()
  }
  if (recorded) throw createAgentDispatchUnsettledError()
}

/**
 * Explains a dispatch transaction that did not commit: a concurrent request with the same key
 * recorded it, something the decision read changed, or the write raced another one.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param issue - Work Item as read for the decision; it is read and authorized again.
 * @param dispatch - Dispatch that was not recorded.
 * @param requested - Repository and Work Item generation the request names.
 * @param nameReadBefore - Time after which a replay no longer asks GitHub for the repository's name.
 * @param auditContext - Audit context of the request.
 * @returns The dispatch a concurrent request with the same key recorded.
 * @throws AgentDispatchError `IdempotencyKeyReused` when the key already recorded another request,
 *   the reason that now blocks the dispatch,
 *   `AgentDispatchRepositoryNotLinked` when the repository's link no longer serves the Work Item,
 *   or a retryable conflict.
 */
async function explainDispatchCommitFailure(
  principal: WorkspacePrincipal,
  teamId: string,
  issue: TeamIssueResponseItem,
  dispatch: StoredAgentDispatch,
  requested: RequestedAgentDispatch,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<CreateAgentRunDispatchResponse> {
  const store = workItemDependencies.agentRuns
  // The fences may have refused the reservation because the caller lost access to the Work Item;
  // even a concurrent reservation with the same key is answered only while the caller keeps it.
  const { detail } = await loadAuthorizedTeamIssue(principal, teamId, issue.id, 'member')
  const projectId = detail.issue.assignedProjectId
  let recorded: StoredAgentDispatch | undefined
  try {
    recorded = await store.getDispatch(principal.directoryId, teamId, dispatch.dispatchId)
  } catch {
    // The reservation may have been written by a concurrent request with the same key.
    throw createAgentDispatchUnsettledError()
  }
  if (recorded) return await replayAgentDispatch(recorded, requested, projectId, nameReadBefore, auditContext)
  const key = await readIdempotencyKeyUse(dispatch, auditContext)
  if (key.state === 'recorded') {
    return await replayAgentDispatch(key.dispatch, requested, projectId, nameReadBefore, auditContext)
  }
  // The key may have recorded a request this one cannot tell apart from a failed write.
  if (key.state === 'unreadable') throw createAgentDispatchUnsettledError()
  const context = await readAgentDispatchContext(principal, teamId, detail.issue, new Date(), true)
  const blockedReason = decideAgentDispatchBlock(context.facts)
  try {
    if (blockedReason !== undefined) throw createAgentDispatchBlockedError(blockedReason)
    requireDispatchLink(context, requested.repositoryId)
  } catch (error) {
    const replayed = await replayConcurrentReservation(
      principal, teamId, issue.id, dispatch.dispatchId, requested, nameReadBefore, auditContext,
    )
    if (replayed) return replayed
    throw error
  }
  throw new AgentDispatchError('AgentDispatchConflict', 'The Work Item changed during the request. Retry the dispatch.')
}

/**
 * Answers, before refusing a request, a reservation a concurrent request with the same key made
 * after this one read none. The Work Item is read and authorized again first, so the replay uses
 * the caller's access and the Work Item's Project as they are now.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param dispatchId - Dispatch ID the key names.
 * @param requested - Repository and Work Item generation the request names.
 * @param nameReadBefore - Time after which the replay no longer asks GitHub for the repository's name.
 * @param auditContext - Audit context of the request.
 * @returns The replay, or undefined when no reservation was recorded.
 * @throws AgentDispatchError retryable `AgentDispatchConflict` when the row cannot be read, or the
 *   authorization error when the caller can no longer edit the Work Item.
 */
async function replayConcurrentReservation(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  dispatchId: string,
  requested: RequestedAgentDispatch,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<CreateAgentRunDispatchResponse | undefined> {
  const concurrent = await readDispatchOrConflict(principal.directoryId, teamId, dispatchId)
  if (!concurrent) return undefined
  return await replayAuthorized(principal, teamId, workItemId, concurrent, requested, nameReadBefore, auditContext)
}

/**
 * Replays a dispatch a concurrent request with the same key recorded after this one authorized the
 * Work Item. The Work Item is read and authorized again first, so the replay uses the caller's
 * access and the Work Item's Project as they are now.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param dispatch - Dispatch the concurrent request recorded.
 * @param requested - Repository and Work Item generation the request names.
 * @param nameReadBefore - Time after which the replay no longer asks GitHub for the repository's name.
 * @param auditContext - Audit context of the request.
 * @returns The replay.
 * @throws The authorization error when the caller can no longer edit the Work Item.
 */
async function replayAuthorized(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
  dispatch: StoredAgentDispatch,
  requested: RequestedAgentDispatch,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<CreateAgentRunDispatchResponse> {
  const { detail } = await loadAuthorizedTeamIssue(principal, teamId, workItemId, 'member')
  return await replayAgentDispatch(dispatch, requested, detail.issue.assignedProjectId, nameReadBefore, auditContext)
}

/** What the audit trail says about an Idempotency-Key of a dispatch. */
type IdempotencyKeyUse =
  | {
    /** The key recorded no dispatch. */
    state: 'unused'
  }
  | {
    /** A concurrent request with the same key recorded this dispatch; answer it as a replay. */
    state: 'recorded'
    /** The dispatch row as read. */
    dispatch: StoredAgentDispatch
  }
  | {
    /** The audit event could not be read. */
    state: 'unreadable'
    /** The read failure. */
    error: unknown
  }

/**
 * Refuses a key the caller already used for another request. The dispatch's audit event ID comes
 * from the caller and the Idempotency-Key alone, so when that event exists for another entity (a
 * dispatch of another Work Item, or another mutation) the transaction failed on it, and retrying
 * with the same key can never succeed. A failure to read the event is returned, not thrown: the
 * reservation's conditional audit put still refuses a used key.
 *
 * @param dispatch - Dispatch the request would record: its Workspace, Team, ID, and repository.
 * @param auditContext - Audit context of the request.
 * @returns `recorded` with the dispatch row when a concurrent request with the same key recorded it
 *   after this one read none, `unused`, or `unreadable` when the event could not be read.
 * @throws AgentDispatchError `IdempotencyKeyReused` when the key recorded another request (another
 *   Work Item or repository), `IdempotencyKeyExpired` when it recorded this one and its dispatch
 *   row has expired, or a retryable `AgentDispatchConflict` when the row cannot be read.
 */
async function readIdempotencyKeyUse(
  dispatch: Pick<StoredAgentDispatch, 'directoryId' | 'teamId' | 'dispatchId'> & RequestedAgentDispatch,
  auditContext: MutationAuditContext,
): Promise<IdempotencyKeyUse> {
  if (getConfiguredAuditTableName() === undefined) return { state: 'unused' }
  const entity: {
    /** Audit entity type of a dispatch. */
    type: AuditEventEntityType
    /** Audit entity ID of this dispatch. */
    id: string
  } = {
    type: 'agent-dispatch',
    id: createAgentDispatchAuditEntityId(dispatch),
  }
  let event: Awaited<ReturnType<typeof workspaceDependencies.auditEvents.getEvent>>
  try {
    event = await workspaceDependencies.auditEvents.getEvent(
      dispatch.directoryId,
      createAuditEventId(auditContext, 'agent-run.dispatched', entity),
    )
  } catch (error) {
    return { state: 'unreadable', error }
  }
  if (event === undefined) return { state: 'unused' }
  // The dispatch ID comes from the Work Item ID and the key, not the repository or the Work Item's
  // generation, so the event's repository and generation tell whether the expired dispatch was the same request.
  if (
    event.entity.id !== entity.id ||
    !isSameAgentDispatchRequest(readRecordedAgentDispatchRequest(event.metadata), dispatch)
  ) {
    throw new AgentDispatchError('IdempotencyKeyReused', 'The Idempotency-Key was used for another request.')
  }
  // A concurrent request with the same key may have recorded the row and the event together after
  // this one read no row; answer it as a replay then.
  const recorded = await readDispatchOrConflict(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
  if (recorded) return { state: 'recorded', dispatch: recorded }
  // The audit event outlives the dispatch row, which expires a day after it was recorded, so the
  // same request can neither be replayed nor recorded again under this key.
  throw new AgentDispatchError(
    'IdempotencyKeyExpired',
    'The dispatch recorded under this Idempotency-Key has expired. Send a new request to try again.',
  )
}

/**
 * Reads what a dispatch's audit event recorded the request named.
 *
 * @param metadata - Metadata of the `agent-run.dispatched` event.
 * @returns The repository and Work Item generation; a field the event lacks reads as an empty string,
 *   which matches no request.
 */
function readRecordedAgentDispatchRequest(metadata: Readonly<Record<string, unknown>> | undefined): RequestedAgentDispatch {
  /** Reads one string field of the metadata. */
  const text = (name: string) => {
    const value = metadata?.[name]
    return typeof value === 'string' ? value : undefined
  }
  const workItemKey = text('workItemKey')
  return {
    repositoryId: text('repositoryId') ?? '',
    workItemCreatedAt: text('workItemCreatedAt') ?? '',
    ...(workItemKey === undefined ? {} : { workItemKey }),
  }
}

/**
 * Reads a dispatch row that a concurrent request with the same key may have recorded.
 *
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param dispatchId - Dispatch ID.
 * @returns The dispatch, or undefined when there is none.
 * @throws AgentDispatchError retryable `AgentDispatchConflict` when the row cannot be read.
 */
async function readDispatchOrConflict(
  directoryId: string,
  teamId: string,
  dispatchId: string,
): Promise<StoredAgentDispatch | undefined> {
  try {
    return await workItemDependencies.agentRuns.getDispatch(directoryId, teamId, dispatchId)
  } catch {
    throw createAgentDispatchUnsettledError()
  }
}

/**
 * Names a dispatch in the audit trail.
 *
 * @param dispatch - Dispatch.
 * @returns Audit entity ID of the dispatch.
 */
function createAgentDispatchAuditEntityId(dispatch: Pick<StoredAgentDispatch, 'teamId' | 'dispatchId'>): string {
  return `team/${dispatch.teamId}/agent-dispatch/${dispatch.dispatchId}`
}

/**
 * Sends the `repository_dispatch` of a recorded dispatch. When GitHub does not take it, the
 * dispatch is marked failed and its claim released, so the Work Item can be dispatched again and
 * the workflow, if it starts anyway, cannot exchange it.
 *
 * @param dispatch - Recorded dispatch.
 * @param origin - Web application origin the workflow exchanges the dispatch at.
 * @param sendBefore - Latest time the POST may start, so the outcome can still be recorded.
 * @param auditContext - Audit context of the request.
 * @returns `owner/repo` the event went to, which differs from the recorded name after a rename.
 * @throws AgentDispatchError when GitHub did not take the event: `AgentDispatchFailed` when the
 *   request ran out of time to send it, the GitHub error otherwise, or a retryable
 *   `AgentDispatchConflict` when the failure could not be recorded and the claim stays.
 */
async function sendAgentDispatch(
  dispatch: StoredAgentDispatch,
  origin: string,
  sendBefore: Date,
  auditContext: MutationAuditContext,
): Promise<string> {
  try {
    // The payload names the dispatch only; the credential is exchanged for it later (ADR 0147).
    return await workItemDependencies.githubIntegration.dispatcher.dispatchRepositoryEvent(
      { installationId: dispatch.installationId, repositoryId: dispatch.repositoryId, repository: dispatch.repository },
      AGENT_DISPATCH_EVENT_TYPE,
      {
        origin,
        teamId: dispatch.teamId,
        workItemId: dispatch.workItemId,
        ...(dispatch.workItemKey === undefined ? {} : { workItemKey: dispatch.workItemKey }),
        dispatchId: dispatch.dispatchId,
      },
      { sendBefore },
    )
  } catch (error) {
    // The claim stays until the failure is recorded: then only the same key can settle it.
    if (await recordAgentDispatchFailure(dispatch, auditContext) === 'unrecorded') {
      throw createAgentDispatchUnsettledError()
    }
    if (error instanceof GitHubIntegrationError && error.code === 'GitHubDispatchNotSent') {
      throw createAgentDispatchNotSentError(error)
    }
    throw toDispatchSendError(error)
  }
}

/**
 * Marks a dispatch GitHub took as `dispatched`, the only state the workflow can exchange, with the
 * name the event went to. Until then a replay or the workflow sees `sending`: the replay marks it
 * failed and the exchange refuses it, so a dispatch is never answered as sent, nor usable, unless
 * this write succeeds.
 *
 * @param dispatch - Dispatch as recorded.
 * @param repository - `owner/repo` the event went to.
 * @param auditContext - Audit context of the request.
 * @returns The dispatch as confirmed.
 * @throws AgentDispatchError `AgentDispatchFailed` when a replay marked the dispatch failed first,
 *   or the confirmation could not be written; the workflow then cannot exchange it. A retryable
 *   `AgentDispatchConflict` when neither the confirmation nor the failure could be recorded and the
 *   row cannot show which happened.
 */
async function confirmAgentDispatchSent(
  dispatch: StoredAgentDispatch,
  repository: string,
  auditContext: MutationAuditContext,
): Promise<StoredAgentDispatch> {
  const store = workItemDependencies.agentRuns
  const sentItems = store.createDispatchSentItems(dispatch, repository)
  const auditPut = createAgentDispatchAuditPut(
    // Dated when GitHub answered, not when the request began, so the trail shows when it was taken.
    { ...deriveDispatchOutcomeAuditContext(auditContext, dispatch), occurredAt: new Date().toISOString() },
    { ...dispatch, state: 'dispatched', repository },
    'dispatch-confirmed',
    'GitHub took the hand-off of the Work Item to a coding agent on GitHub Actions.',
    undefined,
    DISPATCH_CONFIRMATION_AUDIT_SEQUENCE,
  )
  // Only the state update decides `agent_run_not_active`; the audit event is written with it.
  const items = [...sentItems, ...(auditPut ? [auditPut] : [])]
  for (let attempt = 1; attempt <= DISPATCH_OUTCOME_RECORD_ATTEMPTS; attempt += 1) {
    try {
      await store.commit(items, sentItems.length)
      return { ...dispatch, state: 'dispatched', repository }
    } catch (error) {
      console.error('Confirming a sent agent dispatch failed.', {
        correlationId: auditContext.correlationId,
        dispatchId: dispatch.dispatchId,
        attempt,
        error: error instanceof Error ? error.name : 'unknown',
      })
      // A replay of the same request marked it failed while this one was sending.
      if (error instanceof AgentRunError && error.reason === 'agent_run_not_active') break
    }
  }
  // Release the claim when the dispatch is still `sending`; otherwise a replay settled it, or an
  // attempt whose answer was lost confirmed it.
  const outcome = await recordAgentDispatchFailure(dispatch, auditContext)
  if (outcome === 'recorded') throw createAgentDispatchFailedError()
  // A confirmation whose answer was lost may have been written; read the row before calling it failed.
  let current: StoredAgentDispatch | undefined
  try {
    current = await store.getDispatch(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
  } catch (error) {
    console.error('Reading an unconfirmed agent dispatch failed.', {
      correlationId: auditContext.correlationId,
      dispatchId: dispatch.dispatchId,
      error: error instanceof Error ? error.name : 'unknown',
    })
    throw createAgentDispatchUnsettledError()
  }
  // Only this reservation's own confirmation counts; a later one with the same ID is another request's.
  const ours = current?.createdAt === dispatch.createdAt ? current : undefined
  if (ours && (ours.state === 'dispatched' || ours.state === 'exchanged')) return ours
  if (outcome === 'unrecorded' && ours?.state === 'sending') throw createAgentDispatchUnsettledError()
  throw createAgentDispatchFailedError()
}

/**
 * Explains a reserved dispatch the request ran out of time to send, once it is recorded as failed.
 * Unlike the refusal before the reservation, the key now names a failed dispatch.
 *
 * @param cause - Gateway refusal to start the POST.
 * @returns `AgentDispatchFailed`, which asks for a new Idempotency-Key.
 */
function createAgentDispatchNotSentError(cause: unknown): AgentDispatchError {
  return new AgentDispatchError(
    'AgentDispatchFailed',
    'The request ran out of time before the dispatch was sent to GitHub. Nothing was sent; send a new request to try again.',
    { cause },
  )
}

/**
 * Refuses a dispatch the request has no time left to send, before anything is reserved, so the
 * same Idempotency-Key can be sent again at once.
 *
 * @returns Retryable `AgentDispatchGitHubUnavailable` error the HTTP adapter maps to 503.
 */
function createAgentDispatchOutOfTimeError(): AgentDispatchError {
  return new AgentDispatchError(
    'AgentDispatchGitHubUnavailable',
    'The request ran out of time before the dispatch could be sent. Nothing was sent; try again.',
  )
}

/**
 * Answers a dispatch whose outcome neither this request nor a read could settle: it may have been
 * confirmed, so it is not called failed, and a replay with the same key settles it.
 *
 * @returns The error.
 */
function createAgentDispatchUnsettledError(): AgentDispatchError {
  return new AgentDispatchError(
    'AgentDispatchConflict',
    'The outcome of this dispatch is not recorded yet. Retry the request with the same Idempotency-Key in a minute.',
  )
}

/**
 * Records the current name of a replayed dispatch's repository when it was renamed, so the response
 * and later replays point at the repository whose workflow started. Each write holds only while the
 * row keeps the name it was based on: when a concurrent replay recorded another name first, the row
 * and GitHub's current name are read again and the write retried, up to three times, so neither an
 * older observation overwrites a newer one nor the answer names a name older than GitHub's. When
 * the row is gone, a later reservation took its ID, the link no longer serves the Work Item, or
 * GitHub does not answer in time, the repair stops and answers with this reservation as last read.
 * Any other failure is logged and answers with the name just read.
 *
 * @param dispatch - Dispatch as read for this replay.
 * @param repository - `owner/repo` GitHub resolves now.
 * @param projectId - Project of the Work Item now, if any.
 * @param nameReadBefore - Time after which GitHub is no longer asked for the name again.
 * @param auditContext - Audit context of the request, for its correlation ID.
 * @returns The dispatch with the name to answer with.
 * @throws AgentDispatchError retryable `AgentDispatchConflict` when a concurrent replay recorded
 *   another name and the row cannot be read again.
 */
async function recordDispatchRepository(
  dispatch: StoredAgentDispatch,
  repository: string,
  projectId: string | undefined,
  nameReadBefore: Date,
  auditContext: MutationAuditContext,
): Promise<StoredAgentDispatch> {
  const store = workItemDependencies.agentRuns
  let current = dispatch
  let name = repository
  for (let attempt = 1; attempt <= DISPATCH_OUTCOME_RECORD_ATTEMPTS; attempt += 1) {
    if (name === current.repository) return current
    const items = store.createDispatchRepositoryItems(current, name)
    try {
      await store.commit(items, items.length)
      return { ...current, repository: name }
    } catch (error) {
      console.error('Recording the renamed repository of an agent dispatch failed.', {
        correlationId: auditContext.correlationId,
        dispatchId: dispatch.dispatchId,
        attempt,
        error: error instanceof Error ? error.name : 'unknown',
      })
      if (!(error instanceof AgentRunError && error.reason === 'agent_run_not_active')) break
    }
    // A concurrent replay recorded another name: start again from the row and GitHub as they are now.
    let recorded: StoredAgentDispatch | undefined
    try {
      recorded = await store.getDispatch(dispatch.directoryId, dispatch.teamId, dispatch.dispatchId)
    } catch {
      // Another replay recorded a name this one cannot read: answering an older one would point at
      // a repository GitHub may no longer know by that name.
      throw new AgentDispatchError(
        'AgentDispatchConflict',
        'The repository of this dispatch was renamed meanwhile. Retry the request with the same Idempotency-Key.',
      )
    }
    // The row is gone or a later reservation took its ID: answer with this reservation as last read.
    if (!recorded || recorded.createdAt !== dispatch.createdAt) return current
    current = recorded
    // An administrator may have removed or moved the link meanwhile: GitHub is read only while it serves.
    if (!await isDispatchLinkCurrent(current, projectId)) return current
    const now = await readCurrentRepositoryName(current, nameReadBefore, auditContext)
    if (now === undefined) return current
    name = now
  }
  return { ...current, repository: name }
}

/**
 * Marks a `sending` dispatch failed and releases its claim. A failure to record it is logged and
 * does not replace the GitHub failure: the dispatch stays `sending`, which the workflow cannot
 * exchange and a replay marks failed, and the claim expires on its own.
 *
 * @param dispatch - Dispatch GitHub did not take, or that was never confirmed.
 * @param auditContext - Audit context of the request.
 * @returns `recorded`, `settled` when the dispatch was no longer `sending`, or `unrecorded`.
 */
async function recordAgentDispatchFailure(
  dispatch: StoredAgentDispatch,
  auditContext: MutationAuditContext,
): Promise<'recorded' | 'settled' | 'unrecorded'> {
  const store = workItemDependencies.agentRuns
  const auditPut = createAgentDispatchAuditPut(
    // Dated when the failure is recorded, after the reservation.
    { ...deriveDispatchOutcomeAuditContext(auditContext, dispatch), occurredAt: new Date().toISOString() },
    { ...dispatch, state: 'failed' },
    'dispatch-failed',
    'The hand-off of the Work Item to a coding agent could not be confirmed.',
    undefined,
    DISPATCH_FAILURE_AUDIT_SEQUENCE,
  )
  // A dispatch left `sending` keeps its claim until it expires, so a transient write failure is retried.
  for (let attempt = 1; attempt <= DISPATCH_OUTCOME_RECORD_ATTEMPTS; attempt += 1) {
    try {
      // After the claim expired another dispatch may hold it, or it may be gone; leave it then.
      const claim = await store.getDispatchClaim(dispatch.directoryId, dispatch.teamId, dispatch.workItemId)
      const items = store.createDispatchFailureItems(
        dispatch,
        claim?.dispatchId === dispatch.dispatchId && claim.expiresAt === dispatch.exchangeDeadline,
      )
      // Only the state update decides `settled`; a claim that changed since the read is retried.
      await store.commit([...items, ...(auditPut ? [auditPut] : [])], 1)
      return 'recorded'
    } catch (error) {
      console.error('Recording a failed agent dispatch failed.', {
        correlationId: auditContext.correlationId,
        dispatchId: dispatch.dispatchId,
        attempt,
        error: error instanceof Error ? error.name : 'unknown',
      })
      // The dispatch is no longer `sending`: an earlier attempt or another request recorded its outcome.
      if (error instanceof AgentRunError && error.reason === 'agent_run_not_active') return 'settled'
    }
  }
  return 'unrecorded'
}

/**
 * Maps a failed send to the error the caller sees.
 *
 * @param error - Failure of the send.
 * @returns The dispatch error.
 */
function toDispatchSendError(error: unknown): AgentDispatchError {
  if (error instanceof GitHubIntegrationError) {
    if (error.category === 'not-configured') return createAgentDispatchBlockedError('github-app-not-configured')
    if (!error.retryable) {
      return new AgentDispatchError(
        'AgentDispatchGitHubRejected',
        'GitHub refused the dispatch. Check that the GitHub App can read the repository and write its contents.',
        { cause: error },
      )
    }
  }
  return new AgentDispatchError(
    'AgentDispatchGitHubUnavailable',
    'GitHub could not be reached. Try again in a moment.',
    { cause: error },
  )
}

/**
 * Reads everything that decides whether the caller can dispatch the Work Item now.
 *
 * @param principal - Caller.
 * @param teamId - Team ID.
 * @param issue - Work Item as read with the caller's access.
 * @param now - Read time.
 * @param callerCanEdit - Whether the caller may edit the Work Item, as a dispatch requires.
 * @returns Facts, candidate links, and what the dispatch transaction fences.
 */
async function readAgentDispatchContext(
  principal: WorkspacePrincipal,
  teamId: string,
  issue: TeamIssueResponseItem,
  now: Date,
  callerCanEdit: boolean,
): Promise<AgentDispatchContext> {
  const store = workItemDependencies.agentRuns
  const integration = workItemDependencies.githubIntegration
  const projectId = issue.assignedProjectId
  // The workflow exchanges the dispatch at this origin; without one the agent could never start.
  const webAppOrigin = loadServerConfig().webAppOrigins[0]
  const [appConfigured, links, settings, policy, claim, dispatchClaim, credentialPolicy] = await Promise.all([
    isGitHubAppConfiguredFor(principal.directoryId),
    integration.store.listRepositoryLinks(principal.directoryId),
    store.getSettings(principal.directoryId, teamId),
    projectId === undefined ? undefined : store.getProjectAgentPolicy(principal.directoryId, teamId, projectId),
    store.getClaim(principal.directoryId, teamId, issue.id),
    store.getDispatchClaim(principal.directoryId, teamId, issue.id),
    developerPlatformDependencies.apiKeys.readPersonalCredentialPolicySnapshot(principal.directoryId),
  ])
  // A link without a Project serves every Project of its Team; a Project link serves that Project only.
  const candidates = links
    .filter((link) => link.teamId === teamId && (link.projectId === undefined || link.projectId === projectId))
    .sort((left, right) => left.repository.localeCompare(right.repository))
  return {
    facts: {
      appConfigured,
      webAppOriginConfigured: webAppOrigin !== undefined,
      repositoryCount: candidates.length,
      callerIsAssignee: issue.assigneeUserId === principal.userKey,
      callerCanEdit,
      canIssuePersonalCredentials: decidePersonalCredentialIssuance(
        resolvePersonalCredentialEligibility(principal),
        credentialPolicy.policy,
      ).canIssue,
      acceptingNewRuns: settings.acceptNewRuns,
      runtimeAllowed: policy === undefined || isProjectAgentRuntimeAllowed(policy, AGENT_DISPATCH_RUNTIME),
      activeRun: claim !== undefined,
      // An archived Work Item is out of the plan; its revision fences an archive that races the dispatch.
      // External text nobody checked is not ready while the Team requires a check, as start_task
      // would refuse it (ADR 0148); the revision also fences a check that races the dispatch.
      ready: issue.archivedAt === undefined && isWorkItemReadyForAgentRun({
        statusCategory: issue.statusCategory,
        ...(issue.workflowStatusId === undefined ? {} : { workflowStatusId: issue.workflowStatusId }),
        hasAcceptanceCriteria: hasWorkItemAcceptanceCriteria(issue, settings.acceptanceCriteriaFieldId),
      }, settings) && !(settings.requireOriginReview && isWorkItemOriginUnreviewed(issue.origin)),
      dispatchPending: isAgentDispatchPending(dispatchClaim, now),
    },
    links: candidates,
    settings,
    ...(policy === undefined ? {} : { policy }),
    ...(credentialPolicy.version === undefined ? {} : { credentialPolicyVersion: credentialPolicy.version }),
    ...(webAppOrigin === undefined ? {} : { webAppOrigin }),
  }
}

/**
 * Reports whether the caller may edit a Work Item it can read, with the checks a dispatch request
 * passes. The options are read on a `work-items.read` route, where an Enterprise caller's Project
 * roles come from that permission, so the `member` role the dispatch requires is evaluated here
 * from `work-items.write`, as the dispatch route derives it: at the Work Item's Project, or, for a
 * Work Item outside any Project, from `teams.write` on the Team or `work-items.write` on one of the
 * Team's Projects.
 *
 * @param principal - Caller.
 * @param permissionContext - Caller's permission context on the Team, as read with the Work Item.
 * @param issue - Work Item as read.
 * @returns Whether the edit authorization passes.
 */
async function canEditTeamIssue(
  principal: WorkspacePrincipal,
  permissionContext: TeamPermissionContext,
  issue: TeamIssueResponseItem,
): Promise<boolean> {
  const teamId = permissionContext.team.id
  if (principal.enterprisePermissions !== undefined && !principal.isSystemAdmin) {
    if (principal.workspaceRole === 'guest') return false
    /**
     * Reports whether the caller holds `work-items.write` at one of the Team's Projects.
     *
     * @param projectId - Project ID.
     * @returns Whether the grant applies there.
     */
    const canWriteAt = (projectId: string) => hasEnterprisePermissionAtResource(principal, 'work-items.write', {
      workspaceId: principal.directoryId, kind: 'project', targetId: projectId, parentTeamId: teamId,
    })
    const projectId = issue.assignedProjectId
    if (projectId !== undefined) return canWriteAt(projectId)
    return hasEnterprisePermissionAtResource(principal, 'teams.write', {
      workspaceId: principal.directoryId, kind: 'team', targetId: teamId,
    }) || permissionContext.team.projects.some((project) => canWriteAt(project.id))
  }
  try {
    requireWorkspaceBusinessWrite(principal)
    await loadAuthorizedTeamIssue(principal, teamId, issue.id, 'member')
    return true
  } catch (error) {
    if (isAccessRefusal(error)) return false
    throw error
  }
}

/**
 * Reports whether this deployment's GitHub App serves the caller's Workspace. A deployment serves
 * one Workspace, and its App is made for that Workspace only.
 *
 * @param directoryId - Caller's Workspace.
 * @returns Whether a dispatch may use the App.
 * @throws AgentDispatchError `AgentDispatchGitHubUnavailable` when the App credentials cannot be read.
 */
async function isGitHubAppConfiguredFor(directoryId: string): Promise<boolean> {
  const integration = workItemDependencies.githubIntegration
  if (integration.workspaceId !== directoryId) return false
  try {
    return await integration.credentials.read() !== null
  } catch (error) {
    if (!(error instanceof GitHubIntegrationError)) throw error
    throw new AgentDispatchError('AgentDispatchGitHubUnavailable', 'The GitHub App credentials could not be read.', {
      cause: error,
    })
  }
}

/**
 * Builds the audit event of a dispatch.
 *
 * @param auditContext - Audit context of the request.
 * @param dispatch - Dispatch after the change.
 * @param action - What happened.
 * @param summary - Human-readable summary.
 * @param projectScope - Work Item Project fenced by the same transaction, or undefined when none is.
 * @param projectScope.projectId - Project the Work Item is assigned to, if any.
 * @param sequence - Audit sequence slot when another event shares the Idempotency-Key.
 * @returns Audit put, or undefined when auditing is not configured.
 */
function createAgentDispatchAuditPut(
  auditContext: MutationAuditContext,
  dispatch: StoredAgentDispatch,
  action: 'dispatched' | 'dispatch-confirmed' | 'dispatch-failed',
  summary: string,
  projectScope: {
    /** Project the Work Item is assigned to, if any. */
    projectId?: string
  } | undefined,
  sequence?: number,
): AgentRunTransactItem | undefined {
  return createMutationAuditEventPut(getConfiguredAuditTableName(), auditContext, {
    directoryId: dispatch.directoryId,
    eventType: `agent-run.${action}`,
    entityType: 'agent-dispatch',
    entityId: createAgentDispatchAuditEntityId(dispatch),
    action,
    ...(sequence === undefined ? {} : { sequence }),
    summary,
    changes: [],
    metadata: {
      adapter: 'agent-run',
      teamId: dispatch.teamId,
      issueId: dispatch.workItemId,
      workItemEntityId: createTeamIssueAuditEntityId(dispatch.teamId, dispatch.workItemId),
      deepLink: createTeamIssueDeepLink(dispatch.teamId, dispatch.workItemId),
      dispatchId: dispatch.dispatchId,
      repository: dispatch.repository,
      // Tell a request resent after the dispatch row expired from one that names another repository
      // or another Work Item created under the same ID.
      repositoryId: dispatch.repositoryId,
      workItemCreatedAt: dispatch.workItemCreatedAt,
      ...(dispatch.workItemKey === undefined ? {} : { workItemKey: dispatch.workItemKey }),
      runtime: AGENT_DISPATCH_RUNTIME,
      state: dispatch.state,
      ...(projectScope === undefined
        ? {}
        : {
            ...(projectScope.projectId === undefined ? {} : { projectId: projectScope.projectId }),
            projectScopeRecorded: true,
          }),
    },
  })
}

/**
 * Projects a linked repository as a dispatch option.
 *
 * @param link - Repository link.
 * @returns The option.
 */
function toDispatchRepository(link: GitHubRepositoryLinkRecord): AgentRunDispatchRepository {
  return { repositoryId: link.repositoryId, repository: link.repository }
}

/**
 * Builds the response of a created or replayed dispatch.
 *
 * @param dispatch - Recorded dispatch.
 * @returns The dispatch and the repository's GitHub Actions page.
 */
function toDispatchResponse(dispatch: StoredAgentDispatch): CreateAgentRunDispatchResponse {
  return {
    dispatch: toAgentRunDispatch(dispatch),
    actionsUrl: `https://github.com/${dispatch.repository}/actions`,
  }
}
