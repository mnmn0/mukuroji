import type { CalendarTimeOffEntry, MyCalendarTimeOff } from '@mukuroji/contracts'
import { useEffect, useRef, useState } from 'react'
import {
  beginGoogleCalendarConnection,
  CalendarTimeOffApiError,
  disconnectGoogleCalendar,
  refreshMyCalendarTimeOff,
  setCalendarTimeOffExclusion,
} from '../api/calendarTimeOff'
import { useMyCalendarTimeOffQuery } from '../queries/useMyCalendarTimeOffQuery'

/** Result of the last change, shown under the panel title. */
export type CalendarTimeOffNotice = 'operation-error' | 'conflict' | 'too-soon'

/**
 * Picks the notice a failed change shows.
 *
 * @param error - Thrown error.
 * @returns The notice for the failure.
 */
function noticeFor(error: unknown): CalendarTimeOffNotice {
  if (error instanceof CalendarTimeOffApiError) {
    if (error.status === 409) return 'conflict'
    if (error.status === 429) return 'too-soon'
  }
  return 'operation-error'
}

/**
 * Loads the member's calendar time off and reads, excludes, connects, and disconnects.
 *
 * @param accessToken - Access token of the signed-in member.
 * @param navigate - Opens an external page; the Google consent page goes through it.
 * @returns The data, its load state, the operation state, and the actions.
 */
export function useCalendarTimeOff(accessToken: string, navigate: (url: string) => void) {
  const { data, error, isLoading, mutate } = useMyCalendarTimeOffQuery(accessToken)
  const [busyOperation, setBusyOperation] = useState<string>()
  const [notice, setNotice] = useState<CalendarTimeOffNotice>()
  // Whether the screen that owns these actions is still shown; a consent URL that arrives after
  // the member left must not take them to Google.
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    /**
     * Frees the buttons when the member comes back from Google's page through the back button,
     * which restores this page with the connect button still busy.
     *
     * @param event - Page show event.
     */
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusyOperation(undefined)
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [])

  /**
   * Runs one change and shows its result; a conflict reloads the latest data.
   *
   * @param operationKey - Key of the running operation.
   * @param request - API call that returns the data after the change.
   * @returns Whether the change succeeded.
   */
  async function run(operationKey: string, request: () => Promise<MyCalendarTimeOff>): Promise<boolean> {
    setBusyOperation(operationKey)
    setNotice(undefined)
    try {
      const next = await request()
      await mutate(next, { revalidate: false })
      return true
    } catch (failure) {
      const next = noticeFor(failure)
      setNotice(next)
      if (next === 'conflict') {
        try {
          await mutate()
        } catch {
          // The load error is shown by the query state.
        }
      }
      return false
    } finally {
      setBusyOperation(undefined)
    }
  }

  /**
   * Opens the Google consent page; the member comes back to the callback page.
   *
   * @returns Whether the consent page was opened; `false` also when the member left the screen
   *   before the consent URL arrived.
   */
  async function connectGoogle(): Promise<boolean> {
    setBusyOperation('connect:google-calendar')
    setNotice(undefined)
    try {
      const consentUrl = await beginGoogleCalendarConnection(accessToken)
      if (!mounted.current) return false
      navigate(consentUrl)
      // Keep the button busy while the browser leaves the page.
      return true
    } catch (failure) {
      setNotice(noticeFor(failure))
      setBusyOperation(undefined)
      return false
    }
  }

  return {
    data,
    hasLoadError: Boolean(error),
    isLoading,
    busyOperation,
    notice,
    reload: () => mutate(),
    refresh: () => run('refresh', () => refreshMyCalendarTimeOff(accessToken)),
    setExcluded: (entry: CalendarTimeOffEntry, excluded: boolean) => run(
      `exclude:${entry.id}`,
      () => setCalendarTimeOffExclusion(accessToken, entry.id, { excluded, expectedRevision: data?.revision ?? 0 }),
    ),
    connectGoogle,
    disconnectGoogle: () => run('disconnect:google-calendar', () => disconnectGoogleCalendar(accessToken)),
  }
}
