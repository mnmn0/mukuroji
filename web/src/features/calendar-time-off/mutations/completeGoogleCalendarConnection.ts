import type { CompleteGoogleCalendarTimeOffConnectionInput, MyCalendarTimeOff } from '@mukuroji/contracts'
import { completeGoogleCalendarConnection } from '../api/calendarTimeOff'

/**
 * Completion requests keyed by state, so a re-run effect or a refreshed access token reuses the
 * request already sent instead of spending the single-use state twice.
 */
const completionsByState = new Map<string, Promise<MyCalendarTimeOff>>()

/**
 * Values the API callback hands the callback page in the URL fragment.
 */
export type GoogleCalendarCallbackFragment = CompleteGoogleCalendarTimeOffConnectionInput

/**
 * Callback read from the last fragment, kept after the page removes the fragment from the URL so
 * the page still finds it when the shared Workspace error view unmounts and remounts it.
 */
let rememberedCallback: GoogleCalendarCallbackFragment | undefined

/**
 * Reads the callback values from the URL fragment.
 *
 * @param hash - `location.hash`, with or without `#`.
 * @returns State with a code, or state alone when the member cancelled; `undefined` when the
 * fragment is missing, repeated, or reports an invalid callback.
 */
export function readGoogleCalendarCallbackFragment(hash: string): GoogleCalendarCallbackFragment | undefined {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  const state = params.get('state')
  const code = params.get('code')
  const cancelled = params.get('cancelled')
  if (!state || params.getAll('state').length !== 1 || params.has('error')) return undefined
  if (cancelled !== null) return cancelled === 'true' && code === null ? { state } : undefined
  return code && params.getAll('code').length === 1 ? { state, code } : undefined
}

/**
 * Completes a Google Calendar connection once per state with the signed-in member's session.
 *
 * @param accessToken - Access token of the signed-in member.
 * @param callback - State with the code, or state alone when cancelled.
 * @returns The member's calendars after the connection.
 */
export function completeGoogleCalendarConnectionOnce(
  accessToken: string,
  callback: GoogleCalendarCallbackFragment,
): Promise<MyCalendarTimeOff> {
  const existing = completionsByState.get(callback.state)
  if (existing) return existing
  const completion = completeGoogleCalendarConnection(accessToken, callback)
  completionsByState.set(callback.state, completion)
  return completion
}

/**
 * Reads the callback values for the callback page and remembers them for a later mount.
 *
 * A non-empty fragment replaces the remembered callback, even with an invalid one, unless it
 * holds the same values, in which case the remembered callback is returned as is. An empty
 * fragment, which the page leaves after removing the code from the URL, returns the callback
 * read earlier until {@link forgetGoogleCalendarCallback} drops it.
 *
 * @param hash - `location.hash`, with or without `#`.
 * @returns The callback for this page, or `undefined` when none was handed over.
 */
export function takeGoogleCalendarCallback(hash: string): GoogleCalendarCallbackFragment | undefined {
  if (hash === '' || hash === '#') return rememberedCallback
  const next = readGoogleCalendarCallbackFragment(hash)
  // Reading the same fragment again, as a StrictMode double render does, keeps the same callback.
  if (next && rememberedCallback && sameCallback(next, rememberedCallback)) return rememberedCallback
  rememberedCallback = next
  return rememberedCallback
}

/**
 * Drops the remembered callback once the page has left for settings with its result.
 *
 * @param callback - Callback the page finished; a newer remembered callback is kept.
 */
export function forgetGoogleCalendarCallback(callback: GoogleCalendarCallbackFragment): void {
  if (rememberedCallback && sameCallback(rememberedCallback, callback)) rememberedCallback = undefined
}

/**
 * Tells whether two callbacks carry the same state and code.
 *
 * @param left - One callback.
 * @param right - The other callback.
 * @returns Whether both have the same state and the same code, or both have no code.
 */
function sameCallback(left: GoogleCalendarCallbackFragment, right: GoogleCalendarCallbackFragment): boolean {
  return left.state === right.state && left.code === right.code
}
