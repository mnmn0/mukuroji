import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { ProjectCharterSection } from './ProjectCharterSection'

const meta = {
  title: 'Projects/ProjectCharterSection',
  component: ProjectCharterSection,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <div className="max-w-3xl bg-[var(--workbench-bg)] p-6 max-[680px]:p-3">
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
  args: {
    canDecideProposal: false,
    canEdit: true,
    canMutate: true,
    // The charter is not read here, so the story shows only what the section adds to the panel.
    enabled: false,
    members: [],
    projectId: 'refero',
    t: createTranslator('ja'),
    teamId: 'core-team',
  },
} satisfies Meta<typeof ProjectCharterSection>

/** Project charter section Storybook metadata. */
export default meta

/** Story type for Project charter section examples. */
type Story = StoryObj<typeof meta>

/** The Workspace members failed to load: the section says why and reads them again on request. */
export const MembersFailed: Story = {
  args: {
    onRetryMembers: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const warning = canvas.getByTestId('project-charter-members-error')
    await expect(warning).toHaveTextContent('Workspace のメンバー')
    await userEvent.click(within(warning).getByRole('button'))
    await expect(args.onRetryMembers).toHaveBeenCalledTimes(1)
  },
}

/** The members are in: no warning is shown above the panel. */
export const MembersLoaded: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByTestId('project-charter-members-error')).toBeNull()
  },
}
