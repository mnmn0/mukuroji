import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { teamWorkItemConfigurationFixture } from '../../../work-items/fixtures'
import {
  clearPlanTaskViewFilters,
  createPlanBuiltInTaskViewDefinition,
  resolvePlanTaskViewTarget,
} from '../model/planTaskView'
import { PlanFilters, type PlanFiltersProps } from './PlanFilters'

const teamView = createPlanBuiltInTaskViewDefinition(resolvePlanTaskViewTarget({ kind: 'team', teamId: 'core-team' }))
const changeView = fn()

/**
 * Keeps the edited view in local state, so the story's selects follow what was chosen.
 *
 * @param props - Filter bar props whose view is the starting value.
 * @returns The filter bar with its own view state.
 */
function StatefulPlanFilters(props: PlanFiltersProps) {
  const [definition, setDefinition] = useState(props.definition)
  return (
    <PlanFilters
      {...props}
      definition={definition}
      onChange={(next) => {
        changeView(next)
        setDefinition(next)
      }}
      onClear={() => setDefinition(clearPlanTaskViewFilters(definition))}
    />
  )
}

/** Storybook metadata for the plan's filter bar. */
const meta = {
  args: {
    assigneeOptions: [{ value: 'demo@example.com', label: 'Demo' }, { value: 'sato@example.com', label: 'Sato' }],
    configuration: teamWorkItemConfigurationFixture,
    definition: teamView,
    locale: 'ja',
    onChange: fn(),
    onClear: fn(),
    personOptions: [{ email: 'sato@example.com', id: 'sato@example.com', name: 'Sato' }],
    t: createTranslator('ja'),
    teamId: 'core-team',
  },
  component: StatefulPlanFilters,
  decorators: [
    (Story) => (
      <main className="min-h-screen bg-[var(--workbench-canvas)] p-6">
        <Story />
      </main>
    ),
  ],
  parameters: { layout: 'fullscreen' },
  title: 'Application/Plan/Plan filters',
} satisfies Meta<typeof StatefulPlanFilters>

export default meta

/** Story type derived from the filter bar metadata. */
type Story = StoryObj<typeof meta>

/** Team scope: statuses and Work Item Types come from the Team configuration. */
export const Team: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByTestId('plan-filter-assignee'), 'sato@example.com')
    await expect(changeView).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: expect.objectContaining({ assigneeUserIds: ['sato@example.com'] }),
    }))
    await expect(canvas.getByTestId('plan-filter-clear')).toBeVisible()
  },
}

/** The viewer's own scope spans Teams, so it offers no Team statuses or types. */
export const Mine: Story = {
  args: {
    configuration: undefined,
    definition: createPlanBuiltInTaskViewDefinition(resolvePlanTaskViewTarget({ kind: 'mine' })),
    teamId: undefined,
  },
}

/** A view saved on another screen with a keyword and a due-date bucket. */
export const SavedFilters: Story = {
  args: {
    definition: { ...teamView, filters: { keyword: 'roadmap', dueDatePreset: 'overdue', priorities: ['high', 'medium'] } },
  },
}
