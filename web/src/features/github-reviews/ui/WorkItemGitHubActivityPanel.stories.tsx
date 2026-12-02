import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { workItemGitHubActivityFixture } from '../fixtures'
import { WorkItemGitHubActivityPanel } from './WorkItemGitHubActivityPanel'

const meta = {
  title: 'WorkItems/GitHubActivityPanel',
  component: WorkItemGitHubActivityPanel,
  args: {
    activity: workItemGitHubActivityFixture,
    isLoading: false,
    hasLoadError: false,
    t: createTranslator('ja'),
    formatDateTime: (value: string) => value.slice(0, 16).replace('T', ' '),
    onReload: fn(),
  },
} satisfies Meta<typeof WorkItemGitHubActivityPanel>

export default meta

/** Story type for the Work Item GitHub activity panel. */
type Story = StoryObj<typeof meta>

/** Items that mention the Work Item key, with more than the listing shows. */
export const WithActivity: Story = {}

/** No item mentions the key yet. */
export const Empty: Story = { args: { activity: { items: [] } } }

/** The listing failed to load. */
export const LoadError: Story = { args: { activity: undefined, hasLoadError: true } }
