import type { AvailabilityOutlook, CalendarTimeOffConnection, MyCalendarTimeOff } from '@mukuroji/contracts'

/** Outlook read by the organization and Google connected by the member. */
export const calendarTimeOffConnectionsFixture: CalendarTimeOffConnection[] = [
  {
    source: 'outlook-calendar',
    mode: 'organization',
    status: 'connected',
    readAt: '2026-12-03T00:00:00.000Z',
    accountName: 'hanako@example.com',
  },
  {
    source: 'google-calendar',
    mode: 'member',
    status: 'connected',
    readAt: '2026-12-03T00:05:00.000Z',
    accountName: 'hanako@gmail.example',
    connectable: true,
  },
]

/** Calendars and events of a member with one all-day, one half-day, and one excluded event. */
export const myCalendarTimeOffFixture: MyCalendarTimeOff = {
  connections: calendarTimeOffConnectionsFixture,
  entries: [
    {
      id: 'outlook-calendar:AAMk-1',
      source: 'outlook-calendar',
      title: '夏季休暇',
      detectedBy: 'out-of-office',
      span: { kind: 'all-day', fromDate: '2026-12-08', toDate: '2026-12-09' },
      excluded: false,
    },
    {
      id: 'google-calendar:evt-2',
      source: 'google-calendar',
      title: '午後休み',
      detectedBy: 'keyword',
      span: { kind: 'timed', startAt: '2026-12-10T04:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' },
      excluded: false,
    },
    {
      id: 'google-calendar:evt-3',
      source: 'google-calendar',
      title: '休み明けの振り返り',
      detectedBy: 'keyword',
      span: { kind: 'timed', startAt: '2026-12-11T01:00:00.000Z', endAt: '2026-12-11T02:00:00.000Z' },
      excluded: true,
    },
  ],
  revision: 4,
}

/** Next week with two days and a half off. */
export const availabilityOutlookFixture: AvailabilityOutlook = {
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  scheduledMinutes: 2400,
  timeOffMinutes: 1200,
  availableMinutes: 1200,
  days: [
    { date: '2026-12-07', scheduledMinutes: 480, timeOffMinutes: 0, availableMinutes: 480 },
    { date: '2026-12-08', scheduledMinutes: 480, timeOffMinutes: 480, availableMinutes: 0 },
    { date: '2026-12-09', scheduledMinutes: 480, timeOffMinutes: 480, availableMinutes: 0 },
    { date: '2026-12-10', scheduledMinutes: 480, timeOffMinutes: 240, availableMinutes: 240 },
    { date: '2026-12-11', scheduledMinutes: 480, timeOffMinutes: 0, availableMinutes: 480 },
    { date: '2026-12-12', scheduledMinutes: 0, timeOffMinutes: 0, availableMinutes: 0 },
    { date: '2026-12-13', scheduledMinutes: 0, timeOffMinutes: 0, availableMinutes: 0 },
  ],
  connections: calendarTimeOffConnectionsFixture,
}
