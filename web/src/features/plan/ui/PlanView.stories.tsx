import type { BulkOperation, BulkOperationPreview, CanonicalWorkItem, WorkItemSchedule, WorkItemScheduleChangePreview, WorkItemScheduleOperation } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  createDefaultDateRangeTaskSchedule,
  createDefaultDueDateTaskSchedule,
  resolveTaskScheduleEndDate,
  resolveTaskScheduleStartDate,
} from '../../../tasks/model/taskSchedule'
import { addDays, countDaysBetween } from '../model/planRows'
import { planRowFixtures } from '../fixtures'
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
