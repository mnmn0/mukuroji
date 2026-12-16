import type { Meta, StoryObj } from '@storybook/react-vite'
import type { AnalyticsFilter } from '@mukuroji/contracts'
import { expect, fn, userEvent, within } from 'storybook/test'
import { AnalyticsWorkbench } from '../../analytics/ui/AnalyticsWorkbench'
import {
  analyticsEvidenceFixture,
  analyticsFilterFixture,
  analyticsReportFixtures,
  analyticsSnapshotFixture,
  analyticsSnapshotRecordFixture,
  analyticsWidgetFixtures,
} from '../../analytics/fixtures'
import { projectDirectoryFixtures } from '../../projects/fixtures'

const customFieldGroupingWidgets = analyticsWidgetFixtures.map((widget) =>
  widget.id === 'chart-cycle-time'
    ? {
        ...widget,
        groupBy: {
          customFieldId: 'impact',
          dimension: 'custom-field' as const,
        },
      }
    : widget)

const namedGroupWidgets = analyticsWidgetFixtures.map((widget) =>
  widget.id === 'chart-cycle-time'
    ? { ...widget, groupBy: { dimension: 'assignee' as const } }
    : widget)

/** Assignee groups keyed by member key, with one group of unassigned Work Items. */
const namedGroupSnapshot = {
  ...analyticsSnapshotFixture,
  widgets: analyticsSnapshotFixture.widgets.map((result) =>
    result.widgetId === 'chart-cycle-time'
      ? {
          ...result,
          groups: [
            { key: 'sato@example.com', label: 'sato@example.com', sampleSize: 12, value: 24.5 },
            { key: 'kato@example.com', label: 'kato@example.com', sampleSize: 9, value: 31.2 },
            { key: '', label: 'Unassigned', sampleSize: 4, value: 40.8 },
          ],
        }
      : result),
}

