/** Transaction cancellation codes that may pass when the same transaction is retried. */
const transientCancellationCodes: ReadonlySet<string> = new Set(['TransactionConflict', 'ProvisionedThroughputExceeded', 'ThrottlingError'])

/** Node.js network error codes of a dropped or timed-out connection. */
const transientNetworkErrorCodes: ReadonlySet<string> = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN'])

/** SDK error names that may pass when the same request is retried. */
const transientErrorNames: ReadonlySet<string> = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
  'InternalServerError',
  'TransactionInProgressException',
  'TimeoutError',
])

/**
 * Checks that a value is a record.
 *
 * @param value - Value to check.
 * @returns True for a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks whether a failed DynamoDB request of the Agent Runs table may succeed when it is sent again,
 * so the adapter can report it as a retryable `temporarily_unavailable` error instead of an
 * unexpected one.
 *
 * Throttling, an internal server error, a timeout, and a dropped connection count. A cancelled
 * transaction counts when a competing transaction or throttling cancelled at least one item and the
 * other items had no failure of their own, so a failed condition is never mistaken for one.
 *
 * @param error - Thrown value.
 * @returns True for a transient failure.
 */
export function isTransientDynamoDbFailure(error: unknown): boolean {
  if (!isRecord(error) || typeof error.name !== 'string') return false
  if (transientErrorNames.has(error.name)) return true
  if (typeof error.code === 'string' && transientNetworkErrorCodes.has(error.code)) return true
  if (error.name !== 'TransactionCanceledException' || !Array.isArray(error.CancellationReasons)) return false
  const codes = error.CancellationReasons.map((reason) => isRecord(reason) && typeof reason.Code === 'string' ? reason.Code : undefined)
  return codes.some((code) => code !== undefined && transientCancellationCodes.has(code)) &&
    codes.every((code) => code === 'None' || (code !== undefined && transientCancellationCodes.has(code)))
}
