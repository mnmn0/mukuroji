import type { AgentRunProblemReason, AgentRunRuntime } from '@mukuroji/contracts'

/** Generic Public API problem category an Agent Run error maps to. */
export type AgentRunErrorCategory =
  | 'validation_failed'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'temporarily_unavailable'

/** HTTP status for each Agent Run error category. */
const statusByCategory: Record<AgentRunErrorCategory, number> = {
  validation_failed: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  temporarily_unavailable: 503,
}

/** Transport-independent Agent Run failure with a stable category and optional reason. */
export class AgentRunError extends Error {
  /** Generic problem category used by every API surface. */
  readonly category: AgentRunErrorCategory
  /** HTTP status derived from the category. */
  readonly status: number
  /** Agent Run specific reason reported to clients when the category alone is ambiguous. */
  readonly reason?: AgentRunProblemReason
  /** Request field the reason refers to, as a JSON Pointer. */
  readonly pointer?: string
  /** Seconds a client should wait before retrying a rate-limited request. */
  readonly retryAfterSeconds?: number

  /**
   * Creates an error from trusted, non-secret text.
   *
   * @param category - Generic problem category.
   * @param message - Safe description for clients.
   * @param options - Optional reason, field pointer, and retry delay.
   */
  constructor(
    category: AgentRunErrorCategory,
    message: string,
    options: {
      /** Agent Run specific reason. */
      reason?: AgentRunProblemReason
      /** JSON Pointer of the request field the reason refers to. */
      pointer?: string
      /** Seconds to wait before retrying. */
      retryAfterSeconds?: number
    } = {},
  ) {
    super(message)
    this.name = 'AgentRunError'
    this.category = category
    this.status = statusByCategory[category]
    this.reason = options.reason
    this.pointer = options.pointer
    this.retryAfterSeconds = options.retryAfterSeconds
  }
}

/**
 * Reports that another agent instance holds the Work Item claim.
 *
 * @param detail - Safe summary of the holding run.
 * @param pointer - Request field that names the caller's instance; `agentInstanceId` on mutations.
 * @returns Conflict error with the `agent_run_conflict` reason.
 */
export function createAgentRunConflictError(detail?: string, pointer = '/agentInstanceId'): AgentRunError {
  return new AgentRunError(
    'conflict',
    `Another agent instance holds this Work Item.${detail ? ` ${detail}` : ''} Inspect the task before continuing; do not take it over without the user's approval.`,
    { reason: 'agent_run_conflict', pointer },
  )
}

/**
 * Reports that the referenced run is finished, released, or bound to another Work Item.
 *
 * @returns Conflict error with the `agent_run_not_active` reason.
 */
export function createAgentRunNotActiveError(): AgentRunError {
  return new AgentRunError(
    'conflict',
    'The Agent Run is no longer active for this Work Item. Stop working on it and report the situation to the user.',
    { reason: 'agent_run_not_active', pointer: '/agentRunId' },
  )
}

/**
 * Reports that the Team does not let another instance take over a stalled run.
 *
 * @returns Forbidden error with the `agent_run_takeover_disabled` reason.
 */
export function createAgentRunTakeoverDisabledError(): AgentRunError {
  return new AgentRunError(
    'forbidden',
    'This Team does not allow taking over stalled Agent Runs. Ask a person to release the run instead.',
    { reason: 'agent_run_takeover_disabled' },
  )
}

/**
 * Reports that the Work Item's Project does not trust the caller's runtime with its work (ADR 0137).
 *
 * @param runtime - Runtime the caller asked to run with.
 * @param allowedRuntimes - Runtimes the Project allows; never empty, because an empty allowlist
 * allows every runtime.
 * @returns Forbidden error with the `runtime_not_allowed` reason.
 */
export function createAgentRunRuntimeNotAllowedError(
  runtime: AgentRunRuntime,
  allowedRuntimes: readonly AgentRunRuntime[],
): AgentRunError {
  return new AgentRunError(
    'forbidden',
    `This Work Item's Project does not allow Agent Runs from the ${runtime} runtime; it allows ${allowedRuntimes.join(', ')}. Tell the user instead of retrying or switching runtime on your own.`,
    { reason: 'runtime_not_allowed', pointer: '/runtime' },
  )
}

/**
 * Reports that the Work Item's AI cost reached its limit, so no new run may start on it (ADR 0149).
 * The message names no amount; people with cost access read it from the Work Item's runs.
 *
 * @returns Conflict error with the `cost_limit_exceeded` reason.
 */
export function createAgentRunCostLimitExceededError(): AgentRunError {
  return new AgentRunError(
    'conflict',
    'This Work Item reached its AI cost limit, so no new Agent Run can start on it. Do not retry; tell the user. A manager can raise the limit.',
    { reason: 'cost_limit_exceeded', pointer: '/workItemId' },
  )
}

/**
 * Reports that the Work Item's AI cost is still being counted (ADR 0149): the check read as many usage
 * pages as one request allows, stayed under the limit, and saved how far it read, or the ranges of runs
 * that were active kept changing while a cost that reached the limit was confirmed. A retry reads on
 * from there, so the decision comes after a few retries. The message names no amount.
 *
 * @returns Retryable unavailable error; sending the same request again is safe.
 */
export function createAgentRunCostStillCountingError(): AgentRunError {
  return new AgentRunError(
    'temporarily_unavailable',
    'This Work Item\'s AI cost is still being counted against its limit. Retry the same request shortly; each retry counts further.',
  )
}

/**
 * Reports that the credential owner is not the member responsible for the run.
 *
 * @returns Forbidden error with the `agent_run_forbidden` reason.
 */
export function createAgentRunForbiddenError(): AgentRunError {
  return new AgentRunError(
    'forbidden',
    'Only the Work Item assignee can start or operate an Agent Run with their own credential.',
    { reason: 'agent_run_forbidden' },
  )
}

/**
 * Reports a claim row that does not match its run row, which must not be repaired silently.
 *
 * @returns Retryable unavailable error.
 */
export function createAgentRunIntegrityError(): AgentRunError {
  return new AgentRunError(
    'temporarily_unavailable',
    'Agent Run records are inconsistent. Retry later or ask an administrator to verify data integrity.',
  )
}

/**
 * Reports that a run write was cancelled by a concurrent change outside the run itself,
 * such as an idempotency receipt written by an identical request.
 *
 * @returns Retryable unavailable error; retrying with the same idempotency key is safe.
 */
export function createAgentRunCommitConflictError(): AgentRunError {
  return new AgentRunError(
    'temporarily_unavailable',
    'The Agent Run change conflicted with a concurrent request. Retry with the same arguments and idempotency key.',
  )
}

/**
 * Reports that reading or writing Agent Run records failed for a reason that may pass on retry, such
 * as throttling or a dropped connection, so clients get a retryable `503` instead of an unexpected error.
 *
 * @returns Retryable unavailable error; sending the same request again is safe.
 */
export function createAgentRunStorageUnavailableError(): AgentRunError {
  return new AgentRunError(
    'temporarily_unavailable',
    'Agent Run storage is temporarily unavailable. Retry the same request later.',
  )
}

/**
 * Reports that storing agent usage failed for a reason that may pass on retry, such as throttling
 * or a competing transaction. OTLP exporters retry only on 429, 502, 503, and 504, so this maps to 503.
 *
 * @returns Retryable unavailable error; resending the same export is safe.
 */
export function createAgentUsageUnavailableError(): AgentRunError {
  return new AgentRunError(
    'temporarily_unavailable',
    'Agent usage storage is temporarily unavailable. Retry the same export.',
  )
}