/** Members whose names replace member keys; one has no name and shows the email. */
const namedGroupMembers = [
  { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
  { id: 'kato@example.com', email: 'kato@example.com' },
]

const priorityGroupWidgets = analyticsWidgetFixtures.map((widget) =>
  widget.id === 'chart-cycle-time'
    ? { ...widget, groupBy: { dimension: 'priority' as const } }
    : widget)

/** Priority groups keyed by the stored priority value. */
const priorityGroupSnapshot = {
  ...analyticsSnapshotFixture,
  widgets: analyticsSnapshotFixture.widgets.map((result) =>
    result.widgetId === 'chart-cycle-time'
      ? {
          ...result,
          groups: [
            { key: 'high', label: 'high', sampleSize: 6, value: 18.2 },
            { key: 'medium', label: 'medium', sampleSize: 11, value: 27.4 },
            { key: 'low', label: 'low', sampleSize: 5, value: 35.9 },
          ],
        }
      : result),
}

const milestoneGroupWidgets = analyticsWidgetFixtures.map((widget) =>
  widget.id === 'chart-cycle-time'
    ? { ...widget, groupBy: { dimension: 'milestone' as const } }
    : widget)

/** Milestone groups carry the entity title; Work Items outside a readable Milestone are unset. */
const milestoneGroupSnapshot = {
  ...analyticsSnapshotFixture,
  widgets: analyticsSnapshotFixture.widgets.map((result) =>
    result.widgetId === 'chart-cycle-time'
      ? {
          ...result,
          groups: [
            { key: 'milestone-beta', label: 'β リリース', sampleSize: 8, value: 22.1 },
            { key: 'milestone-ga', label: 'GA', sampleSize: 10, value: 29.6 },
            { key: '', label: 'Unassigned', sampleSize: 3, value: 41.3 },
          ],
        }
      : result),
}

/** SPI, CPI by Project, and EAC by Project of the Projects the viewer manages (ADR 0110). */
const earnedValueWidgets = [
  { id: 'evm-spi', type: 'metric' as const, title: 'SPI', metric: 'evm-spi' as const, size: 'small' as const },
  { id: 'evm-cpi', type: 'chart' as const, title: 'CPI', metric: 'evm-cpi' as const, visualization: 'bar' as const, groupBy: { dimension: 'project' as const } },
  { id: 'evm-eac', type: 'table' as const, title: 'EAC', metric: 'evm-eac' as const, groupBy: { dimension: 'project' as const }, size: 'large' as const },
]

/** Widgets of the Work Item cost and Agent Run outcome metrics of the AI-driven development scorecard. */
const workItemCostWidgets = [
  { id: 'unit-cost', type: 'metric' as const, title: 'Economics · Work Item 単価（中央値）', metric: 'work-item-unit-cost' as const, aggregation: 'median' as const, size: 'small' as const },
  { id: 'agent-cost', type: 'metric' as const, title: 'Economics · Work Item あたりの AI コスト', metric: 'work-item-agent-cost' as const, size: 'small' as const },
  { id: 'autonomy', type: 'metric' as const, title: 'Autonomy · 自律完遂率', metric: 'agent-autonomy-rate' as const, size: 'small' as const },
]

/** Base widget result the scorecard results copy their shape from. */
const [scorecardBaseResult] = analyticsSnapshotFixture.widgets

/** Snapshot of the scorecard widgets in a yen Workspace, with one Team the viewer does not manage left out. */
const workItemCostSnapshot = scorecardBaseResult === undefined
  ? analyticsSnapshotFixture
  : {
      ...analyticsSnapshotFixture,
      widgets: [
        {
          ...scorecardBaseResult,
          widgetId: 'unit-cost',
          metric: 'work-item-unit-cost' as const,
          definition: { ...scorecardBaseResult.definition, key: 'work-item-unit-cost' as const, label: 'Work Item unit cost', unit: 'money' as const },
          value: 48_000,
          sampleSize: 12,
          series: [],
          groups: [],
          rows: [],
          currency: 'JPY',
          warnings: [
            '1 Work Item(s) of Teams whose costs you may not see were left out.',
            'The AI cost is in US dollars and is not added to this currency; see the Work Item AI cost.',
          ],
        },
        {
          ...scorecardBaseResult,
          widgetId: 'agent-cost',
          metric: 'work-item-agent-cost' as const,
          definition: { ...scorecardBaseResult.definition, key: 'work-item-agent-cost' as const, label: 'Work Item AI cost', unit: 'usd' as const },
          value: 3.25,
          sampleSize: 12,
          series: [],
          groups: [],
          rows: [],
          warnings: [],
        },
        {
          ...scorecardBaseResult,
          widgetId: 'autonomy',
          metric: 'agent-autonomy-rate' as const,
          definition: { ...scorecardBaseResult.definition, key: 'agent-autonomy-rate' as const, label: 'Agent autonomous completion rate', unit: 'percent' as const },
          value: 62.5,
          sampleSize: 16,
          series: [],
          groups: [],
          rows: [],
          warnings: ['2 Agent Run(s) were left out because their Work Item has more runs or reports than one read returns.'],
        },
      ],
    }

/** Base widget result the earned value results copy their shape from. */
const [earnedValueBaseResult] = analyticsSnapshotFixture.widgets

/** Snapshot of the earned value widgets, with one Project the viewer does not manage left out. */
const earnedValueSnapshot = earnedValueBaseResult === undefined
  ? analyticsSnapshotFixture
  : {
      ...analyticsSnapshotFixture,
      widgets: [
        {
          ...earnedValueBaseResult,
          widgetId: 'evm-spi',
          metric: 'evm-spi' as const,
          definition: { ...earnedValueBaseResult.definition, key: 'evm-spi' as const, label: 'SPI', unit: 'index' as const },
          value: 0.83,
          sampleSize: 2,
          series: [],
          groups: [],
          rows: [],
          warnings: ['1 Project(s) you do not manage were left out of the earned value.'],
        },
        {
          ...earnedValueBaseResult,
          widgetId: 'evm-cpi',
          metric: 'evm-cpi' as const,
          definition: { ...earnedValueBaseResult.definition, key: 'evm-cpi' as const, label: 'CPI', unit: 'index' as const },
          value: 0.96,
          sampleSize: 2,
          series: [],
          groups: [
            { key: 'core-team\0refero', label: 'refero', value: 1.25, sampleSize: 1 },
            { key: 'core-team\0product-roadmap', label: 'product-roadmap', value: 0.5, sampleSize: 1 },
          ],
          rows: [],
          warnings: [],
        },
        {
          ...earnedValueBaseResult,
          widgetId: 'evm-eac',
          metric: 'evm-eac' as const,
          definition: { ...earnedValueBaseResult.definition, key: 'evm-eac' as const, label: 'EAC', unit: 'hours' as const },
          value: 312,
          sampleSize: 2,
          series: [],
          groups: [
            { key: 'core-team\0refero', label: 'refero', value: 160, sampleSize: 1 },
            { key: 'core-team\0product-roadmap', label: 'product-roadmap', value: 200, sampleSize: 1 },
          ],
          rows: [
            {
              id: 'core-team\0refero',
              label: 'refero',
              values: { teamId: 'core-team', projectId: 'refero', budgetAtCompletionHours: 200, plannedValueHours: 100, earnedValueHours: 100, actualHours: 80, value: 160 },
            },
            {
              id: 'core-team\0product-roadmap',
              label: 'product-roadmap',
              values: { teamId: 'core-team', projectId: 'product-roadmap', budgetAtCompletionHours: 100, plannedValueHours: 50, earnedValueHours: 25, actualHours: 50, value: 200 },
            },
          ],
          warnings: [],
        },
      ],
    }

/** Widgets of the investment metrics: the Capex share, the share by accounting group, and every figure by category. */
const investmentWidgets = [
  { id: 'capex-share', type: 'metric' as const, title: 'Capex の割合', metric: 'investment-share' as const, size: 'small' as const },
  { id: 'share-by-group', type: 'chart' as const, title: '会計区分ごとの割合', metric: 'investment-share' as const, visualization: 'bar' as const, groupBy: { dimension: 'investment-group' as const } },
  { id: 'by-category', type: 'table' as const, title: '投資区分ごとの人月', metric: 'investment-person-months' as const, size: 'large' as const },
]

/** Base widget result the investment results copy their shape from. */
const [investmentBaseResult] = analyticsSnapshotFixture.widgets

/** Snapshot of the investment widgets in a yen Workspace, with one Team the viewer does not manage as a whole left out. */
const investmentSnapshot = investmentBaseResult === undefined
  ? analyticsSnapshotFixture
  : {
      ...analyticsSnapshotFixture,
      widgets: [
        {
          ...investmentBaseResult,
          widgetId: 'capex-share',
          metric: 'investment-share' as const,
          definition: { ...investmentBaseResult.definition, key: 'investment-share' as const, label: 'Investment share', unit: 'percent' as const },
          value: 50,
          sampleSize: 2,
          series: [],
          groups: [],
          rows: [],
          warnings: ['1 Team(s) you do not manage as a whole were left out.'],
        },
        {
          ...investmentBaseResult,
          widgetId: 'share-by-group',
          metric: 'investment-share' as const,
          definition: { ...investmentBaseResult.definition, key: 'investment-share' as const, label: 'Investment share', unit: 'percent' as const },
          value: 100,
          sampleSize: 2,
          series: [],
          groups: [
            { key: 'capex', label: 'capex', value: 50, sampleSize: 2 },
            { key: 'opex', label: 'opex', value: 25, sampleSize: 1 },
            { key: 'unclassified', label: 'unclassified', value: 25, sampleSize: 1 },
          ],
          rows: [],
          warnings: [],
        },
        {
          ...investmentBaseResult,
          widgetId: 'by-category',
          metric: 'investment-person-months' as const,
          definition: { ...investmentBaseResult.definition, key: 'investment-person-months' as const, label: 'Person-months', unit: 'person-months' as const },
          value: 2,
          sampleSize: 2,
          series: [],
          groups: [],
          currency: 'JPY',
          rows: [
            { id: 'new-development', label: 'new-development', values: { investmentGroup: 'capex', hours: 160, personMonths: 1, share: 50, cost: 800_000 } },
            { id: 'operations', label: 'operations', values: { investmentGroup: 'opex', hours: 80, personMonths: 0.5, share: 25, cost: 300_000 } },
            { id: 'unclassified', label: 'unclassified', values: { investmentGroup: 'unclassified', hours: 80, personMonths: 0.5, share: 25, cost: 0 } },
          ],
          warnings: ['Cost recorded in USD was left out of the JPY cost.'],
        },
      ],
    }

const multipleFilters = {
  ...analyticsFilterFixture,
  assigneeUserIds: ['owner@example.com', 'reviewer@example.com'],
  customFields: [
    {
      fieldId: 'impact',
      operator: 'not-equals' as const,
      value: 'low',
    },
    {
      fieldId: 'launch-date',
      operator: 'is-empty' as const,
    },
  ],
  projectIds: ['refero', 'brand-refresh'],
  statusCategories: ['started', 'completed'],
  teamIds: ['core-team', 'design-team'],
} satisfies AnalyticsFilter

/**
 * Analytics report workbench の Storybook meta です。
 */
const meta = {
  args: {
    builder: false,
    canManageReports: true,
    filter: analyticsFilterFixture,
    forecastBaseline: analyticsReportFixtures[0].forecastBaseline,
    locale: 'ja',
    reports: analyticsReportFixtures,
    selectedReportId: analyticsReportFixtures[0].id,
    snapshot: analyticsSnapshotFixture,
    snapshots: [],
    teams: projectDirectoryFixtures,
    calendarSettings: { fiscalYearStartMonth: 4, weekStartDay: 1 },
    timeZone: 'Asia/Tokyo',
    widgets: analyticsWidgetFixtures,
    onBuilderChange: () => undefined,
    onCloseEvidence: () => undefined,
    onCreateBlank: () => undefined,
    onCreateSnapshot: async () => undefined,
    onDeleteReport: async () => undefined,
    onExport: async () => undefined,
    onFilterChange: () => undefined,
    onLoadMoreEvidence: () => undefined,
    onOpenEvidence: () => undefined,
    onOpenWorkItem: () => undefined,
    onRetry: () => undefined,
    onSaveReport: async () => undefined,
    onSaveSchedule: async () => undefined,
    onSelectReport: () => undefined,
    onSelectSnapshot: () => undefined,
    onShare: async () => undefined,
    onStartExample: () => undefined,
    onStartTemplate: () => undefined,
    onTimeZoneChange: () => undefined,
    onWidgetsChange: () => undefined,
  },
  component: AnalyticsWorkbench,
  parameters: {
    layout: 'fullscreen',
  },
  title: 'Application/Pages/ReportsPage',
} satisfies Meta<typeof AnalyticsWorkbench>

export default meta

/**
 * ReportsPage stories の型です。
 */
type Story = StoryObj<typeof meta>

/**
 * KPI、chart、table、forecast を含む標準 report view です。
 */
export const Overview: Story = {}

/** Phone reports reveal date controls on demand while keeping the report first. */
export const MobileFilters: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  play: async ({ canvasElement }) => {
    if (!window.matchMedia('(max-width: 760px)').matches) return
    const canvas = within(canvasElement)
    const disclosure = canvas.getByRole('button', { name: /絞り込み・並べ替え/ })
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(disclosure)
    await expect(canvas.getByTestId('analytics-team-filter')).toBeVisible()
    await userEvent.click(disclosure)
    await expect(canvas.getByTestId('analytics-team-filter')).not.toBeVisible()
  },
}

