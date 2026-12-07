import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { issueCollaborationControllerFixture } from '../fixtures'
import { IssueWatchToggle } from './IssueWatchToggle'

const t = createTranslator('ja')

/** Storybook metadata for the Work Item watch button used by the timeline and the page header. */
const meta = {
  title: 'Application/Issues/Watch Toggle',
  component: IssueWatchToggle,
  args: {
    controller: issueCollaborationControllerFixture,
    t,
  },
} satisfies Meta<typeof IssueWatchToggle>

export default meta

/** Story type for the Work Item watch button. */
type Story = StoryObj<typeof meta>

/** Automatically watching, with the reason in the tooltip and the watcher count. */
export const Watching: Story = {
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByTestId('issue-watch-toggle')
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(button).toHaveTextContent('4')
  },
}

/** Not watching yet. */
export const NotWatching: Story = {
  args: {
    controller: {
      ...issueCollaborationControllerFixture,
      watch: { ...issueCollaborationControllerFixture.watch, automatic: false, reasons: [], subscribed: false },
    },
  },
}

/** Disabled while the surrounding panel is read-only. */
export const Disabled: Story = {
  args: { disabled: true },
}
