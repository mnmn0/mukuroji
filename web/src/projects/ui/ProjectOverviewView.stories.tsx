import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, fn, userEvent, within } from 'storybook/test'
import { factoryBoardFixture } from '../../features/factory-board/fixtures'
import { planningSnapshotFixture } from '../../planning/fixtures'
import { createPlanningLabels } from '../../planning/ui/labels'
import { createTranslator } from '../../shared/i18n/i18n'
import { referoTaskFixtures } from '../../tasks/fixtures'
import { projectDirectoryFixtures, projectRaidLogFixtures } from '../fixtures'
import {
  findProjectOverviewUpdateTarget,
  selectProjectOverviewSchedule,
  summarizeProjectOverviewAgentRuns,
  summarizeProjectOverviewRaid,
  summarizeProjectOverviewWorkItems,
} from '../model/projectOverview'
import { createProjectOverviewDraftPhrases, selectProjectOverviewActivity } from '../model/projectOverviewStatus'
import { ProjectOverviewView } from './ProjectOverviewView'

const coreTeam = projectDirectoryFixtures[0]

const meta = {
  title: 'Application/Projects/Project Overview',
  component: ProjectOverviewView,
  args: {
    activity: selectProjectOverviewActivity(referoTaskFixtures, 'core-team'),
    agentRuns: summarizeProjectOverviewAgentRuns(factoryBoardFixture, 'refero'),
    budgetPercent: 92,
    draftPhrases: createProjectOverviewDraftPhrases(createTranslator('ja')),
    maxDelayDays: 4,
    isPlanningError: false,
    isPlanningLoading: false,
    isWorkItemsLoading: false,
    locale: 'ja',
    project: {
      ...coreTeam.projects[0],
      lifecycleState: 'active',
      charter: {
        code: 'REF',
        owner: { userId: 'lead', displayName: '佐藤 リード' },
        plannedStartDate: '2026-06-01',
        plannedEndDate: '2026-09-30',
      },
    },
    raid: summarizeProjectOverviewRaid(projectRaidLogFixtures, '2026-06-10'),
    schedule: selectProjectOverviewSchedule(planningSnapshotFixture.entities, 'core-team', 'refero'),
    t: createTranslator('ja'),
    team: coreTeam,
    updateComposer: { labels: createPlanningLabels('ja'), onPublish: fn(async () => undefined) },
    updateTarget: findProjectOverviewUpdateTarget(planningSnapshotFixture.updateTargets, 'core-team', 'refero'),
    workItemSummary: summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', new Date('2026-06-10T00:00:00.000Z')),
  },
  decorators: [(Story) => (
    <MemoryRouter>
      <div className="bg-[var(--workbench-canvas)] p-4">
        <Story />
      </div>
    </MemoryRouter>
  )],
} satisfies Meta<typeof ProjectOverviewView>

/** Project overview with the overall state, collected problems, current activity, and the drafted update. */
export default meta

/** Story variants of the Project overview. */
type Story = StoryObj<typeof meta>

/** Every section loaded on a desktop width; crossed thresholds lead the problems. */
export const Desktop: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('project-overview-problem-delay')).toHaveAttribute('href', '/projects/refero/plan?teamId=core-team')
    await expect(canvas.getByTestId('project-overview-problem-budget')).toHaveAttribute('href', '/projects/refero/budget?teamId=core-team')
    await expect(canvas.getByTestId('project-overview-state-budget')).toHaveTextContent('92%')
    await expect(canvas.getByTestId('project-overview-problem-update')).toHaveAttribute('href', '#project-overview-draft')
    await expect(canvas.getByRole('link', { name: '進捗報告を開く' }))
      .toHaveAttribute('href', '/planning/portfolio?targetType=project&teamId=core-team&projectId=refero')
    await expect(canvas.getByRole('link', { name: 'エージェントを開く' }))
      .toHaveAttribute('href', '/teams/core-team/factory')
    await expect(canvas.getByRole('button', { name: '更新を公開' })).toBeEnabled()
  },
}

/** Every section loaded on a desktop width, without interaction checks, for the visual regression suite. */
export const AllWidgets: Story = {}

