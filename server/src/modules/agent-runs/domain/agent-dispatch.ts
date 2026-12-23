import { createHash } from 'node:crypto'
import {
  AGENT_RUN_DISPATCH_BLOCKED_REASONS,
  type AgentRunDispatch,
  type AgentRunDispatchBlockedReason,
  type AgentRunDispatchExchangeForbiddenReason,
  type AgentRunDispatchState,
  type AgentRunRuntime,
} from '@mukuroji/contracts'

/** Schema version of stored dispatch and dispatch claim rows. */
export const AGENT_DISPATCH_SCHEMA_VERSION = 1

/**
 * Minutes a dispatch holds its Work Item and stays exchangeable for the agent's credential. A
 * workflow that has not started by then is treated as lost, and the Work Item can be dispatched again.
 */
export const AGENT_DISPATCH_PENDING_MINUTES = 30

/** Seconds after creation that DynamoDB TTL removes dispatch and claim rows. */
export const AGENT_DISPATCH_RETENTION_SECONDS = 86_400

/** Runtime of the agent a dispatch starts: Claude Code in GitHub Actions. */
export const AGENT_DISPATCH_RUNTIME = 'claude-code' satisfies AgentRunRuntime

/** `event_type` of the `repository_dispatch` event the workflow listens for. */
export const AGENT_DISPATCH_EVENT_TYPE = 'mukuroji-agent-run'

/** Agent name the exchange hands the agent for its Run. */
export const AGENT_DISPATCH_AGENT_NAME = 'github-actions'

/** Hours the personal API key an exchange issues stays valid. */
export const AGENT_DISPATCH_CREDENTIAL_HOURS = 6

/** One hand-off of a Work Item to a coding agent on GitHub Actions (ADR 0147). */
export type StoredAgentDispatch = {
  /** Workspace ID. */
  directoryId: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Dispatch ID derived from the dispatcher, Work Item, and Idempotency-Key. */
  dispatchId: string
  /** Dispatched Work Item ID. */
  workItemId: string
  /** Work Item key such as `ABC-123`; absent for a Work Item created before keys existed. */
  workItemKey?: string
  /**
   * Creation time of the dispatched Work Item. With the key it names the Work Item's generation
   * (ADR 0149), so the exchange refuses a Work Item deleted and created again under the same ID.
   */
  workItemCreatedAt: string
  /**
   * Project the Work Item belonged to when the dispatch was recorded; absent for a Work Item without
   * one. The repository was chosen among that Project's candidates, so the exchange refuses a Work
   * Item that moved to another Project since.
   */
  workItemProjectId?: string
  /** Member who dispatched the Work Item; its assignee when the dispatch was recorded. */
  memberId: string
  /** GitHub's numeric repository ID, as a decimal string. */
  repositoryId: string
  /** GitHub App installation whose token sent the event. */
  installationId: string
  /** `owner/repo` the event was sent to. */
  repository: string
  /** Correlation ID of the request that reserved the dispatch; the events of its outcome keep it. */
  correlationId: string
  /** Current state. */
  state: AgentRunDispatchState
  /** UTC ISO 8601 time the dispatch was recorded. */
  createdAt: string
  /** Last moment the workflow may exchange the dispatch for the agent's credential. */
  exchangeDeadline: string
  /** UTC ISO 8601 time the workflow exchanged the dispatch; present exactly when `state` is `exchanged`. */
  exchangedAt?: string
}

/** Claim that keeps a second dispatch of the same Work Item from starting while one is pending. */
export type StoredAgentDispatchClaim = {
  /** Claimed Work Item ID. */
  workItemId: string
  /** Dispatch holding the claim. */
  dispatchId: string
  /** Moment the claim stops blocking another dispatch. */
  expiresAt: string
}

/** Input of {@link createAgentDispatch}. */
export type CreateAgentDispatchInput = Omit<StoredAgentDispatch, 'state' | 'createdAt' | 'exchangeDeadline'> & {
  /** Recording time. */
  now: Date
}

/**
 * Builds a new dispatch in the `sending` state, exchangeable for {@link AGENT_DISPATCH_PENDING_MINUTES}
 * once GitHub has confirmed the event and the dispatch is `dispatched`.
 *
 * @param input - Scope, Work Item, dispatcher, repository, and time.
 * @returns The dispatch.
 */
export function createAgentDispatch(input: CreateAgentDispatchInput): StoredAgentDispatch {
  const { now, ...fields } = input
  return {
    ...fields,
    state: 'sending',
    createdAt: now.toISOString(),
    exchangeDeadline: new Date(now.getTime() + AGENT_DISPATCH_PENDING_MINUTES * 60_000).toISOString(),
  }
}

