/**
 * Wraps a reload so that calls made while one is running join it instead of starting another.
 *
 * Two overlapping revalidations can settle out of order, so the first caller could be told the
 * plan is read while a later read is still replacing it. Joining the running reload means every
 * caller settles only once the one read in flight is done.
 *
 * @param reload - Starts one read and settles when it is done.
 * @returns A function that starts a read, or returns the read already running.
 */
export function createPlanReload(reload: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined
  return () => {
    running ??= reload().finally(() => {
      running = undefined
    })
    return running
  }
}