/**
 * 担当者で分けた chart です。member key の代わりに名前（名前がなければメール）、担当者なしは
 * 「未設定」で表示します。
 */
export const NamedAssigneeGroups: Story = {
  args: {
    members: namedGroupMembers,
    snapshot: namedGroupSnapshot,
    widgets: namedGroupWidgets,
  },
  play: async ({ canvasElement }) => {
    const widget = within(canvasElement).getByTestId('analytics-widget-chart-cycle-time')
    await expect(widget).toHaveTextContent('佐藤 花子')
    await expect(widget).toHaveTextContent('未設定')
  },
}

/**
 * 優先度で分けた chart と、その dimension を選んだ report builder です。優先度の値は画面の言語の名前で表示します。
 */
export const PriorityGroups: Story = {
  args: {
    builder: true,
    snapshot: priorityGroupSnapshot,
    widgets: priorityGroupWidgets,
  },
  play: async ({ canvasElement }) => {
    const widget = within(canvasElement).getByTestId('analytics-widget-chart-cycle-time')
    await expect(widget).toHaveTextContent('高')
    await expect(widget).toHaveTextContent('低')
  },
}

/**
 * Milestone で分けた chart です。読める Milestone は名前で、どの Milestone にも属さない Work Item は
 * 「未設定」で表示します。
 */
