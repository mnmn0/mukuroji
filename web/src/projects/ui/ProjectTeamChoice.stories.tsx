import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { projectDirectoryFixtures } from '../fixtures'
import { listProjectTeams } from '../model/projectTabs'
import { ProjectTeamChoice } from './ProjectTeamChoice'

const meta = {
  title: 'Projects/ProjectTeamChoice',
  component: ProjectTeamChoice,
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
    projectId: 'shared-launch',
    tab: 'records',
    options: listProjectTeams(projectDirectoryFixtures, 'shared-launch'),
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof ProjectTeamChoice>

/** Team choice Storybook metadata. */
export default meta

/** Story type for Team choice examples. */
type Story = StoryObj<typeof meta>

/** Two Teams list the Project and the link names neither, so each is offered. */
export const SeveralTeams: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: 'コアチーム / 共通ローンチ' }))
      .toHaveAttribute('href', '/projects/shared-launch/records?teamId=core-team')
    await expect(canvas.getByRole('link', { name: 'デザインチーム / 共通ローンチ' }))
      .toHaveAttribute('href', '/projects/shared-launch/records?teamId=design-team')
  },
}

/** No readable Team lists the Project. */
export const ProjectNotFound: Story = {
  args: { projectId: 'missing', options: [] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('このプロジェクトは見つかりませんでした。')
  },
}

/** Long Team and Project names wrap instead of widening the page. */
export const LongNames: Story = {
  args: {
    projectId: 'platform-migration',
    options: [
      {
        team: { id: 'infra', name: 'インフラストラクチャとプラットフォーム基盤の運用チーム', projects: [] },
        project: { id: 'platform-migration', name: '全社共通プラットフォームの段階的な移行と旧基盤の撤去プロジェクト' },
      },
      {
        team: { id: 'apps', name: 'Customer-facing Applications and Integrations Team', projects: [] },
        project: { id: 'platform-migration', name: 'Company-wide platform migration and legacy decommissioning' },
      },
    ],
  },
}

/** The same choice in English. */
export const English: Story = {
  args: { tab: 'documents', t: createTranslator('en') },
}
