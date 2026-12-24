/**
 * Runs a request that is aborted when it does not end in time.
 *
 * @param milliseconds - Time the request may take, response body included.
 * @param run - Starts the request with the signal that aborts it.
 * @returns What the request returns; it rejects with the abort once the time is up.
 */
export async function runWithDeadline<Result>(milliseconds: number, run: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), milliseconds)
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timeoutId)
  }
}
