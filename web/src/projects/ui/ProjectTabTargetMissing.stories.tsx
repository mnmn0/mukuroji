import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { ProjectTabTargetMissing } from './ProjectTabTargetMissing'

/** Storybook metadata for the notice shown when a Project tab cannot resolve its Project. */
const meta = {
  title: 'Projects/ProjectTabTargetMissing',
  component: ProjectTabTargetMissing,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
  args: {
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof ProjectTabTargetMissing>

export default meta

/** A ProjectTabTargetMissing story. */
type Story = StoryObj<typeof meta>

/** The link names no Team and several Teams use the Project ID. */
export const Ambiguous: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: 'プロジェクト一覧を開く' })).toHaveAttribute('href', '/projects')
  },
}
