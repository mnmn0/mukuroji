import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../shared/i18n/i18n'
import { HelpWorkspaceView } from './HelpWorkspaceView'

const meta = {
  args: {
    t: createTranslator('ja'),
    teamId: 'core-team',
    showCodingAgentGuide: true,
    webBuild: { commitSha: '0123456789abcdef0123456789abcdef01234567' },
  },
  component: HelpWorkspaceView,
  decorators: [
    (Story) => (
      <MemoryRouter initialEntries={['/help']}>
        <main className="min-h-screen bg-[var(--workbench-page)] p-6 max-[720px]:p-3">
          <div className="mx-auto max-w-5xl">
            <Story />
          </div>
        </main>
      </MemoryRouter>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
  },
  title: 'Application/Workspace/Help',
} satisfies Meta<typeof HelpWorkspaceView>

/** Storybook metadata for the Workspace help navigation view. */
export default meta

/** Story type for the Workspace help navigation view. */
type Story = StoryObj<typeof meta>

/** Japanese Help page by role with Team-linked screens, the coding agent role, and the recorded build SHA. */
export const Default: Story = {}

/** English Help page by role with Team-linked screens. */
export const English: Story = {
  args: {
    t: createTranslator('en'),
  },
}

/** Local or test build made without a recorded commit SHA. */
export const UnrecordedBuild: Story = {
  args: {
    webBuild: { commitSha: undefined },
  },
}

/** Member who belongs to no Team: Team-linked screens are left out of each role. */
export const WithoutTeam: Story = {
  args: {
    teamId: undefined,
  },
}

/** Workspace without the Software factory: the coding agent role is left out. */
export const WithoutSoftwareFactory: Story = {
  args: {
    showCodingAgentGuide: false,
  },
}
