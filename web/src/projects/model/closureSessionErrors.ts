/** One read of the Project closure screen whose last 401 is kept for the session guard. */
export type ClosureReadSource = 'retrospective' | 'raid-log' | 'decision-log' | 'work-items'

/** The last 401 of each closure read that has not succeeded since. */
export type ClosureUnauthorizedErrors = Readonly<Partial<Record<ClosureReadSource, unknown>>>

/**
 * Records a refused closure read. Only a 401 is kept, because only it asks the caller to sign in
 * again; a 403 or 404 stays a refusal the screen shows.
 *
 * @param current - 401s kept so far.
 * @param source - Read that was refused.
 * @param error - Error of the refused read.
 * @returns The kept 401s, with this read's 401 when it is one; the same object otherwise.
 */
export function recordClosureRefusal(
  current: ClosureUnauthorizedErrors,
  source: ClosureReadSource,
  error: unknown,
): ClosureUnauthorizedErrors {
  return isUnauthorized(error) ? { ...current, [source]: error } : current
}

/**
 * Clears the kept 401 of a closure read once that read succeeds. A success of another read leaves
 * it, so the session guard still sees it.
 *
 * @param current - 401s kept so far.
 * @param source - Read that succeeded.
 * @returns The kept 401s without this read's; the same object when it had none.
 */
export function clearClosureRefusal(
  current: ClosureUnauthorizedErrors,
  source: ClosureReadSource,
): ClosureUnauthorizedErrors {
  if (!(source in current)) return current
  const rest = { ...current }
  delete rest[source]
  return rest
}

/**
 * Lists the errors the session guard inspects for the closure screen: the current error of each
 * read, then the 401s kept after their reads were dropped from the cache.
 *
 * @param readErrors - Current error of each read, if any.
 * @param kept - 401s kept so far.
 * @returns The errors to hand to the session guard.
 */
export function listClosureSessionErrors(
  readErrors: readonly unknown[],
  kept: ClosureUnauthorizedErrors,
): unknown[] {
  return [...readErrors, ...Object.values(kept)]
}

/**
 * Tells whether a read failed because the session is no longer signed in.
 *
 * @param error - Error of the read.
 * @returns Whether the error carries status 401.
 */
function isUnauthorized(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 401
}
