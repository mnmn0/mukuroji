import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../../shared/i18n/i18n'
import { GoogleCalendarCallbackView } from './GoogleCalendarCallbackView'

/** Storybook metadata for the Google Calendar callback view, wrapped in a router for its link. */
const meta = {
  title: 'Settings/GoogleCalendarCallbackView',
  component: GoogleCalendarCallbackView,
  args: {
    failed: false,
    settingsPath: '/settings#settings-calendar-integration',
    t: createTranslator('ja'),
  },
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
} satisfies Meta<typeof GoogleCalendarCallbackView>

export default meta

/** Story of the Google Calendar callback view. */
type Story = StoryObj<typeof meta>

/**
 * Completing the connection, also shown when the page is mounted again after the shared Workspace
 * error view and finishes the callback it read before.
 */
export const Completing: Story = {}

/** The connection could not be completed, with a link back to settings. */
export const Failed: Story = {
  args: { failed: true },
}
