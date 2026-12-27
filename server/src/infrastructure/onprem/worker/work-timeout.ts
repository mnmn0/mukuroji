/** Error raised when a handler runs longer than its limit. */
export class WorkerTimeoutError extends Error {
  /**
   * @param milliseconds - Limit that passed.
   */
  constructor(milliseconds: number) {
    super(`The handler did not finish within ${milliseconds} ms.`)
    this.name = 'WorkerTimeoutError'
  }
}

/**
 * Waits for a handler up to a limit, like a Lambda timeout.
 *
 * The handler keeps running after the limit because it cannot be cancelled, so the caller has to
 * stop the process once it has recorded the failure.
 *
 * @param milliseconds - Longest time to wait.
 * @param work - Handler to run.
 * @returns What the handler returned.
 * @throws WorkerTimeoutError when the limit passes first.
 */
export async function withWorkTimeout<T>(milliseconds: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new WorkerTimeoutError(milliseconds)), milliseconds)
  })
  try {
    return await Promise.race([work(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Longest wait for storing the outcome of a handler that ran too long, before the process stops anyway. */
const TIMEOUT_OUTCOME_STORE_MILLISECONDS = 5_000

/**
 * Stores the outcome of a handler and, after a handler that ran too long, stops the process whether
 * or not the outcome was stored.
 *
 * A handler that ran too long is still running, so stopping it must not depend on the database:
 * the store gets a limit of its own, and its failure does not skip the stop.
 *
 * @param failure - What the handler threw, or `undefined` after success.
 * @param store - Stores the outcome.
 * @param stop - Stops the process.
 * @param storeMilliseconds - Longest wait for the store after a handler that ran too long.
 * @throws What the store threw, or WorkerTimeoutError when it exceeded its limit and `stop` returned.
 */
export async function storeHandlerOutcome(
  failure: unknown,
  store: () => Promise<void>,
  stop: () => void,
  storeMilliseconds = TIMEOUT_OUTCOME_STORE_MILLISECONDS,
): Promise<void> {
  if (!(failure instanceof WorkerTimeoutError)) {
    await store()
    return
  }
  try {
    await withWorkTimeout(storeMilliseconds, store)
  } finally {
    stop()
  }
}