export const MilestoneGroups: Story = {
  args: {
    builder: true,
    snapshot: milestoneGroupSnapshot,
    widgets: milestoneGroupWidgets,
  },
  play: async ({ canvasElement }) => {
    const widget = within(canvasElement).getByTestId('analytics-widget-chart-cycle-time')
    await expect(widget).toHaveTextContent('β リリース')
    await expect(widget).toHaveTextContent('未設定')
  },
}

/**
 * 自分が管理する Project の SPI・CPI・EAC です。CPI は Project ごとの棒、EAC は Project ごとの BAC / PV / EV / AC の表で、
 * 管理していない Project は warning で知らせます。
 */
export const EarnedValue: Story = {
  args: {
    builder: true,
    snapshot: earnedValueSnapshot,
    widgets: earnedValueWidgets,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('analytics-widget-evm-spi')).toHaveTextContent('0.83')
    await expect(canvas.getByTestId('analytics-widget-evm-spi')).toHaveTextContent('自分が管理していない Project 1件は出来高に含めていません。')
    await expect(canvas.getByTestId('analytics-widget-evm-cpi')).toHaveTextContent('Refero')
    await expect(canvas.getByTestId('analytics-widget-evm-eac')).toHaveTextContent('出来高 EV（時間）')
  },
}