/**
 * Derives a dispatch ID, so a request resent with the same Idempotency-Key names the same dispatch
 * and another member's or Work Item's request never does.
 *
 * @param input - Scope, Work Item, dispatcher, and the raw Idempotency-Key.
 * @param input.directoryId - Workspace ID.
 * @param input.teamId - Team ID.
 * @param input.workItemId - Work Item ID.
 * @param input.memberId - Dispatcher.
 * @param input.idempotencyKey - Idempotency-Key header value.
 * @returns `dsp_` followed by 32 hex characters.
 */
export function deriveAgentDispatchId(input: {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Dispatcher. */
  memberId: string
  /** Idempotency-Key header value. */
  idempotencyKey: string
}): string {
  const digest = createHash('sha256')
    .update(['agent-dispatch', input.directoryId, input.teamId, input.workItemId, input.memberId, input.idempotencyKey].join('\0'))
    .digest('hex')
  return `dsp_${digest.slice(0, 32)}`
}

/**
 * Projects a stored dispatch for the Web application.
 *
 * @param dispatch - Stored dispatch.
 * @returns The response view.
 */
export function toAgentRunDispatch(dispatch: StoredAgentDispatch): AgentRunDispatch {
  return {
    dispatchId: dispatch.dispatchId,
    repository: dispatch.repository,
    state: dispatch.state,
    createdAt: dispatch.createdAt,
  }
}

/**
 * Reports whether a dispatch claim still blocks another dispatch of its Work Item.
 *
 * @param claim - Stored claim, if any.
 * @param now - Read time.
 * @returns Whether the claim has not expired yet.
 */
export function isAgentDispatchPending(claim: StoredAgentDispatchClaim | undefined, now: Date): boolean {
  return claim !== undefined && Date.parse(claim.expiresAt) > now.getTime()
}

/**
 * Work Item state that decides whether an Agent Run may start from it, the same way the start of a
 * run decides it.
 */
export type AgentDispatchWorkItemReadiness = {
  /** Category of the Work Item's status. */
  statusCategory: string
  /** The Work Item's status. */
  workflowStatusId?: string
  /** Whether the Work Item has acceptance criteria. */
  hasAcceptanceCriteria: boolean
}

/**
 * Reports whether an Agent Run may start from the Work Item: a backlog or unstarted status, one of
 * the Team's Ready statuses when it names any, and acceptance criteria when the Team requires them.
 *
 * @param workItem - Status and acceptance criteria of the Work Item.
 * @param settings - Team Agent settings.
 * @param settings.readyStatusIds - Ready statuses; empty means any backlog or unstarted status.
 * @param settings.requireAcceptanceCriteria - Whether agents start only Work Items with criteria.
 * @returns Whether the Work Item is ready for an agent.
 */
export function isWorkItemReadyForAgentRun(
  workItem: AgentDispatchWorkItemReadiness,
  settings: {
    /** Ready statuses; empty means any backlog or unstarted status. */
    readyStatusIds: readonly string[]
    /** Whether agents start only Work Items with acceptance criteria. */
    requireAcceptanceCriteria: boolean
  },
): boolean {
  if (workItem.statusCategory !== 'backlog' && workItem.statusCategory !== 'unstarted') return false
  if (settings.readyStatusIds.length > 0 && !settings.readyStatusIds.includes(workItem.workflowStatusId ?? '')) return false
  return !settings.requireAcceptanceCriteria || workItem.hasAcceptanceCriteria
}

/** Everything the server reads to decide whether a Work Item can be dispatched now. */
export type AgentDispatchFacts = {
  /** Whether this deployment has a GitHub App. */
  appConfigured: boolean
  /** Whether this deployment names the Web application origin the workflow exchanges the dispatch at. */
  webAppOriginConfigured: boolean
  /** Number of repositories linked to the Work Item's Team and Project. */
  repositoryCount: number
  /** Whether the caller is the Work Item's assignee. */
  callerIsAssignee: boolean
  /** Whether the caller may edit the Work Item, as a dispatch requires. */
  callerCanEdit: boolean
  /** Whether the caller may issue personal API keys. */
  canIssuePersonalCredentials: boolean
  /** Whether the Team accepts new Agent Runs. */
  acceptingNewRuns: boolean
  /** Whether the Work Item's Project allows {@link AGENT_DISPATCH_RUNTIME}. */
  runtimeAllowed: boolean
  /** Whether an agent holds the Work Item. */
  activeRun: boolean
  /** Whether an Agent Run may start from the Work Item. */
  ready: boolean
  /** Whether another dispatch of the Work Item is still pending. */
  dispatchPending: boolean
}

