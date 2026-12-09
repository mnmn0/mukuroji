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