/**
 * AI 駆動開発スコアカードの Work Item 単価（円、中央値）、Work Item あたりの AI コスト（USD）、自律完遂率です。
 * Builder では Work Item 単価の集計方法（平均・中央値）を選べます。
 */
export const WorkItemCost: Story = {
  args: {
    builder: true,
    snapshot: workItemCostSnapshot,
    widgets: workItemCostWidgets,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('analytics-widget-unit-cost')).toHaveTextContent('48,000')
    await expect(canvas.getByTestId('analytics-widget-agent-cost')).toHaveTextContent('$3.25')
    await expect(canvas.getAllByTestId('analytics-widget-aggregation')[0]).toHaveValue('median')
  },
}

/**
 * 投資区分ごとの集計です。Capex の割合、会計区分ごとの割合（chart は分け方が必須）、区分ごとの時間・人月・割合・金額の表です。
 * Team 全体を管理していない Team と、Workspace の通貨以外の金額は warning で知らせます。
 */
export const InvestmentCategories: Story = {
  args: {
    builder: true,
    snapshot: investmentSnapshot,
    widgets: investmentWidgets,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('analytics-widget-capex-share')).toHaveTextContent('50%')
    await expect(canvas.getByTestId('analytics-widget-capex-share')).toHaveTextContent('Team 全体を管理していない Team 1件は数えていません。')
    await expect(canvas.getByTestId('analytics-widget-by-category')).toHaveTextContent('新規開発')
    await expect(canvas.getByTestId('analytics-widget-by-category')).toHaveTextContent('￥800,000')
    await expect(canvas.getByTestId('analytics-widget-by-category')).toHaveTextContent('USD で記録された金額は JPY の金額に含めていません。')
    const groupSelect = canvas.getAllByRole('combobox').find((select) =>
      select instanceof HTMLSelectElement && select.value === 'investment-group')
    if (!(groupSelect instanceof HTMLSelectElement)) throw new Error('Expected the investment grouping control.')
    await expect([...groupSelect.options].map((option) => option.value)).toEqual(['investment-category', 'investment-group'])
  },
}

/**
 * レポート選択の「定型から始める」から AI 駆動開発スコアカードを選ぶと、その定型で新しいレポートを始めます。
 */
