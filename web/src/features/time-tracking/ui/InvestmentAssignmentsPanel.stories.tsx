import type { ComponentProps } from 'react'
import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS } from '@mukuroji/contracts'
import { createTranslator } from '../../../shared/i18n/i18n'
import { TimeTrackingApiError } from '../api/timeTrackingRequest'
import { InvestmentAssignmentsPanel } from './InvestmentAssignmentsPanel'

/** Metadata of the investment category assignment stories. */
const meta = {
  title: 'Application/Time Tracking/Investment Assignments Panel',
  component: InvestmentAssignmentsPanel,
  decorators: [(Story) => <div className="bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    t: createTranslator('ja'),
    settings: DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
    projects: [
      { id: 'atlas', name: 'Atlas' },
      { id: 'refero', name: 'Refero' },
    ],
    workItems: [
      { id: 'wi-login', name: 'ログイン不具合の修正' },
      { id: 'wi-export', name: 'CSV 出力の追加' },
    ],
    view: {
      canEdit: true,
      assignments: { teamId: 'core-team', revision: 3, projects: { atlas: 'new-development' }, workItems: { 'wi-login': 'maintenance' } },
    },
    onRetry: fn(),
    onSave: fn(async () => undefined),
  },
} satisfies Meta<typeof InvestmentAssignmentsPanel>

export default meta
/** Typed assignment story. */
type Story = StoryObj<typeof meta>

/** A manager of the whole Team sets a Project default, adds a task override, and saves. */
export const Saved: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByLabelText('Refero 区分'), 'operations')
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'タスク' }), 'wi-export')
    await expect(canvas.getByRole('button', { name: '区分を追加' })).toBeEnabled()
    await userEvent.click(canvas.getByRole('button', { name: '区分を追加' }))
    await userEvent.click(canvas.getByRole('button', { name: '区分を保存' }))
    await expect(args.onSave).toHaveBeenCalledWith({
      projects: { atlas: 'new-development', refero: 'operations' },
      workItems: { 'wi-login': 'maintenance', 'wi-export': 'new-development' },
      expectedRevision: 3,
    })
  },
}

/** Every category is retired, so a chosen task still cannot get an override. */
export const NoActiveCategory: Story = {
  args: {
    settings: {
      ...DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
      categories: DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS.categories.map((category) => ({ ...category, active: false })),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'タスク' }), 'wi-export')
    await expect(canvas.getByRole('button', { name: '区分を追加' })).toBeDisabled()
  },
}

/** A Team that has saved no assignments yet. */
export const Empty: Story = {
  args: {
    view: { canEdit: true, assignments: { teamId: 'core-team', revision: 0, projects: {}, workItems: {} } },
  },
}

/** The assignments could not be read. */
export const LoadError: Story = {
  args: { hasLoadError: true, view: undefined },
}

/** Phone width. */
export const Phone: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/**
 * Panel whose first save loses a revision conflict to another manager, who changed Atlas meanwhile.
 *
 * @param props - Story props; `onSave` records every save.
 * @returns Panel that shows the newer assignments after the first save.
 */
function ConflictingPanel(props: ComponentProps<typeof InvestmentAssignmentsPanel>) {
  const [view, setView] = useState(props.view)
  const [saves, setSaves] = useState(0)
  return (
    <InvestmentAssignmentsPanel
      {...props}
      onSave={async (input) => {
        await props.onSave(input)
        setSaves(saves + 1)
        if (saves > 0) return undefined
        setView({
          canEdit: true,
          assignments: { teamId: 'core-team', revision: 4, projects: { atlas: 'maintenance' }, workItems: { 'wi-login': 'maintenance' } },
        })
        throw new TimeTrackingApiError(409, 'The investment categories were changed by another request.', 'InvestmentAssignmentsRevisionConflict')
      }}
      view={view}
    />
  )
}

/** Edits survive a revision conflict, stay locked until reapplied, and reapply only what changed. */
export const ConflictKeepsEdits: Story = {
  render: (args) => <ConflictingPanel {...args} />,
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByLabelText('Refero 区分'), 'operations')
    await userEvent.click(canvas.getByRole('button', { name: '区分を保存' }))
    await expect(await canvas.findByTestId('investment-assignments-stale-draft')).toBeVisible()
    // The newer list is shown, and nothing can replace the kept edits until the manager chooses.
    await expect(canvas.getByLabelText('Refero 区分')).toBeDisabled()
    await expect(canvas.getByRole('button', { name: '区分を保存' })).toBeDisabled()
    await userEvent.click(canvas.getByRole('button', { name: '自分の編集を適用し直す' }))
    await expect(canvas.queryByTestId('investment-assignments-stale-draft')).toBeNull()
    await expect(canvas.getByLabelText('Refero 区分')).toHaveValue('operations')
    // The other manager's change to Atlas is kept, because this manager did not edit Atlas.
    await expect(canvas.getByLabelText('Atlas 区分')).toHaveValue('maintenance')
    await userEvent.click(canvas.getByRole('button', { name: '区分を保存' }))
    await expect(args.onSave).toHaveBeenLastCalledWith({
      projects: { atlas: 'maintenance', refero: 'operations' },
      workItems: { 'wi-login': 'maintenance' },
      expectedRevision: 4,
    })
  },
}

/** Discarding the kept edits after a conflict leaves the newer list editable. */
export const ConflictDiscardsEdits: Story = {
  render: (args) => <ConflictingPanel {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByLabelText('Refero 区分'), 'operations')
    await userEvent.click(canvas.getByRole('button', { name: '区分を保存' }))
    await userEvent.click(await canvas.findByRole('button', { name: '自分の編集を破棄する' }))
    await expect(canvas.queryByTestId('investment-assignments-stale-draft')).toBeNull()
    await expect(canvas.getByLabelText('Refero 区分')).toHaveValue('')
    await expect(canvas.getByLabelText('Refero 区分')).toBeEnabled()
  },
}
