import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { calendarTimeOffConnectionsFixture, myCalendarTimeOffFixture } from '../fixtures'
import { formatCalendarTimeOffSpan } from '../model/calendarTimeOffDisplay'
import { CalendarTimeOffPanel } from './CalendarTimeOffPanel'

/** Formats a timestamp in Japan time for stable stories. */
const formatter = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo' })

/** Storybook metadata for the calendar time-off settings panel. */
const meta = {
  title: 'Settings/CalendarTimeOffPanel',
  component: CalendarTimeOffPanel,
  args: {
    data: myCalendarTimeOffFixture,
    isLoading: false,
    hasLoadError: false,
    formatDateTime: (value: string) => formatter.format(new Date(value)),
    formatSpan: (entry) => formatCalendarTimeOffSpan(entry.span, 'ja', '終日', 'Asia/Tokyo'),
    t: createTranslator('ja'),
    onRefresh: fn(),
    onReload: fn(),
    onSetExcluded: fn(),
    onConnectGoogle: fn(),
    onDisconnectGoogle: fn(),
  },
} satisfies Meta<typeof CalendarTimeOffPanel>

export default meta

/** Story of the calendar time-off settings panel. */
type Story = StoryObj<typeof meta>

/** Both calendars read, with one event excluded. */
export const Connected: Story = {}

/** Google not connected yet, and Outlook not set up by the organization. */
export const NotConnected: Story = {
  args: {
    data: {
      connections: [
        { source: 'outlook-calendar', mode: 'organization', status: 'not-connected' },
        { source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true },
      ],
      entries: [],
      revision: 0,
    },
  },
}

/** Google needs the member to connect again, in English. */
export const NeedsReauth: Story = {
  args: {
    data: {
      ...myCalendarTimeOffFixture,
      connections: [
        calendarTimeOffConnectionsFixture[0]!,
        { ...calendarTimeOffConnectionsFixture[1]!, status: 'needs-reauth' },
      ],
    },
    formatSpan: (entry) => formatCalendarTimeOffSpan(entry.span, 'en', 'All day', 'Asia/Tokyo'),
    t: createTranslator('en'),
  },
}

/** A read was asked for less than a minute after the last one. */
export const TooSoon: Story = {
  args: { notice: 'too-soon' },
}

/** The calendars could not be loaded. */
export const LoadError: Story = {
  args: { data: undefined, hasLoadError: true },
}