export const StartScorecardTemplate: Story = {
  args: {
    onStartTemplate: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByTestId('analytics-report-selector'), 'template:ai-scorecard')
    await expect(args.onStartTemplate).toHaveBeenCalledWith('ai-scorecard')
  },
}

/**
 * 自分に届いた定期配信を新しい順に並べた選択肢です。選ぶとその回の report と snapshot を開きます。
 */
export const MyDeliveries: Story = {
  args: {
    deliveries: [
      {
        reportId: analyticsReportFixtures[0].id,
        reportName: analyticsReportFixtures[0].name,
        snapshotId: 'snapshot-2026-11-20',
        format: 'pdf',
        deliveredAt: '2026-11-20T00:00:00.000Z',
      },
      {
        reportId: analyticsReportFixtures[0].id,
        reportName: analyticsReportFixtures[0].name,
        snapshotId: 'snapshot-2026-11-13',
        format: 'csv',
        deliveredAt: '2026-11-13T00:00:00.000Z',
      },
    ],
    onOpenDelivery: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const select = canvas.getByTestId('analytics-delivery-selector')
    await userEvent.selectOptions(select, 'snapshot-2026-11-13')
    await expect(args.onOpenDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotId: 'snapshot-2026-11-13' }),
    )
  },
}

/**
 * 新しい配信がすべて読めなくなった report のもので、以前の配信がまだ残っている状態です。
 * 続きを読み込めます。
 */
export const MyDeliveriesMore: Story = {
  args: {
    deliveries: [],
    hasMoreDeliveries: true,
    onLoadMoreDeliveries: fn(),
  },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByTestId('analytics-deliveries-more'))
    await expect(args.onLoadMoreDeliveries).toHaveBeenCalled()
  },
}

/**
 * 自分への配信を読み込めなかった状態です。report はそのまま使え、再試行できます。
 */
export const MyDeliveriesFailed: Story = {
  args: {
    deliveriesFailed: true,
    onRetryDeliveries: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const error = within(canvasElement).getByTestId('analytics-deliveries-error')
    await userEvent.click(within(error).getByRole('button'))
    await expect(args.onRetryDeliveries).toHaveBeenCalled()
  },
}

/**
 * 担当者・カスタムフィールド・配信先を名前の一覧から選ぶ状態です。一覧にいない選択済みの担当者も
 * 選択されたまま残ります。
 */
export const NamePickers: Story = {
  args: {
    builder: true,
    customFields: [
      { id: 'impact', label: '影響度' },
      { id: 'launch-date', label: 'リリース日' },
    ],
    filter: multipleFilters,
    initialScheduleOpen: true,
    members: namedGroupMembers,
    widgets: customFieldGroupingWidgets,
  },
}

/**
 * Widget palette と構成 editor を開いた report builder です。
 */
export const Builder: Story = {
  args: {
    builder: true,
  },
}

/**
 * Custom field ID を dimension として設定する report builder です。
 */
export const CustomFieldGrouping: Story = {
  args: {
    builder: true,
    widgets: customFieldGroupingWidgets,
  },
}

/**
 * 複数の dimension と custom field 条件を同時編集する filter state です。
 */
export const MultipleFilters: Story = {
  args: {
    filter: multipleFilters,
  },
}

/**
 * Checkboxのmatch-noneと明示的な全件操作をcallbackまで検証します。
 */
export const FilterSelectionSemantics: Story = {
  args: {
    filter: analyticsFilterFixture,
    onFilterChange: fn(),
  },
  play: async ({ args, canvasElement, step }) => {
    const canvas = within(canvasElement)
    const teamFilter = within(canvas.getByTestId('analytics-team-filter'))

    await step('最後のTeam checkbox解除は空allowlistを渡す', async () => {
      await userEvent.click(
        teamFilter.getByRole('checkbox', { name: 'コアチーム' }),
      )
      await expect(args.onFilterChange).toHaveBeenLastCalledWith({
        ...analyticsFilterFixture,
        teamIds: [],
      })
    })

    await step('明示的なすべてボタンだけがallowlistを省略する', async () => {
      await userEvent.click(
        teamFilter.getByTestId('analytics-team-filter-all'),
      )
      await expect(args.onFilterChange).toHaveBeenLastCalledWith({
        ...analyticsFilterFixture,
        teamIds: undefined,
      })
    })
  },
}

