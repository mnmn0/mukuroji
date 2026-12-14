/**
 * Wraps a reload so that every caller is answered by a read that started after it called, while
 * at most one read runs at a time.
 *
 * Two overlapping revalidations can settle out of order, so a caller could be told the plan is
 * read while a later read is still replacing it. A read that is already running may also have
 * started before a change was saved, so joining it could bring back the old dates. Calls made
 * while a read runs therefore share one follow-up read, started once the running one is done.
 *
 * @param reload - Starts one read and settles when it is done.
 * @returns A function that settles once a read started after the call is done.
 */
export function createPlanReload(reload: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined
  let queued: Promise<void> | undefined

  /** Starts a read now and keeps it as the running one until it settles. */
  const start = (): Promise<void> => {
    const read = reload().finally(() => {
      if (running === read) running = undefined
    })
    running = read
    return read
  }

  return () => {
    if (!running) return start()
    queued ??= running.catch(() => undefined).then(() => {
      queued = undefined
      return start()
    })
    return queued
  }
}
