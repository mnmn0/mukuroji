import { createProductionCalendarTimeOffRefreshRun } from '../app/composition/calendar-time-off-refresh'
import { createLazySingleton } from '../app/composition/lazy-singleton'
import { createRuntimeControlGuardedHandler } from '../app/composition/runtime-control'

const getProductionRun = createLazySingleton(createProductionCalendarTimeOffRefreshRun)

/**
 * Reads members' calendars into their time off (ADR 0135).
 *
 * @returns Counts of the calendars read.
 */
async function refreshCalendarTimeOff() {
  return await getProductionRun()()
}

/**
 * Runtime-control guarded calendar read entrypoint. It shares the notification schedule scope,
 * as the periodic membership jobs of the scheduled-jobs Lambda do.
 */
export const handler = createRuntimeControlGuardedHandler('notification-schedule', refreshCalendarTimeOff)