/**
 * Metric から Work Item evidence を確認する drawer state です。
 */
export const DrillDown: Story = {
  args: {
    evidence: analyticsEvidenceFixture,
    evidenceMetric: 'throughput',
  },
}

/**
 * Report がまだない Workspace の onboarding state です。
 */
export const Empty: Story = {
  args: {
    filter: analyticsFilterFixture,
    onStartTemplate: fn(),
    reports: [],
    selectedReportId: undefined,
    snapshot: undefined,
    widgets: [],
  },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByTestId('analytics-start-scorecard'))
    await expect(args.onStartTemplate).toHaveBeenCalledWith('ai-scorecard')
  },
}

/**
 * report がまだなく、自分への配信も読み込めなかった状態です。空の案内の下で再試行できます。
 */
export const EmptyDeliveriesFailed: Story = {
  args: {
    deliveriesFailed: true,
    filter: analyticsFilterFixture,
    onRetryDeliveries: fn(),
    reports: [],
    selectedReportId: undefined,
    snapshot: undefined,
    widgets: [],
  },
  play: async ({ args, canvasElement }) => {
    const error = within(canvasElement).getByTestId('analytics-deliveries-error')
    await userEvent.click(within(error).getByRole('button'))
    await expect(args.onRetryDeliveries).toHaveBeenCalled()
  },
}

/**
 * Report と analytics query の初回 loading state です。
 */
export const Loading: Story = {
  args: {
    isLoading: true,
    snapshot: undefined,
  },
}

/**
 * 履歴不足で予測信頼度が低い forecast state です。
 */
export const LowConfidence: Story = {
  args: {
    snapshot: {
      ...analyticsSnapshotFixture,
      forecast: {
        confidence: 0.18,
        dailyThroughput: 0,
        p50: null,
        p85: null,
        p95: null,
        remainingWorkItems: 19,
        risk: 'unknown',
        sampleSize: 2,
      },
    },
  },
}

/**
 * Report 更新後も旧 revision の query 定義を再現する snapshot view です。
 */
export const HistoricalSnapshot: Story = {
  args: {
    filter: analyticsSnapshotRecordFixture.query.filter,
    forecastBaseline: analyticsSnapshotRecordFixture.query.forecastBaseline,
    selectedSnapshotId: analyticsSnapshotRecordFixture.id,
    snapshot: analyticsSnapshotRecordFixture.snapshot,
    snapshots: [analyticsSnapshotRecordFixture],
    timeZone: analyticsSnapshotRecordFixture.query.timeZone,
    widgets: analyticsSnapshotRecordFixture.query.widgets,
  },
}

/**
 * Report shared with one Project of its Team. The Project list offers only the chosen Team's
 * Projects, and changing the Team clears the Project.
 */
export const ProjectVisibility: Story = {
  args: {
    builder: true,
    reports: [{
      ...analyticsReportFixtures[0],
      projectId: 'brand-refresh',
      teamId: 'design-team',
      visibility: 'project',
    }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const project = canvas.getByRole('combobox', { name: '共有先プロジェクト' })
    await expect(project).toHaveValue('brand-refresh')
    await expect(within(project).queryByRole('option', { name: 'Refero' })).toBeNull()
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: '共有先チーム' }), 'core-team')
    await expect(project).toHaveValue('')
    await expect(within(project).getByRole('option', { name: 'Refero' })).toBeInTheDocument()
  },
}

/**
 * 月末31日を含む monthly delivery schedule editor です。
 */
export const Schedule: Story = {
  args: {
    initialScheduleOpen: true,
    reports: [{
      ...analyticsReportFixtures[0],
      schedule: {
        dayOfMonth: 31,
        enabled: true,
        format: 'pdf',
        frequency: 'monthly',
        localTime: '09:00',
        recipientMemberKeys: ['owner@example.com'],
        timeZone: 'Asia/Tokyo',
      },
    }],
  },
}

/**
 * English locale の analytics report workbench です。
 */
export const English: Story = {
  args: {
    locale: 'en',
  },
}
