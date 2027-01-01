import type { BulkOperation, BulkOperationPreview, CanonicalWorkItem, PlanningSnapshot, PlanningWorkItemSummary, WorkItemSchedule, WorkItemScheduleChangePreview, WorkItemScheduleOperation } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fireEvent, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  createDefaultDateRangeTaskSchedule,
  createDefaultDueDateTaskSchedule,
  createDefaultUnscheduledTaskSchedule,
  resolveTaskScheduleEndDate,
  resolveTaskScheduleStartDate,
} from '../../../tasks/model/taskSchedule'
import { addDays, countDaysBetween, createPlanRows, type PlanRow } from '../model/planRows'
import { planningSnapshotFixture } from '../../../planning/fixtures'
import { planRowFixtures, planWorkItemFixtures } from '../fixtures'
import { PlanView } from './PlanView'

const changeScope = fn()
const openWorkItem = fn()

/** Storybook metadata for the plan shared by Team Tasks and a Project's plan tab. */
const meta = {
  args: {
    includeCompleted: false,
    onCreate: fn(),
    onIncludeCompletedChange: fn(),
    onLayoutChange: fn(),
    onOpenWorkItem: openWorkItem,
    onScopeChange: changeScope,
    plan: {
      rows: planRowFixtures,
      isLoading: false,
      error: undefined,
      failedProjectCount: 0,
      hierarchyUnavailable: false,
      shownIncomplete: false,
      annotationsLoading: false,
      retry: fn(),
    },
    projects: [{ id: 'refero', name: 'Refero' }, { id: 'product-roadmap', name: 'プロダクトロードマップ' }],
    scope: { kind: 'team', teamId: 'core-team' },
    t: createTranslator('ja'),
    teamId: 'core-team',
    today: '2026-07-22',
  },
  component: PlanView,
  decorators: [
    (Story) => (
      <main className="min-h-screen bg-[var(--workbench-canvas)] p-6">
        <Story />
      </main>
    ),
  ],
  parameters: { layout: 'fullscreen' },
  title: 'Application/Plan/Plan',
} satisfies Meta<typeof PlanView>

export default meta

/** Story type derived from the plan metadata. */
type Story = StoryObj<typeof meta>

/** Team scope: WBS order, a baseline, and a change awaiting approval on the same line. */
export const Team: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('承認待ち: 7/27 に移動')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: 'プロジェクト' }))
    await expect(changeScope).toHaveBeenCalledWith({ kind: 'project', teamId: 'core-team', projectId: 'refero' })
    await userEvent.click(canvas.getByText('一覧の実装'))
    await expect(openWorkItem).toHaveBeenCalled()
  },
}

/**
 * Works out a Work Item's schedule after an operation, as the server's preview would, without
 * dependencies or calendar days off.
 *
 * @param schedule - Schedule now.
 * @param operation - Move or resize.
 * @returns The schedule after the operation.
 */
function applyStoryOperation(schedule: WorkItemSchedule, operation: WorkItemScheduleOperation): WorkItemSchedule {
  const endDate = resolveTaskScheduleEndDate(schedule) ?? ''
  const startDate = resolveTaskScheduleStartDate(schedule) ?? endDate
  if (operation.type === 'move') {
    return schedule.mode === 'date-range'
      ? createDefaultDateRangeTaskSchedule(operation.targetDate, addDays(operation.targetDate, countDaysBetween(startDate, endDate)))
      : createDefaultDueDateTaskSchedule(operation.targetDate)
  }
  if (operation.type === 'resize') return createDefaultDateRangeTaskSchedule(startDate, operation.endDate)
  return operation.schedule
}

/**
 * Answers a story preview with the changed Work Item alone.
 *
 * @param workItem - Work Item whose bar was changed.
 * @param operation - Move or resize.
 * @returns A preview the story can confirm.
 */
async function previewStoryChange(
  workItem: CanonicalWorkItem,
  operation: WorkItemScheduleOperation,
): Promise<WorkItemScheduleChangePreview> {
  return {
    expectedRevision: workItem.revision,
    impacts: [{
      teamId: workItem.teamId,
      workItemId: workItem.id,
      kind: 'direct',
      expectedRevision: workItem.revision,
      before: workItem.schedule,
      after: applyStoryOperation(workItem.schedule, operation),
      dateDeltaDays: 0,
    }],
    evaluatedRevisions: [{ teamId: workItem.teamId, workItemId: workItem.id, expectedRevision: workItem.revision }],
    relationGraphRevision: 1,
    planningRevision: 1,
    conflicts: [],
    affectedProjects: [],
    affectedMilestoneIds: [],
    requiresConfirmation: true,
    warnings: [],
  }
}

