import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import {
  taskViewStoryProjectMembers,
  taskViewStorySelectedIssueDetail,
} from '../../tasks/ui/TaskView.stories.fixtures'
import { teamWorkItemConfigurationFixture } from '../../work-items/fixtures'
import { collaborationWorkspaceMemberFixtures } from '../fixtures'
import type { TeamIssue, UpdateTeamIssueInput } from '../api'
import { IssueDetailPane } from './TeamIssueDetailPane'

const t = createTranslator('ja')

/** Team Work Item whose text came from an anonymous request form and that nobody has checked yet. */
const unreviewedExternalIssue = {
  ...taskViewStorySelectedIssueDetail.issue,
  description: 'Line one\r\nLine two',
  origin: { kind: 'external-request', channel: 'form' },
} satisfies TeamIssue

/**
 * Creates an update spy for one story so each play sees only its own calls.
 *
 * @returns A promise-returning update callback whose calls Storybook can inspect.
 */
function createUpdateIssueSpy() {
  return fn(async (issueId: string, input: UpdateTeamIssueInput) => {
    void issueId
    void input
  })
}

/** Storybook metadata for the Team Work Item detail pane. */
const meta = {
  title: 'Application/Issues/Team Issue Detail Pane',
  component: IssueDetailPane,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <main className="min-h-screen bg-[var(--workbench-page)] p-6 max-[720px]:p-3">
        <div className="mx-auto max-w-3xl overflow-hidden rounded-xl border border-[var(--workbench-border)]">
          <Story />
        </div>
      </main>
    ),
  ],
  args: {
    assigneeOptions: taskViewStoryProjectMembers,
    canAssignUnassigned: true,
    canManageExternalLinks: false,
    configuration: teamWorkItemConfigurationFixture,
    currentWorkspaceMemberKey: 'demo@example.com',
    isAiSummaryOperationPending: false,
    isRelationsLoading: false,
    issue: unreviewedExternalIssue,
    locale: 'ja',
    onUpdateIssue: createUpdateIssueSpy(),
    projects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
    relationCandidates: [],
    relations: [],
    softwareFactoryEnabled: false,
    t,
    workspaceMembers: collaborationWorkspaceMemberFixtures,
  },
} satisfies Meta<typeof IssueDetailPane>

export default meta

/** Story type for the Team Work Item detail pane. */
type Story = StoryObj<typeof meta>

/** Refuses to record a check while the title holds an edit the person has not saved. */
export const OriginCheckWithUnsavedText: Story = {
  args: { onUpdateIssue: createUpdateIssueSpy() },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByRole('textbox', { name: t('issues.column.title') }), ' (edited)')
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))

    await expect(await within(canvas.getByTestId('work-item-origin-notice')).findByRole('alert')).toHaveTextContent(t('workItems.origin.markUnsaved'))
    await expect(args.onUpdateIssue).not.toHaveBeenCalled()
  },
}

/** Records a check when only fields other than the title and description changed. */
export const OriginCheckWithOtherUnsavedFields: Story = {
  args: { onUpdateIssue: createUpdateIssueSpy() },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: t('tasks.column.priority') }), 'low')
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))

    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenCalledWith('wireframe', { originReviewed: true }))
  },
}

/**
 * Applies an effort save to the shown Work Item, as the screen does after the server answers.
 *
 * @param issue - Work Item shown before the save.
 * @param input - Update the pane sent.
 * @returns The Work Item at the next revision with the saved remaining effort.
 */
function applyEffortSave(issue: TeamIssue, input: UpdateTeamIssueInput): TeamIssue {
  const remaining = 'remainingEffortMinutes' in input ? input.remainingEffortMinutes : undefined
  return {
    ...issue,
    revision: issue.revision + 1,
    ...(typeof remaining === 'number' ? { remainingEffortMinutes: remaining } : {}),
  }
}

/**
 * Renders the pane with a Work Item that moves to a new revision after each save.
 *
 * @param props - Pane props; `issue` is the Work Item before any save.
 * @returns The pane bound to the Work Item kept in state.
 */
function SavingIssueDetailPane(props: ComponentProps<typeof IssueDetailPane>) {
  const [issue, setIssue] = useState(props.issue)
  return (
    <IssueDetailPane
      {...props}
      issue={issue}
      onUpdateIssue={async (issueId, input) => {
        await props.onUpdateIssue?.(issueId, input)
        setIssue((current) => current && applyEffortSave(current, input))
      }}
    />
  )
}

/** Records a check after the effort editor saved on its own and the Work Item moved to a new revision. */
export const OriginCheckAfterEffortSave: Story = {
  args: { onUpdateIssue: createUpdateIssueSpy() },
  render: (args) => <SavingIssueDetailPane {...args} />,
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const remaining = canvas.getByRole('spinbutton', { name: t('workItems.effort.remainingHours') })
    await userEvent.clear(remaining)
    await userEvent.type(remaining, '3')
    await userEvent.click(canvas.getByRole('button', { name: t('workItems.effort.save') }))
    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenCalledTimes(1))

    await userEvent.click(await canvas.findByTestId('work-item-origin-mark-reviewed'))
    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenLastCalledWith('wireframe', { originReviewed: true }))
    await expect(within(canvas.getByTestId('work-item-origin-notice')).queryByRole('alert')).toBeNull()
  },
}
