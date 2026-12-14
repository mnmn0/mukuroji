import type { WorkItemScheduleChangePreview } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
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

/** Bars that move and resize, with a preview the person confirms. */
export const Editable: Story = {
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
  args: { plan: { rows: [], isLoading: false, error: undefined, failedProjectCount: 0, hierarchyUnavailable: false, annotationsLoading: false, retry: fn() } },
}
