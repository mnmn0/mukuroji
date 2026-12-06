import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectTabPath } from '../../shared/routing/paths'
import { ProjectTabsHeader } from './ProjectTabsHeader'

/** Storybook metadata for the Project tab header. */
const meta = {
  title: 'Projects/ProjectTabsHeader',
  component: ProjectTabsHeader,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
  args: {
    activeTab: 'overview',
    createTabHref: (tab) => createProjectTabPath('refero', 'core-team', tab),
    projectName: 'Refero',
    t: createTranslator('ja'),
    teamName: 'コアチーム',
  },
} satisfies Meta<typeof ProjectTabsHeader>

export default meta

/** A ProjectTabsHeader story. */
type Story = StoryObj<typeof meta>

/** The overview tab is open; the eight tabs sit under the Project name. */
export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByRole('link')).toHaveLength(8)
    await expect(canvas.getByRole('link', { name: '概要' })).toHaveAttribute('aria-current', 'page')
  },
}

/** The plan tab is open. */
export const Plan: Story = {
  args: { activeTab: 'plan' },
}

/** At phone width the tabs scroll sideways instead of wrapping. */
export const Mobile: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  args: { activeTab: 'members' },
}

/** English labels. */
export const English: Story = {
  args: { t: createTranslator('en'), teamName: 'Core team' },
}
