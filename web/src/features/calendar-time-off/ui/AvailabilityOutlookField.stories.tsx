import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { availabilityOutlookFixture } from '../fixtures'
import { AvailabilityOutlookField } from './AvailabilityOutlookField'

/** Storybook metadata for the read-only availability outlook field. */
const meta = {
  title: 'Time/AvailabilityOutlookField',
  component: AvailabilityOutlookField,
  args: {
    outlook: availabilityOutlookFixture,
    hasLoadError: false,
    locale: 'ja',
    t: createTranslator('ja'),
    onReload: fn(),
  },
} satisfies Meta<typeof AvailabilityOutlookField>

export default meta

/** Story of the availability outlook field. */
type Story = StoryObj<typeof meta>

/** Next week with time off read from the calendars. */
export const WithTimeOff: Story = {}

/** No calendar connected, in English. */
export const NoCalendar: Story = {
  args: {
    outlook: {
      ...availabilityOutlookFixture,
      timeOffMinutes: 0,
      availableMinutes: 2400,
      days: availabilityOutlookFixture.days.map((day) => ({ ...day, timeOffMinutes: 0, availableMinutes: day.scheduledMinutes })),
      connections: [
        { source: 'outlook-calendar', mode: 'organization', status: 'not-connected' },
        { source: 'google-calendar', mode: 'member', status: 'not-connected' },
      ],
    },
    locale: 'en',
    t: createTranslator('en'),
  },
}

/** A calendar needs reconnecting, so only the time off read before counts. */
export const StaleCalendar: Story = {
  args: {
    outlook: {
      ...availabilityOutlookFixture,
      connections: [
        { source: 'outlook-calendar', mode: 'organization', status: 'not-connected' },
        { source: 'google-calendar', mode: 'member', status: 'needs-reauth', accountName: 'one@gmail.com' },
      ],
    },
  },
}

/** The outlook could not be loaded. */
export const LoadError: Story = {
  args: { outlook: undefined, hasLoadError: true },
}