/**
 * Decides why a Work Item cannot be dispatched, checking the reasons in
 * {@link AGENT_RUN_DISPATCH_BLOCKED_REASONS} order.
 *
 * @param facts - What the server read.
 * @returns The first reason that applies, or undefined when the Work Item can be dispatched.
 */
export function decideAgentDispatchBlock(facts: AgentDispatchFacts): AgentRunDispatchBlockedReason | undefined {
  const applies: Record<AgentRunDispatchBlockedReason, boolean> = {
    'github-app-not-configured': !facts.appConfigured,
    'web-app-origin-not-configured': !facts.webAppOriginConfigured,
    'no-linked-repository': facts.repositoryCount === 0,
    'not-assignee': !facts.callerIsAssignee,
    'no-edit-access': !facts.callerCanEdit,
    'personal-credentials-disabled': !facts.canIssuePersonalCredentials,
    'not-accepting-runs': !facts.acceptingNewRuns,
    'runtime-not-allowed': !facts.runtimeAllowed,
    'active-run': facts.activeRun,
    'not-ready': !facts.ready,
    'dispatch-pending': facts.dispatchPending,
  }
  return AGENT_RUN_DISPATCH_BLOCKED_REASONS.find((reason) => applies[reason])
}

/** Stable codes of dispatch failures; the HTTP adapter maps them to statuses. */
export type AgentDispatchErrorCode =
  | 'InvalidAgentDispatch'
  | 'IdempotencyKeyRequired'
  | 'IdempotencyKeyReused'
  | 'IdempotencyKeyExpired'
  | 'AgentDispatchBlocked'
  | 'AgentDispatchRepositoryNotLinked'
  | 'AgentDispatchWorkItemChanged'
  | 'AgentDispatchFailed'
  | 'AgentDispatchConflict'
  | 'AgentDispatchGitHubRejected'
  | 'AgentDispatchGitHubUnavailable'

/** Transport-independent failure of a dispatch, with a stable code. */
export class AgentDispatchError extends Error {
  /** Stable code clients may match. */
  readonly code: AgentDispatchErrorCode
  /** Why the dispatch is blocked; present only with `AgentDispatchBlocked`. */
  readonly blockedReason?: AgentRunDispatchBlockedReason

