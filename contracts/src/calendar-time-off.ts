/**
 * Calendars Mukuroji reads time off from (ADR 0135). Outlook is connected once for the
 * organization; each member connects their own Google Calendar.
 */
export type CalendarTimeOffSource = 'outlook-calendar' | 'google-calendar'

/** Every calendar time off is read from, in the order the settings list them. */
export const CALENDAR_TIME_OFF_SOURCES: readonly CalendarTimeOffSource[] = ['outlook-calendar', 'google-calendar']

/**
 * Narrows an untrusted value to a calendar time off is read from.
 *
 * @param value - Untrusted candidate, such as a route parameter.
 * @returns Whether the value names a calendar source.
 */
export function isCalendarTimeOffSource(value: unknown): value is CalendarTimeOffSource {
  return CALENDAR_TIME_OFF_SOURCES.some((source) => source === value)
}

/** Title words that make an event count as time off, besides an out-of-office status. */
export const CALENDAR_TIME_OFF_KEYWORDS: readonly string[] = ['休暇', '休み', '有休']

/** Why an event counts as time off. */
export type CalendarTimeOffDetection = 'out-of-office' | 'keyword'

/**
 * When an event takes place. All-day events keep their local dates; timed events keep their
 * instants, so a half day removes only the working minutes it overlaps.
 */
export type CalendarTimeOffSpan =
  | {
      /** An all-day event. */
      kind: 'all-day'
      /** Inclusive first local date in `YYYY-MM-DD` form. */
      fromDate: string
      /** Inclusive last local date in `YYYY-MM-DD` form. */
      toDate: string
    }
  | {
      /** An event with a start and end time. */
      kind: 'timed'
      /** Inclusive start instant in ISO 8601. */
      startAt: string
      /** Exclusive end instant in ISO 8601. */
      endAt: string
    }

/**
 * One event occurrence read as time off. Only the member sees it; other members see only the
 * dates and minutes on the workload rows.
 */
export type CalendarTimeOffEntry = {
  /** Stable occurrence identifier, unique within the member's calendars. */
  id: string
  /** Calendar the event came from. */
  source: CalendarTimeOffSource
  /** Event title as the calendar holds it. */
  title: string
  /** Why the event counts as time off. */
  detectedBy: CalendarTimeOffDetection
  /** When the event takes place. */
  span: CalendarTimeOffSpan
  /** Whether the member excluded it because it is not time off; excluded events never count. */
  excluded: boolean
}

/** How a calendar reaches the member's events. */
export type CalendarConnectionMode = 'organization' | 'member'

/** Connection state of one calendar for one member. */
export type CalendarConnectionStatus = 'not-connected' | 'connected' | 'needs-reauth' | 'failed'

/** One calendar's connection as the member sees it. */
export type CalendarTimeOffConnection = {
  /** Calendar provider. */
  source: CalendarTimeOffSource
  /** Whether the organization or the member connects it. */
  mode: CalendarConnectionMode
  /** Connection state. */
  status: CalendarConnectionStatus
  /** Last successful read in ISO 8601, when any. */
  readAt?: string
  /** Account the events are read from, such as the member's address, or for Google Calendar the primary calendar's name, which the member can rename. */
  accountName?: string
  /**
   * True when the member can connect this calendar themselves now: a member-connected calendar
   * whose OAuth client the deployment has registered for the Workspace.
   */
  connectable?: boolean
}

/** The member's own calendar connections and the time off read from them. */
export type MyCalendarTimeOff = {
  /** Every calendar, connected or not, in {@link CALENDAR_TIME_OFF_SOURCES} order. */
  connections: CalendarTimeOffConnection[]
  /** Events read as time off, ordered by start. */
  entries: CalendarTimeOffEntry[]
  /** Revision used to fence exclusion changes. */
  revision: number
}

/** Body of a request that excludes an event from time off, or includes it again. */
export type SetCalendarTimeOffExclusionInput = {
  /** True to stop counting the event as time off. */
  excluded: boolean
  /** Revision of {@link MyCalendarTimeOff} the change is based on. */
  expectedRevision: number
}

/** Working time and time off on one date of an availability outlook. */
export type AvailabilityOutlookDay = {
  /** Local calendar date in `YYYY-MM-DD` form. */
  date: string
  /** Working minutes from the schedule and days off, before time off. */
  scheduledMinutes: number
  /** Minutes calendar time off removes. */
  timeOffMinutes: number
  /** Minutes left to work. */
  availableMinutes: number
}

/**
 * A member's working time for one week, computed from their schedule and the time off read from
 * their calendars. The weekly report shows it as an item filled in automatically.
 */
export type AvailabilityOutlook = {
  /** Inclusive first date of the week. */
  weekStart: string
  /** Inclusive last date of the week. */
  weekEnd: string
  /** Working minutes before time off. */
  scheduledMinutes: number
  /** Minutes calendar time off removes. */
  timeOffMinutes: number
  /** Minutes left to work. */
  availableMinutes: number
  /** One row per date of the week. */
  days: AvailabilityOutlookDay[]
  /** The member's calendar connections, so the outlook can say what it is based on. */
  connections: CalendarTimeOffConnection[]
}

/**
 * Web path the Google Calendar OAuth callback hands the `state` and `code` to, in the URL fragment,
 * so the signed-in member who started the connection completes it.
 */
export const GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH = '/settings/calendar-time-off/google-callback'

/** Response of `POST /api/me/calendar-time-off/google/authorization`. */
export type GoogleCalendarTimeOffAuthorization = {
  /** Google consent page to open; it returns to the callback with a single-use state. */
  authorizationUrl: string
}

/** Body of `POST /api/me/calendar-time-off/google/connection`, which completes a connection. */
export type CompleteGoogleCalendarTimeOffConnectionInput = {
  /** The state Google returned, unchanged. */
  state: string
  /** The authorization code; absent when the member cancelled on Google's page. */
  code?: string
}
