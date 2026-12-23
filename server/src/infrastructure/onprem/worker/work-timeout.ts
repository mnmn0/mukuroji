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
