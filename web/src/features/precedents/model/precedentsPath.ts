/** Query parameter of `/precedents` that carries what to look for on arrival. */
export const PRECEDENTS_QUESTION_PARAM = 'q'

/**
 * Builds the address of the precedent search, optionally with a question to look up on arrival.
 *
 * @param question - What the member is looking for; blank opens the empty screen.
 * @returns Application-relative path of `/precedents`.
 */
export function createPrecedentsPath(question?: string): string {
  const trimmed = question?.trim()
  return trimmed ? `/precedents?${new URLSearchParams({ [PRECEDENTS_QUESTION_PARAM]: trimmed }).toString()}` : '/precedents'
}

/** Navigation state a precedent result passes to the procedure, so its back link keeps the search. */
export type PrecedentsBackState = {
  /** Path of the precedent search the member came from, with its question. */
  precedentsBackHref: string
}

/**
 * Builds the navigation state that remembers the precedent search a result was opened from.
 *
 * @param pathname - Current path.
 * @param search - Current query string, including the leading `?` when present.
 * @returns The state for the result link.
 */
export function createPrecedentsBackState(pathname: string, search: string): PrecedentsBackState {
  return { precedentsBackHref: `${pathname}${search}` }
}

/**
 * Reads the back link to the precedent search from navigation state.
 *
 * Only a path of the precedent search is accepted; anything else, including a missing state on a
 * direct visit, falls back to the empty search.
 *
 * @param state - Navigation state of the current location.
 * @returns Path of the precedent search to go back to.
 */
export function readPrecedentsBackHref(state: unknown): string {
  if (typeof state !== 'object' || state === null || !('precedentsBackHref' in state)) return createPrecedentsPath()
  const href = state.precedentsBackHref
  if (typeof href !== 'string') return createPrecedentsPath()
  return href === '/precedents' || href.startsWith('/precedents?') ? href : createPrecedentsPath()
}
