import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { MemoryRouter } from 'react-router'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import type { ProjectListRow } from '../model/projectAttention'
import { ProjectListView } from './ProjectListView'

/** Rows in list order, one per group, with the first crossing every threshold. */
const rows: ProjectListRow[] = [
  {
    key: 'core-team/refero',
    teamId: 'core-team',
    teamName: 'コアチーム',
    projectId: 'refero',
    projectName: 'Refero',
    lifecycleState: 'active',
    ownerName: '佐藤 花子',
    health: 'off-track',
    progress: 42,
    delayDays: 5,
    budgetPercent: 96,
    updateState: 'stale',
    latestUpdateAt: '2026-11-10T09:00:00.000Z',
    reasons: [
      { kind: 'delay', days: 5 },
      { kind: 'budget', percent: 96 },
      { kind: 'update', state: 'stale' },
      { kind: 'health', health: 'off-track' },
    ],
    group: 'attention',
  },
  {
    key: 'design-team/brand-refresh',
    teamId: 'design-team',
    teamName: 'デザインチーム',
    projectId: 'brand-refresh',
    projectName: 'ブランド刷新',
    lifecycleState: 'active',
    health: 'at-risk',
    progress: 70,
    delayDays: 1,
    updateState: 'current',
    latestUpdateAt: '2026-12-01T09:00:00.000Z',
    reasons: [{ kind: 'health', health: 'at-risk' }, { kind: 'risk', severity: 'high' }],
    group: 'attention',
  },
  {
    key: 'core-team/onboarding',
    teamId: 'core-team',
    teamName: 'コアチーム',
    projectId: 'onboarding',
    projectName: '顧客オンボーディング',
    lifecycleState: 'approved',
    ownerName: '鈴木 一郎',
    health: 'on-track',
    progress: 15,
    budgetPercent: 20,
    updateState: 'current',
    latestUpdateAt: '2026-12-02T09:00:00.000Z',
    reasons: [],
    group: 'running',
  },
  {
    key: 'core-team/mobile',
    teamId: 'core-team',
    teamName: 'コアチーム',
    projectId: 'mobile',
    projectName: 'モバイルアプリ',
    lifecycleState: 'proposed',
    health: 'unknown',
    updateState: 'not-configured',
    reasons: [],
    group: 'proposed',
  },
  {
    key: 'core-team/legacy',
    teamId: 'core-team',
    teamName: 'コアチーム',
    projectId: 'legacy',
    projectName: '旧システム移行',
    lifecycleState: 'closed',
    health: 'on-track',
    progress: 100,
    updateState: 'not-configured',
    reasons: [],
    group: 'closed',
  },
]

/**
 * Keeps the filter text in story state so typing in the search box filters the rows, while the
 * `onQueryChange` spy still records every change.
 *
 * @param props - List props; `query` is the initial filter text.
 * @returns The list with controlled filter text.
 */
function ProjectListViewHarness(props: ComponentProps<typeof ProjectListView>) {
  const { onQueryChange } = props
  const [query, setQuery] = useState(props.query)
  return (
    <ProjectListView
      {...props}
      onQueryChange={(next) => {
        setQuery(next)
        onQueryChange(next)
      }}
      query={query}
    />
  )
}

/** Storybook metadata of the Project list, with one row per group and no failures. */
const meta = {
  title: 'Projects/ProjectListView',
  component: ProjectListView,
  render: (args) => <ProjectListViewHarness {...args} />,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <Story />
      </MemoryRouter>
    ),
  ],
  args: {
    failedTeamNames: [],
    hiddenProjectCount: 0,
    locale: 'ja',
    onQueryChange: fn(),
    onRetry: fn(),
    query: '',
    rows,
    t: createTranslator('ja'),
    tooLargeTeamNames: [],
    tooManyTeams: false,
  },
} satisfies Meta<typeof ProjectListView>

export default meta

/** A story of the Project list. */
type Story = StoryObj<typeof meta>

/** Projects that cross a threshold come first and show the crossed values strongly. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const links = canvas.getAllByRole('link')
    await expect(links.map((link) => link.textContent)).toEqual([
      'Refero',
      'ブランド刷新',
      '顧客オンボーディング',
      'モバイルアプリ',
      '旧システム移行',
    ])
    await expect(canvas.getByTestId('project-list-group-attention')).toHaveTextContent('5 日遅れ')
  },
}

/** A reader who may archive Projects sees an archive button on each row and confirms first. */
export const Archivable: Story = {
  args: { onArchiveProject: fn(async () => undefined) },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Referoをアーカイブ' }))
    const dialog = within(canvasElement.ownerDocument.body).getByRole('dialog', { name: 'プロジェクトをアーカイブ' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'アーカイブ' }))
    await expect(args.onArchiveProject).toHaveBeenCalledWith(rows[0])
  },
}

/** Hidden Projects appear only as a count, and Teams that could not be read are named. */
export const PartlyRead: Story = {
  args: {
    failedTeamNames: ['デザインチーム'],
    hiddenProjectCount: 3,
    tooLargeTeamNames: ['営業チーム'],
  },
}

/** Health and updates could not be read, so the list says its order may be incomplete and offers a retry. */
export const PlanningFailed: Story = {
  args: { planningFailed: true },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '再読み込み' }))
    await expect(args.onRetry).toHaveBeenCalled()
  },
}

/** A Team's Factory board could not be read, so Agent Run failures may be missing. */
export const AgentRunsFailed: Story = {
  args: { agentRunsFailed: true },
}

/** A Team's Factory board was read only up to its bound, so the list says failures may be missing without offering a retry. */
export const AgentRunsTruncated: Story = {
  args: { agentRunsTruncated: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/一部しか読めていない/)).toBeVisible()
    await expect(canvas.queryByRole('button', { name: '再読み込み' })).toBeNull()
  },
}

/** Updates could not be read yet, so a Project without a date shows a dash instead of "none". */
export const UpdatesUnknown: Story = {
  args: { rows: rows.filter((row) => row.latestUpdateAt === undefined).map((row) => ({ ...row, updateUnknown: true })) },
}

/** Costs in another currency were left out of a budget, so the budget cell says so. */
export const BudgetOtherCurrency: Story = {
  args: { rows: rows.map((row) => (row.budgetPercent === undefined ? row : { ...row, budgetHasOtherCurrencyCost: true })) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByText('他通貨のコストは含みません').length).toBeGreaterThan(0)
  },
}

/** The filter text matches no Project. */
export const NoMatch: Story = {
  args: { query: '存在しない' },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const search = canvas.getByRole('searchbox')
    await expect(search).toHaveValue('存在しない')
    await expect(canvas.queryByRole('link', { name: 'Refero' })).toBeNull()
    await expect(canvas.getByText('条件に合うプロジェクトはありません。')).toBeVisible()
    await userEvent.clear(search)
    await expect(args.onQueryChange).toHaveBeenLastCalledWith('')
    await expect(canvas.getByRole('link', { name: 'Refero' })).toBeVisible()
  },
}

/** The Workspace has no Project yet. */
export const Empty: Story = {
  args: { rows: [] },
}

/** At phone width the metrics wrap to two columns. */
export const Mobile: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/** English labels. */
export const English: Story = {
  args: { locale: 'en', t: createTranslator('en') },
}
