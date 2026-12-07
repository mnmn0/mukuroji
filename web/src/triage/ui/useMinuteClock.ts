import { useEffect, useState } from 'react'

/** How often the receiving list re-reads the clock so deadline labels pass from "left" to "overdue". */
const MINUTE_MS = 60_000

/**
 * Returns the current time, refreshed once a minute while `enabled` is true, so deadline labels
 * keep moving even when polling returns the same entries and nothing else re-renders the list.
 *
 * @param enabled - Whether the clock should advance; pass false when a fixed time is injected.
 * @returns Current time.
 */
export function useMinuteClock(enabled: boolean): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (!enabled) return undefined
    const interval = window.setInterval(() => setNow(new Date()), MINUTE_MS)
    return () => window.clearInterval(interval)
  }, [enabled])
  return now
}