  /**
   * Creates an error from trusted, non-secret text.
   *
   * @param code - Stable code.
   * @param message - Safe description for clients.
   * @param options - Blocked reason and cause.
   */
  constructor(
    code: AgentDispatchErrorCode,
    message: string,
    options: {
      /** Why the dispatch is blocked. */
      blockedReason?: AgentRunDispatchBlockedReason
      /** Underlying failure, kept for logs. */
      cause?: unknown
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentDispatchError'
    this.code = code
    this.blockedReason = options.blockedReason
  }
}

/**
 * Builds the refusal of a dispatch that one of the checks blocks.
 *
 * @param reason - First reason that applies.
 * @returns Conflict error carrying the reason.
 */
export function createAgentDispatchBlockedError(reason: AgentRunDispatchBlockedReason): AgentDispatchError {
  return new AgentDispatchError('AgentDispatchBlocked', `The Work Item cannot be handed to an agent now (${reason}).`, {
    blockedReason: reason,
  })
}

/**
 * Builds the refusal of a dispatch whose Work Item is no longer the one the assignee chose: the ID
 * now names a Work Item created again after the screen read it.
 *
 * @returns Conflict error.
 */
export function createAgentDispatchWorkItemChangedError(): AgentDispatchError {
  return new AgentDispatchError(
    'AgentDispatchWorkItemChanged',
    'The Work Item was created again under the same ID after it was shown; read it again before handing it off.',
  )
}

/**
 * Why an exchange of a dispatch is refused before it consumes the dispatch, in the order they are
 * checked. The caller only ever sees one uniform refusal, so the endpoint does not reveal which
 * dispatches exist; the reason goes to the server log.
 *
 * - `invalid-token`: the OIDC token failed verification.
 * - `unknown-dispatch`: no dispatch with the ID exists in the Team, or TTL removed it.
 * - `repository-mismatch`: the token comes from another repository than the dispatch's.
 * - `event-mismatch`: the token's workflow did not run for a `repository_dispatch` event.
 * - `not-dispatched`: the dispatch failed, is not confirmed as sent yet, or was exchanged already.
 * - `deadline-passed`: the exchange deadline of the dispatch has passed.
 */
export type AgentDispatchExchangeRejection =
  | 'invalid-token'
  | 'unknown-dispatch'
  | 'repository-mismatch'
  | 'event-mismatch'
  | 'not-dispatched'
  | 'deadline-passed'

/** Verified claims of the workflow's OIDC token that bind it to a dispatch. */
export type AgentDispatchExchangeToken = {
  /** GitHub's numeric ID of the repository the workflow runs in. */
  repositoryId: string
  /** Event that started the workflow run. */
  eventName: string
}

/**
 * Decides whether a verified workflow token may exchange a dispatch now.
 *
 * @param dispatch - Dispatch the request names, or undefined when none exists.
 * @param token - Verified token claims.
 * @param now - Request time.
 * @returns The first reason that refuses the exchange, or undefined when it may proceed.
 */
export function decideAgentDispatchExchange(
  dispatch: StoredAgentDispatch | undefined,
  token: AgentDispatchExchangeToken,
  now: Date,
): AgentDispatchExchangeRejection | undefined {
  if (dispatch === undefined) return 'unknown-dispatch'
  if (token.repositoryId !== dispatch.repositoryId) return 'repository-mismatch'
  if (token.eventName !== 'repository_dispatch') return 'event-mismatch'
  if (dispatch.state !== 'dispatched') return 'not-dispatched'
  if (Date.parse(dispatch.exchangeDeadline) <= now.getTime()) return 'deadline-passed'
  return undefined
}

/** Stable codes of exchange failures; the HTTP adapter maps them to statuses. */
export type AgentDispatchExchangeErrorCode =
  | 'InvalidAgentTokenExchange'
  | 'AgentTokenExchangeRejected'
  | 'AgentTokenExchangeForbidden'
  | 'AgentTokenExchangeUnavailable'

/** Transport-independent failure of an exchange of a dispatch for the agent's credential. */
export class AgentDispatchExchangeError extends Error {
  /** Stable code clients may match. */
  readonly code: AgentDispatchExchangeErrorCode
  /** Why the exchange was refused; only for the server log, never sent. */
  readonly rejection?: AgentDispatchExchangeRejection
  /** Secret-free detail for the server log, such as which token check failed; never sent. */
  readonly detail?: string
  /** Why a consumed dispatch issued no credential; sent with `AgentTokenExchangeForbidden`. */
  readonly forbiddenReason?: AgentRunDispatchExchangeForbiddenReason

  /**
   * Creates an error from trusted, non-secret text.
   *
   * @param code - Stable code.
   * @param message - Safe description for clients.
   * @param options - Reason and cause.
   */
  constructor(
    code: AgentDispatchExchangeErrorCode,
    message: string,
    options: {
      /** Why the exchange was refused. */
      rejection?: AgentDispatchExchangeRejection
      /** Secret-free detail for the server log. */
      detail?: string
      /** Why a consumed dispatch issued no credential. */
      forbiddenReason?: AgentRunDispatchExchangeForbiddenReason
      /** Underlying failure, kept for logs. */
      cause?: unknown
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentDispatchExchangeError'
    this.code = code
    this.rejection = options.rejection
    this.detail = options.detail
    this.forbiddenReason = options.forbiddenReason
  }
}

/**
 * Builds the uniform refusal of an exchange.
 *
 * @param rejection - Reason, kept for the server log.
 * @param detail - Secret-free detail for the server log, if any.
 * @returns The 401 error.
 */
export function createAgentDispatchExchangeRejectedError(
  rejection: AgentDispatchExchangeRejection,
  detail?: string,
): AgentDispatchExchangeError {
  return new AgentDispatchExchangeError('AgentTokenExchangeRejected', 'The token cannot be exchanged.', {
    rejection,
    ...(detail === undefined ? {} : { detail }),
  })
}

/**
 * Builds the refusal of a consumed dispatch whose dispatcher may no longer receive the credential.
 *
 * @param reason - First reason that applies.
 * @returns The 403 error.
 */
export function createAgentDispatchExchangeForbiddenError(reason: AgentRunDispatchExchangeForbiddenReason): AgentDispatchExchangeError {
  return new AgentDispatchExchangeError(
    'AgentTokenExchangeForbidden',
    `The dispatch was consumed but no credential was issued (${reason}). Hand the Work Item to the agent again.`,
    { forbiddenReason: reason },
  )
}