const confirmChange = fn(async () => undefined)

/** Bars that move and resize, with a preview the person confirms. */
export const Editable: Story = {
  args: {
    scheduleChange: { preview: fn(previewStoryChange), confirm: confirmChange },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const bar = canvas.getByRole('button', { name: /一覧の実装 の日程/ })
    bar.focus()
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{Enter}')
    await expect(await canvas.findByTestId('plan-schedule-preview-direct')).toHaveTextContent('一覧の実装: 7/20–7/31 → 7/23–8/3')
    await userEvent.click(canvas.getByTestId('plan-schedule-confirm'))
    await expect(confirmChange).toHaveBeenCalled()
  },
}

const moveInHierarchy = fn(async () => true)

/** Lines that move in the WBS with Alt+Shift and the arrow keys, with the last outcome read out. */
export const HierarchyMove: Story = {
  args: {
    hierarchyMove: { move: moveInHierarchy, pending: false, message: '「一覧の実装」を移動しました。' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-hierarchy-move-hint')).toBeVisible()
    await expect(canvas.getByTestId('plan-hierarchy-move-status')).toHaveTextContent('「一覧の実装」を移動しました。')
    const [line] = canvas.getAllByTestId('plan-row-open')
    if (!line) throw new Error('Expected a plan line.')
    line.focus()
    await userEvent.keyboard('{Alt>}{Shift>}{ArrowRight}{/Shift}{/Alt}')
    await expect(moveInHierarchy).toHaveBeenCalledWith(expect.anything(), 'indent')
  },
}

const [firstPlanWorkItem] = planWorkItemFixtures
if (!firstPlanWorkItem) throw new Error('Plan Work Item fixtures must not be empty.')

/** Work Items of {@link EditableUnscheduled}: the plan's lines and one with no dates yet. */
const unscheduledWorkItems: CanonicalWorkItem[] = [
  ...planWorkItemFixtures,
  { ...firstPlanWorkItem, id: 'research', key: 'CORE-5', title: '利用者の調査', schedule: createDefaultUnscheduledTaskSchedule() },
]

/** A line with no dates gets its first bar from a typed date; a day off is named and not sent. */
export const EditableUnscheduled: Story = {
  args: {
    plan: { ...meta.args.plan, rows: createPlanRows({ workItems: unscheduledWorkItems, keepsHierarchy: false }) },
    scheduleChange: { preview: fn(previewStoryChange), confirm: confirmChange },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const date = await canvas.findByTestId('plan-bar-place')
    // Saturday is a day off, so the bar is not offered for it.
    fireEvent.change(date, { target: { value: '2026-07-25' } })
    await expect(await canvas.findByTestId('plan-bar-place-non-working')).toBeVisible()
    await expect(canvas.getByTestId('plan-bar-place-submit')).toBeDisabled()
    fireEvent.change(date, { target: { value: '2026-07-27' } })
    await expect(canvas.queryByTestId('plan-bar-place-non-working')).toBeNull()
    await userEvent.click(canvas.getByTestId('plan-bar-place-submit'))
    await expect(await canvas.findByTestId('plan-schedule-preview-direct')).toHaveTextContent('利用者の調査')
  },
}

/** Lines with checkboxes and the bulk toolbar; the preview never answers, so nothing changes. */
export const BulkEdit: Story = {
  args: {
    bulkEdit: {
      handlers: {
        apply: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
        preview: fn((): Promise<BulkOperationPreview> => new Promise(() => undefined)),
        retry: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
        undo: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
      },
      projectOptions: [{ id: 'refero', label: 'Refero' }],
      workspaceId: 'workspace-demo',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const [first] = canvas.getAllByTestId('plan-row-select')
    if (first) await userEvent.click(first)
    await expect(canvas.getByTestId('bulk-selected-count')).toHaveTextContent('1件を選択中')
  },
}

/** Plan lines where the server lists「一覧の実装」as read-only for the caller. */
const mixedAccessRows = planRowFixtures.map((row) =>
  row.workItem.id === 'build' ? { ...row, workItem: Object.assign({}, row.workItem, { viewerCanEdit: false }) } : row)

/** Shared editing props of the mixed-access stories. */
const mixedAccessEditing = {
  bulkEdit: {
    handlers: {
      apply: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
      preview: fn((): Promise<BulkOperationPreview> => new Promise(() => undefined)),
      retry: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
      undo: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
    },
    projectOptions: [{ id: 'refero', label: 'Refero' }],
    workspaceId: 'workspace-demo',
  },
  scheduleChange: {
    preview: fn((): Promise<WorkItemScheduleChangePreview> => new Promise(() => undefined)),
    confirm: fn(async () => undefined),
  },
}

/** A read-only line among editable ones: no checkbox, no movable bar, and a "view only" mark. */
export const MixedAccess: Story = {
  args: {
    ...mixedAccessEditing,
    plan: { ...meta.args.plan, rows: mixedAccessRows },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByTestId('plan-row-read-only')).toHaveLength(1)
    await expect(canvas.queryByRole('button', { name: /一覧の実装 の日程/ })).toBeNull()
    await expect(canvas.getByRole('button', { name: /画面の設計 の日程/ })).toBeVisible()
    await expect(canvas.getAllByTestId('plan-row-select')).toHaveLength(mixedAccessRows.length - 1)
  },
}

/** The same lines on the calendar: the read-only card cannot be dragged. */
export const MixedAccessCalendar: Story = {
  args: {
    ...mixedAccessEditing,
    layout: 'calendar',
    plan: { ...meta.args.plan, rows: mixedAccessRows },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const cards = canvas.getAllByTestId('plan-calendar-card')
    const build = cards.find((card) => card.textContent === '一覧の実装')
    const design = cards.find((card) => card.textContent === '画面の設計')
    await expect(build?.getAttribute('draggable')).toBe('false')
    await expect(design?.getAttribute('draggable')).toBe('true')
  },
}

/** The viewer lost the right to edit while an apply's answer was unknown: the toolbar stays, read-only, without checkboxes. */
export const BulkEditKeptReadOnly: Story = {
  args: {
    bulkEdit: {
      handlers: {
        apply: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
        preview: fn((): Promise<BulkOperationPreview> => new Promise(() => undefined)),
        retry: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
        undo: fn((): Promise<BulkOperation> => new Promise(() => undefined)),
      },
      projectOptions: [],
      workspaceId: 'workspace-demo',
      writable: false,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryAllByTestId('plan-row-select')).toHaveLength(0)
    await expect(canvas.getByTestId('plan-bulk-toolbar')).not.toHaveClass('hidden')
    await expect(canvas.getByText('このプロジェクトでは一括操作を実行する権限がありません。')).toBeInTheDocument()
  },
}

/** A preview still being worked out by the server. */
export const EditablePreviewLoading: Story = {
  args: {
    scheduleChange: {
      preview: fn((): Promise<WorkItemScheduleChangePreview> => new Promise(() => undefined)),
      confirm: fn(async () => undefined),
    },
  },
}

/** The plan on a month calendar; cards can be dropped on another day. */
export const Calendar: Story = {
  args: {
    layout: 'calendar',
    scheduleChange: {
      preview: fn((): Promise<WorkItemScheduleChangePreview> => new Promise(() => undefined)),
      confirm: fn(async () => undefined),
    },
  },
}

/** The calendar for someone who can create: two picked days open the create form over them. */
export const CalendarCreateRange: Story = {
  args: {
    layout: 'calendar',
    onCreateRange: fn(),
  },
}

/** The calendar at phone width: only the days that hold Work Items are listed. */
export const CalendarPhone: Story = {
  args: { layout: 'calendar' },
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/** Project plan tab: the scope is fixed, so the switch is hidden. */
export const ProjectTab: Story = {
  args: { onScopeChange: undefined, scope: { kind: 'project', teamId: 'core-team', projectId: 'refero' } },
}

/** Phone width: each line folds into a list with a small bar. */
export const Phone: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/** Nothing in the scope. */
export const Empty: Story = {
  args: { plan: { rows: [], isLoading: false, error: undefined, failedProjectCount: 0, hierarchyUnavailable: false, shownIncomplete: false, annotationsLoading: false, retry: fn() } },
}

/** Filters leave no line: the empty plan says so and offers to clear them. */
export const EmptyFiltered: Story = {
  args: {
    plan: { rows: [], isLoading: false, error: undefined, failedProjectCount: 0, hierarchyUnavailable: false, shownIncomplete: false, annotationsLoading: false, retry: fn() },
    onClearFilters: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const clear = await within(canvasElement).findByTestId('plan-empty-clear-filters')
    await userEvent.click(clear)
    await expect(args.onClearFilters).toHaveBeenCalledTimes(1)
  },
}

/**
 * Planning snapshot of the dependency stories: the design must finish before the build starts,
 * and the build is linked to a Work Item of another Project outside the plan.
 */
const dependencySnapshot: PlanningSnapshot = {
  ...planningSnapshotFixture,
  workItems: [
    ...planWorkItemFixtures.map((workItem): PlanningWorkItemSummary => ({
      id: workItem.id,
      revision: workItem.revision,
      teamId: workItem.teamId,
      title: workItem.title,
      projectId: 'refero',
      statusCategory: 'started',
      dueDate: resolveTaskScheduleEndDate(workItem.schedule) ?? '',
      schedule: workItem.schedule,
    })),
    {
      id: 'outside',
      revision: 1,
      teamId: 'core-team',
      title: '外部ローンチ準備',
      projectId: 'product-roadmap',
      statusCategory: 'started',
      dueDate: '2026-08-20',
      schedule: createDefaultDueDateTaskSchedule('2026-08-20'),
    },
  ],
  workItemDependencies: [
    {
      id: 'design-build',
      predecessor: { teamId: 'core-team', workItemId: 'design' },
      successor: { teamId: 'core-team', workItemId: 'build' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    },
    {
      id: 'build-outside',
      predecessor: { teamId: 'core-team', workItemId: 'build' },
      successor: { teamId: 'core-team', workItemId: 'outside' },
      type: 'finish-to-start',
      lagDays: 2,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    },
  ],
  workItemDependencySummary: {
    ...planningSnapshotFixture.workItemDependencySummary,
    criticalPath: {
      workItems: [{ teamId: 'core-team', workItemId: 'design' }, { teamId: 'core-team', workItemId: 'build' }],
      totalDurationDays: 19,
      slackByWorkItemKey: { 'core-team/design': 0, 'core-team/build': 0 },
    },
    conflicts: [],
  },
}

/** Dependencies: an arrow between the bars, chips on the lines, and the list to change them. */
export const Dependencies: Story = {
  args: {
    dependencies: {
      snapshot: dependencySnapshot,
      isLoading: false,
      error: undefined,
      sessionErrors: [],
      rolesUnavailable: false,
      stale: false,
      retry: fn(),
      refresh: async () => undefined,
      canManageEndpoint: () => true,
      onCreate: fn(),
      onDelete: fn(),
      onUpdate: fn(),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByTestId('plan-dependency-arrow-design-build')).toBeInTheDocument()
    await expect(canvas.getByTestId('plan-dependencies')).toBeVisible()
  },
}

/** Dependencies the viewer may only read, after the graph failed to load again. */
export const DependenciesReadOnly: Story = {
  args: {
    dependencies: {
      snapshot: dependencySnapshot,
      isLoading: false,
      error: new Error('unavailable'),
      sessionErrors: [],
      rolesUnavailable: false,
      stale: false,
      retry: fn(),
      refresh: async () => undefined,
      canManageEndpoint: () => false,
    },
  },
}

/** The timeline by week, one line per Work Item, with the progress line through today. */
export const TimelineDisplay: Story = {
  args: {
    display: { scale: 'week', isCompact: true, showsProgressLine: true },
    onDisplayChange: fn(),
    isWorkingDate: (date: string) => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByTestId('plan-progress-line')).toBeInTheDocument()
    await expect(canvas.getByTestId('plan-today-column')).toBeInTheDocument()
  },
}

/** The timeline by day, with the days off shaded. */
export const TimelineByDay: Story = {
  args: {
    display: { scale: 'day', isCompact: false, showsProgressLine: false },
    onDisplayChange: fn(),
    isWorkingDate: (date: string) => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()),
  },
}

/** Lines whose work started or finished, with the actual bar under the plan and the delay at completion. */
export const ActualDates: Story = {
  args: {
    plan: {
      ...meta.args.plan,
      rows: planRowFixtures.map((row, index): PlanRow => {
        const start = row.planned?.startDate
        if (!start || index > 1) return row
        return index === 0
          ? { ...row, actual: { startDate: start, endDate: row.planned?.endDate ?? start, ongoing: false }, completionDelayDays: 2 }
          : { ...row, actual: { startDate: start, ongoing: true } }
      }),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getAllByTestId('plan-bar-actual')).toHaveLength(2)
    await expect(canvas.getByTestId('plan-completion-delay')).toHaveTextContent('2 日遅れ')
  },
}