/** Every section loaded on a 390px phone width. */
export const Phone: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/** Failed reads are named under the problems, each with a retry, so nothing looks fine by mistake. */
export const PartialFailure: Story = {
  args: {
    activity: undefined,
    agentRuns: undefined,
    agentRunsError: 'load',
    budgetPercent: undefined,
    maxDelayDays: undefined,
    raid: undefined,
    raidError: 'load',
    isPlanningError: true,
    schedule: undefined,
    updateComposer: undefined,
    workItemSummary: undefined,
    workItemsError: 'limit',
  },
}

/** The Project log failed to load, so the overview writes no draft rather than claim there is no risk. */
export const DraftUnavailable: Story = {
  args: {
    raid: undefined,
    raidError: 'load',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByRole('button', { name: '更新を公開' })).toBeNull()
  },
}

/** The last publish failed, so the reason stays above the draft the manager can publish again. */
export const PublishFailed: Story = {
  args: {
    updateComposer: {
      labels: createPlanningLabels('ja'),
      onPublish: fn(async () => undefined),
      errorMessage: 'ほかの人が先に計画を変更しました。内容を確かめてからもう一度公開してください。',
    },
  },
}

/** A published update is not offered again; the manager starts the next draft on purpose. */
export const Published: Story = {
  args: {
    updateComposer: { labels: createPlanningLabels('ja'), onPublish: fn(async () => undefined) },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '更新を公開' }))
    await expect(await canvas.findByTestId('project-overview-draft-published')).toHaveTextContent('近況を公開しました。')
    await expect(args.updateComposer?.onPublish).toHaveBeenCalledTimes(1)
    await expect(canvas.queryByRole('button', { name: '更新を公開' })).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: '次の下書きを始める' }))
    await expect(canvas.getByRole('button', { name: '更新を公開' })).toBeVisible()
  },
}

/** Refero's update target from the Planning fixture. */
const referoUpdateTarget = findProjectOverviewUpdateTarget(planningSnapshotFixture.updateTargets, 'core-team', 'refero')

/** Refero's Work Item summary from the task fixtures. */
const referoWorkItemSummary = summarizeProjectOverviewWorkItems(
  referoTaskFixtures,
  'core-team',
  new Date('2026-06-10T00:00:00.000Z'),
)

/** A reader who may not see the Project's costs gets no budget value, and no source shows a problem. */
export const OnTrack: Story = {
  args: {
    budgetPercent: undefined,
    hasScheduleBaseline: true,
    maxDelayDays: 0,
    raid: undefined,
    showAgentRuns: false,
    updateTarget: referoUpdateTarget ? { ...referoUpdateTarget, updateState: 'current' } : undefined,
    workItemSummary: { ...referoWorkItemSummary, overdueCount: 0, blockedCount: 0 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('project-overview-state-delay')).toHaveTextContent('予定どおり')
    await expect(canvas.getByText('いま目立った問題はありません。')).toBeVisible()
  },
}

/** Without a schedule baseline the delay cannot be measured, so it is not shown as on schedule. */
export const NoBaseline: Story = {
  args: {
    hasScheduleBaseline: false,
    maxDelayDays: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('project-overview-state-delay')).toHaveTextContent('ベースライン未設定のため比べられません')
  },
}

/** A reader who may not publish sees the draft but cannot publish it. */
export const ReadOnlyDraft: Story = {
  args: {
    updateComposer: { labels: createPlanningLabels('ja') },
  },
}

/** Customers linked by Customer Requests appear in the profile and open their Customer page. */
export const WithLinkedCustomers: Story = {
  args: {
    linkedCustomers: [
      { customerId: 'acme', name: 'Acme Corporation', requestCount: 2 },
      { customerId: 'globex', name: 'Globex', requestCount: 1 },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: 'Acme Corporation' })).toHaveAttribute('href', '/customers/acme')
    await expect(canvas.getByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/customers/globex')
  },
}

/** A failed Customer link read is shown as such, with a retry, instead of hiding the entry. */
export const LinkedCustomersError: Story = {
  args: {
    linkedCustomersError: true,
    onRetryLinkedCustomers: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const entry = within(within(canvasElement).getByTestId('project-overview-customers-error'))
    await expect(entry.getByRole('alert')).toHaveTextContent('顧客の紐づけを読み込めませんでした。')
    await userEvent.click(entry.getByRole('button', { name: '再読み込み' }))
    await expect(args.onRetryLinkedCustomers).toHaveBeenCalled()
  },
}
