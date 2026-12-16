import { DEFAULT_WORK_ITEM_TYPE, type AiPlanningDraft } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { SWRConfig } from 'swr'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import type { TeamIssueDetail, UpdateTeamIssueInput } from '../../issues/api'
import {
  collaborationWorkspaceMemberFixtures,
  issueCollaborationControllerFixture,
} from '../../issues/fixtures'
import type { ProjectDirectoryTeam } from '../../projects/api'
import { createTranslator } from '../../shared/i18n/i18n'
import { externalWorkItemLinkFixtures } from '../../work-items/externalLinksFixtures'
import { teamWorkItemConfigurationFixture } from '../../work-items/fixtures'
import {
  TaskDetailPane,
  type TaskDetailAiAssistanceRenderContext,
  type TaskDetailAiAssistanceRenderer,
  type TaskDetailPaneProps,
} from './TaskDetailPane'
import {
  taskViewStoryProjectMembers,
  taskViewStoryPlanningSnapshot,
  taskViewStorySelectedIssueDetail,
  taskViewStorySelectedTask,
  taskViewStoryTasks,
} from './TaskView.stories.fixtures'

const t = createTranslator('ja')

const taskDetailStoryProjects = [
  { id: 'refero', name: 'Refero', tone: 'blue' },
  { id: 'product-roadmap', name: 'プロダクトロードマップ', tone: 'yellow' },
] satisfies ProjectDirectoryTeam['projects']

/** Configuration with a type that deliberately omits the Activity section. */
const activityOptionalTypeConfiguration = {
  ...teamWorkItemConfigurationFixture,
  workItemTypes: [
    DEFAULT_WORK_ITEM_TYPE,
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'activity'),
      id: 'brief',
      name: 'Brief',
    },
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      id: 'activity-brief',
      name: 'Activity Brief',
    },
  ],
}

/** Configuration returned after an external Work Item Type update removes Activity. */
const activityRemovedFromCurrentTypeConfiguration = {
  ...activityOptionalTypeConfiguration,
  workItemTypes: activityOptionalTypeConfiguration.workItemTypes.map((type) =>
    type.id === DEFAULT_WORK_ITEM_TYPE.id
      ? {
          ...type,
          detailSections: type.detailSections.filter((section) => section !== 'activity'),
        }
      : type,
  ),
}

/** Detail fixture used to verify comment retention while a type removes Activity. */
const activityOptionalTypeDetail = {
  ...taskViewStorySelectedIssueDetail,
  resolvedConfiguration: {
    configuration: activityOptionalTypeConfiguration,
  },
} satisfies TeamIssueDetail

const mismatchedIssueDetail = {
  ...taskViewStorySelectedIssueDetail,
  issue: {
    ...taskViewStorySelectedIssueDetail.issue,
    id: 'different-task',
    title: '別のタスクの古い詳細',
  },
} satisfies TeamIssueDetail

const customerImpactIssueDetail = {
  ...taskViewStorySelectedIssueDetail,
  customerImpact: {
    businessValueTotal: 165,
    customerCount: 2,
    customers: [
      {
        businessValue: 90,
        customerId: 'acme',
        health: 'watch',
        name: 'Acme Corporation',
        requestCount: 2,
        tier: 'enterprise',
      },
      {
        businessValue: 75,
        customerId: 'globex',
        health: 'healthy',
        name: 'Globex Inc.',
        requestCount: 1,
        tier: 'growth',
      },
    ],
    highestBusinessValue: 90,
    highestImportance: 'high',
    openRequestCount: 2,
    prioritySignal: 'high',
    requests: [
      {
        customerId: 'acme',
        importance: 'high',
        receivedAt: '2026-08-01T00:00:00.000Z',
        requestId: 'request-1',
        sourceKind: 'email',
        status: 'requested',
      },
      {
        customerId: 'globex',
        importance: 'normal',
        receivedAt: '2026-07-31T00:00:00.000Z',
        requestId: 'request-2',
        sourceKind: 'portal',
        status: 'in-progress',
      },
    ],
    requestCount: 3,
  },
} satisfies TeamIssueDetail

/**
 * Creates an isolated successful update spy for an interactive detail-pane story.
 *
 * @returns A promise-returning update callback whose calls Storybook can inspect.
 */
function createUpdateIssueSpy() {
  return fn(async (
    teamId: string,
    issueId: string,
    input: UpdateTeamIssueInput,
  ) => {
    void teamId
    void issueId
    void input
  })
}

/** Props for the external Work Item Type revalidation regression harness. */
type ExternalTypeRevalidationHarnessProps = {
  /** Task detail inputs rendered before and after the simulated external update. */
  taskDetailPaneProps: TaskDetailPaneProps
}

/** Simulates a newer Work Item revision whose type no longer exposes Activity. */
function ExternalTypeRevalidationHarness({
  taskDetailPaneProps,
}: ExternalTypeRevalidationHarnessProps) {
  const [isExternalTypeUpdateApplied, setIsExternalTypeUpdateApplied] = useState(false)
  const initialDetail = taskDetailPaneProps.detail
  if (!initialDetail) throw new globalThis.Error('Expected a selected Work Item detail.')
  const refreshedDetail = isExternalTypeUpdateApplied
    ? {
        ...initialDetail,
        issue: {
          ...initialDetail.issue,
          revision: initialDetail.issue.revision + 1,
          workItemTypeId: 'brief',
        },
        resolvedConfiguration: {
          configuration: activityRemovedFromCurrentTypeConfiguration,
        },
      }
    : initialDetail

  return (
    <>
      <button
        data-testid="simulate-external-type-revalidation"
        onClick={() => setIsExternalTypeUpdateApplied(true)}
        type="button"
      >
        Simulate external type update
      </button>
      <TaskDetailPane {...taskDetailPaneProps} detail={refreshedDetail} />
    </>
  )
}

/** Creates a Work Item update spy whose pending request can be rejected by a story play. */
function createPendingUpdateIssueSpy() {
  let rejectPending: (() => void) | undefined
  const spy = fn(async (
    teamId: string,
    issueId: string,
    input: UpdateTeamIssueInput,
  ) => {
    void teamId
    void issueId
    void input
    await new Promise<void>((_, reject) => {
      rejectPending = () => reject('Work Item save failed.')
    })
  })

  return {
    reject: () => rejectPending?.(),
    spy,
  }
}

/** Local Planning draft used to exercise the neutral Task detail renderer slot. */
const storyAiPlanningDraft = {
  kind: 'planning',
  title: {
    value: 'Complete launch accessibility review',
    reason: 'The remaining launch gate needs a final accessibility review.',
    confidence: 'high',
    citationIds: [],
  },
  priority: {
    value: 'high',
    reason: 'The review blocks the staged launch window.',
    confidence: 'medium',
    citationIds: [],
  },
  status: {
    value: 'review',
    reason: 'The final review is active.',
    confidence: 'medium',
    citationIds: [],
  },
  plannedEffortMinutes: {
    value: 240,
    reason: 'The review is expected to take two hours.',
    confidence: 'low',
    citationIds: [],
  },
  subtasks: [],
  dependencies: [],
} satisfies AiPlanningDraft

/** Props for the local planning slot fixture used by Task detail stories. */
type StoryPlanningAssistantProps = {
  /** Neutral renderer context supplied by the Task detail pane. */
  context: TaskDetailAiAssistanceRenderContext
}

/**
 * Renders a local planning-slot fixture without coupling Task UI stories to AI feature internals.
 *
 * @param props - Neutral Task detail renderer context.
 * @returns A review-only planning fixture with the same adoption boundary as the feature.
 */
function StoryPlanningAssistant({ context }: StoryPlanningAssistantProps) {
  const [isConfirmationVisible, setConfirmationVisible] = useState(false)
  const canAdopt = context.aiAssistanceEnabled && !context.isMutationPending &&
    (context.canAdoptPlanningDraft?.(storyAiPlanningDraft) ?? true)

  /** Opens the replacement confirmation or stages the local fixture draft. */
  const adopt = () => {
    if (!canAdopt) return
    if (
      context.requirePlanningAdoptionConfirmation ||
      context.shouldConfirmPlanningAdoption?.(storyAiPlanningDraft)
    ) {
      setConfirmationVisible(true)
      return
    }
    context.onPlanningAdopt?.(storyAiPlanningDraft)
  }

  if (!context.aiAssistanceEnabled) return null

  return (
    <section className="grid gap-3 border-y border-[var(--workbench-border)] py-4" data-testid="story-ai-planning">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[var(--workbench-text)]">
            {context.t('ai.planning.workItem.title')}
          </h3>
          <p className="text-xs font-medium text-[var(--workbench-muted)]">
            {context.t('ai.planning.workItem.description')}
          </p>
        </div>
        <button
          className="workbench-button-secondary min-h-[44px] px-4"
          disabled={!canAdopt}
          onClick={adopt}
          type="button"
        >
          {context.t('ai.planning.workItem.adopt')}
        </button>
      </div>
      <p className="text-sm font-medium text-[var(--workbench-muted)]">
        {context.t('ai.planning.field.effort')}: {context.t('ai.planning.effort.minutes').replace(
          '{minutes}',
          String(storyAiPlanningDraft.plannedEffortMinutes?.value ?? 0),
        )}
      </p>
      {isConfirmationVisible ? (
        <div className="border-l-2 border-amber-500 bg-amber-50 px-4 py-3" role="alert">
          <p className="text-sm font-semibold">{context.t('ai.planning.replaceDraftTitle')}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              className="workbench-button-secondary min-h-[44px] px-4"
              onClick={() => setConfirmationVisible(false)}
              type="button"
            >
              {context.t('ai.planning.keepManualDraft')}
            </button>
            <button
              className="workbench-button-primary min-h-[44px] px-4"
              onClick={() => {
                setConfirmationVisible(false)
                context.onPlanningAdopt?.(storyAiPlanningDraft)
              }}
              type="button"
            >
              {context.t('ai.planning.replaceManualDraft')}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  )
}

/**
 * Creates the local neutral renderer supplied to Task detail stories.
 *
 * @param enabled - Whether this story should render its planning fixture.
 * @returns A renderer that keeps the Task story independent from AI feature internals.
 */
function createStoryAiAssistanceRenderer(enabled: boolean): TaskDetailAiAssistanceRenderer {
  return (context) => ({
    planning: enabled ? <StoryPlanningAssistant context={context} /> : undefined,
  })
}

/** Storybook metadata for the independent selected-task detail pane. */
type TaskDetailPaneStoryArgs = TaskDetailPaneProps & {
  /** Whether this story should mount the local neutral AI planning slot fixture. */
  showAiAssistance?: boolean
}

const meta = {
  title: 'Application/Projects/Task Views/Detail Pane',
  render: ({ showAiAssistance = false, ...args }) => (
    <TaskDetailPane
      {...args}
      renderAiAssistance={createStoryAiAssistanceRenderer(showAiAssistance)}
    />
  ),
  parameters: {
    layout: 'fullscreen',
  },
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
    configuration: teamWorkItemConfigurationFixture,
    currentWorkspaceMemberKey: 'demo@example.com',
    detail: taskViewStorySelectedIssueDetail,
    isLoading: false,
    isRelationCandidatesLoading: false,
    locale: 'ja',
    planningSnapshot: taskViewStoryPlanningSnapshot,
    projects: taskDetailStoryProjects,
    relationCandidates: taskViewStoryTasks.filter(
      (candidate) => candidate.id !== taskViewStorySelectedTask.id,
    ),
    t,
    task: taskViewStorySelectedTask,
    workspaceMembers: collaborationWorkspaceMemberFixtures,
  },
} satisfies Meta<TaskDetailPaneStoryArgs>

export default meta

/** Story type for the independent selected-task detail pane. */
type Story = StoryObj<typeof meta>

/** Editable detail pane that submits the changed canonical Work Item fields. */
export const Default: Story = {
  args: {
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const titleInput = canvas.getByRole('textbox', { name: 'Issue' })

    await userEvent.clear(titleInput)
    await userEvent.type(titleInput, '更新済みワイヤーフレームを確認する')
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'ステータス' }),
      'review',
    )
    const customerImpactInput = canvas.getByRole('textbox', {
      name: 'Customer impact',
    })
    await userEvent.clear(customerImpactInput)
    await userEvent.type(
      customerImpactInput,
      'EnterpriseCustomersCanCompleteSetup',
    )
    await userEvent.click(canvas.getByRole('button', { name: '変更を保存' }))

    await expect(args.onUpdateIssue).toHaveBeenCalledTimes(1)
    await expect(args.onUpdateIssue).toHaveBeenCalledWith(
      'core-team',
      'wireframe',
      expect.objectContaining({
        assignedProjectId: 'refero',
        title: '更新済みワイヤーフレームを確認する',
        workflowStatusId: 'review',
      }),
    )
  },
}

/**
 * Replaces `fetch` for one story so the external link panel reads fixture links and every other
 * request fails without leaving the browser.
 *
 * @returns Cleanup that restores the original `fetch`.
 */
function installExternalLinksStoryFetch() {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input)
    if (new URL(url, globalThis.location.href).pathname.endsWith('/external-links')) {
      return Response.json({ hasMore: false, items: externalWorkItemLinkFixtures })
    }
    return Response.json({ code: 'StoryRequestNotMocked' }, { status: 404 })
  }
  return () => {
    globalThis.fetch = originalFetch
  }
}

/** Detail of a Work Item written outside the Workspace that nobody has checked yet. */
const unreviewedExternalIssueDetail = {
  ...taskViewStorySelectedIssueDetail,
  issue: {
    ...taskViewStorySelectedIssueDetail.issue,
    description: 'Line one\r\nLine two',
    origin: { kind: 'external-request', channel: 'form' },
  },
} satisfies TeamIssueDetail

/** Refuses to record a check while the title holds an edit the person has not saved. */
export const OriginCheckWithUnsavedText: Story = {
  args: {
    detail: unreviewedExternalIssueDetail,
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const titleInput = canvas.getByRole('textbox', { name: 'Issue' })
    await userEvent.type(titleInput, ' (edited)')
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))

    await expect(await within(canvas.getByTestId('work-item-origin-notice')).findByRole('alert')).toHaveTextContent(t('workItems.origin.markUnsaved'))
    await expect(args.onUpdateIssue).not.toHaveBeenCalled()
  },
}

/** Records a check when only fields other than the title and description changed. */
export const OriginCheckWithOtherUnsavedFields: Story = {
  args: {
    detail: unreviewedExternalIssueDetail,
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'ステータス' }), 'review')
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))

    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenCalledWith(
      'core-team',
      'wireframe',
      { originReviewed: true },
    ))
  },
}

/**
 * Renders the pane with a task whose stored revision moves on after each save, as the screen does
 * after the server answers.
 *
 * @param props - Pane props; `task` and `detail` are the Work Item before any save.
 * @returns The pane bound to the task kept in state.
 */
function SavingTaskDetailPane(props: TaskDetailPaneProps) {
  const [revision, setRevision] = useState(0)
  const { detail, task } = props
  return (
    <TaskDetailPane
      {...props}
      {...(task ? { task: { ...task, revision: task.revision + revision } } : {})}
      {...(detail ? { detail: { ...detail, issue: { ...detail.issue, revision: detail.issue.revision + revision } } } : {})}
      onUpdateIssue={async (teamId, issueId, input) => {
        await props.onUpdateIssue?.(teamId, issueId, input)
        setRevision((current) => current + 1)
      }}
    />
  )
}

/** Records a check after the effort editor saved on its own and the task moved to a new revision. */
export const OriginCheckAfterEffortSave: Story = {
  args: {
    detail: unreviewedExternalIssueDetail,
    onUpdateIssue: createUpdateIssueSpy(),
  },
  render: (args) => <SavingTaskDetailPane {...args} />,
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const remaining = canvas.getByRole('spinbutton', { name: t('workItems.effort.remainingHours') })
    await userEvent.clear(remaining)
    await userEvent.type(remaining, '3')
    await userEvent.click(canvas.getByRole('button', { name: t('workItems.effort.save') }))
    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenCalledTimes(1))

    await userEvent.click(await canvas.findByTestId('work-item-origin-mark-reviewed'))
    await waitFor(async () => expect(args.onUpdateIssue).toHaveBeenLastCalledWith(
      'core-team',
      'wireframe',
      { originReviewed: true },
    ))
    await expect(within(canvas.getByTestId('work-item-origin-notice')).queryByRole('alert')).toBeNull()
  },
}

/** Project detail pane with the key actions and read-only external links shared with the Team pane. */
export const KeyActionsAndExternalLinks: Story = {
  args: {
    accessToken: 'story-access-token',
    canManageExternalLinks: false,
    detail: {
      ...taskViewStorySelectedIssueDetail,
      issue: { ...taskViewStorySelectedIssueDetail.issue, key: 'CORE-12' },
    },
    task: { ...taskViewStorySelectedTask, key: 'CORE-12' },
  },
  beforeEach: installExternalLinksStoryFetch,
  decorators: [
    (Story) => (
      <SWRConfig value={{ dedupingInterval: 0, provider: () => new Map() }}>
        <Story />
      </SWRConfig>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByText('CORE-12')).toBeVisible()
    await expect(await canvas.findByText('GH-29')).toBeVisible()
    await expect(canvas.queryByRole('button', { name: '外部 resource を追加' })).toBeNull()
  },
}

const pendingUpdateIssue = createPendingUpdateIssueSpy()

/** Keeps comment input disabled only during a rejected Work Item save and retains its body. */
export const SaveFailureRetainsCommentDraftWhileWorkItemSavePending: Story = {
  args: {
    collaboration: issueCollaborationControllerFixture,
    onUpdateIssue: pendingUpdateIssue.spy,
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const commentBody = canvas.getByRole('textbox', { name: 'コメント本文' })
    await userEvent.type(commentBody, '保存失敗後も残るコメント')

    const titleInput = canvas.getByRole('textbox', { name: 'Issue' })
    await userEvent.clear(titleInput)
    await userEvent.type(titleInput, '保存待ちの詳細変更')
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'ステータス' }),
      'review',
    )
    const customerImpactInput = canvas.getByRole('textbox', {
      name: 'Customer impact',
    })
    await userEvent.clear(customerImpactInput)
    await userEvent.type(customerImpactInput, 'EnterpriseCustomersCanCompleteSetup')
    await userEvent.click(canvas.getByRole('button', { name: '変更を保存' }))

    await expect(args.onUpdateIssue).toHaveBeenCalledTimes(1)
    await expect(commentBody).toBeDisabled()
    pendingUpdateIssue.reject()

    await waitFor(async () => expect(commentBody).toBeEnabled())
    await expect(commentBody).toHaveValue('保存失敗後も残るコメント')
  },
}

/** Prompts before a type change removes Activity and clears only after confirmation. */
export const TypeChangeRemovingActivityProtectsCommentDraft: Story = {
  args: {
    collaboration: issueCollaborationControllerFixture,
    configuration: activityOptionalTypeConfiguration,
    detail: activityOptionalTypeDetail,
    onCommentDraftDirtyChange: fn(),
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const commentBody = canvas.getByRole('textbox', { name: 'コメント本文' })
    const typeSelect = canvas.getByRole('combobox', { name: 'Work Item Type' })
    await userEvent.type(commentBody, 'Activityを除去しても保持するコメント')

    const originalConfirm = globalThis.window.confirm
    let confirmCount = 0
    globalThis.window.confirm = (message) => {
      confirmCount += 1
      expect(message).toContain('コメント')
      return false
    }
    try {
      await userEvent.selectOptions(typeSelect, 'activity-brief')
      await expect(typeSelect).toHaveValue('activity-brief')
      await expect(commentBody).toHaveValue('Activityを除去しても保持するコメント')
      expect(confirmCount).toBe(0)

      await userEvent.selectOptions(typeSelect, 'brief')
      await expect(typeSelect).toHaveValue('activity-brief')
      await expect(commentBody).toHaveValue('Activityを除去しても保持するコメント')
      await expect(canvas.getByRole('textbox', { name: 'コメント本文' })).toBeVisible()
      expect(confirmCount).toBe(1)

      globalThis.window.confirm = () => true
      await userEvent.selectOptions(typeSelect, 'brief')
      await expect(typeSelect).toHaveValue('brief')
      await expect(canvas.queryByRole('textbox', { name: 'コメント本文' })).not.toBeInTheDocument()
      await expect(args.onCommentDraftDirtyChange).toHaveBeenCalledWith(false)
    } finally {
      globalThis.window.confirm = originalConfirm
    }
  },
}

/** Retains a dirty comment as read-only when external revalidation removes Activity. */
export const ExternalTypeRefreshRemovingActivityRetainsCommentDraft: Story = {
  args: {
    collaboration: issueCollaborationControllerFixture,
    configuration: activityOptionalTypeConfiguration,
    detail: activityOptionalTypeDetail,
    onCommentDraftDirtyChange: fn(),
    onUpdateIssue: createUpdateIssueSpy(),
  },
  render: ({ showAiAssistance = false, ...args }) => (
    <ExternalTypeRevalidationHarness
      taskDetailPaneProps={{
        ...args,
        renderAiAssistance: createStoryAiAssistanceRenderer(showAiAssistance),
      }}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const commentBody = () => canvas.getByRole('textbox', { name: 'コメント本文' })

    await userEvent.type(commentBody(), '外部の種別更新後も保持するコメント')
    await userEvent.click(canvas.getByTestId('simulate-external-type-revalidation'))

    await waitFor(() => expect(commentBody()).toHaveValue('外部の種別更新後も保持するコメント'))
    await expect(commentBody()).toHaveAttribute('readonly')
    await expect(canvas.getByText('この Work Item でコメントを変更する権限がありません。')).toBeVisible()
    await expect(canvas.getByRole('button', { name: /ウォッチ中/u })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: '削除' })).toBeDisabled()
  },
}

/** Detail pane with an explainable Customer impact signal and contributing accounts. */
export const CustomerImpact: Story = {
  args: {
    detail: customerImpactIssueDetail,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByTestId('customer-impact-panel')).toBeVisible()
    await expect(canvas.getByText('顧客 2 社 · Request 3 件')).toBeVisible()
    await expect(canvas.getByText('Acme Corporation')).toBeVisible()
    await expect(canvas.getByText('優先シグナル: high')).toBeVisible()
  },
}

/** Evidence-first Work Item plan with fields, effort, child work, and dependencies. */
export const AiWorkPlan: Story = {
  args: {
    onUpdateIssue: createUpdateIssueSpy(),
    showAiAssistance: true,
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(canvas.getByRole('button', {
      name: '対応する項目をフォームで使用',
    }))

    await expect(canvas.getByRole('textbox', { name: 'Issue' }))
      .toHaveValue('Complete launch accessibility review')
    await expect(canvas.getByRole('combobox', { name: '優先度' }))
      .toHaveValue('high')
    await expect(canvas.getByRole('combobox', { name: 'ステータス' }))
      .toHaveValue('review')
    await expect(canvas.getByRole('spinbutton', { name: '予定工数（分）' }))
      .toHaveValue(null)
    await expect(canvas.getByText('予定工数 · レビュー専用')).toBeVisible()
    await expect(args.onUpdateIssue).not.toHaveBeenCalled()

    const customerImpactInput = canvas.getByRole('textbox', {
      name: 'Customer impact',
    })
    await userEvent.clear(customerImpactInput)
    await userEvent.type(customerImpactInput, 'AccessibilityReviewReady')
    await userEvent.click(canvas.getByRole('button', { name: '変更を保存' }))
    await expect(args.onUpdateIssue).toHaveBeenCalledTimes(1)
    await expect(args.onUpdateIssue).toHaveBeenCalledWith(
      'core-team',
      'wireframe',
      expect.objectContaining({
        priority: 'high',
        title: 'Complete launch accessibility review',
        workflowStatusId: 'review',
      }),
    )
  },
}

/** Manual supported-field edits are confirmed before the audited approval decision. */
export const AiWorkPlanWithManualEdits: Story = {
  args: {
    onUpdateIssue: createUpdateIssueSpy(),
    showAiAssistance: true,
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const titleInput = canvas.getByRole('textbox', { name: 'Issue' })

    await userEvent.clear(titleInput)
    await userEvent.type(titleInput, 'Keep this manual title')
    await userEvent.click(canvas.getByRole('button', {
      name: '対応する項目をフォームで使用',
    }))

    await expect(canvas.getByText('手動の編集を保持しますか？')).toBeVisible()
    await expect(args.onUpdateIssue).not.toHaveBeenCalled()

    await userEvent.click(canvas.getByRole('button', { name: '手動の編集を保持' }))
    await expect(titleInput).toHaveValue('Keep this manual title')

    await userEvent.click(canvas.getByRole('button', {
      name: '対応する項目をフォームで使用',
    }))
    await userEvent.click(canvas.getByRole('button', { name: 'AI draft で置き換え' }))

    await expect(canvas.getByRole('textbox', { name: 'Issue' }))
      .toHaveValue('Complete launch accessibility review')
    await expect(args.onUpdateIssue).not.toHaveBeenCalled()
  },
}

/** Selected task whose detail response is still loading and cannot yet be edited. */
export const Loading: Story = {
  args: {
    detail: undefined,
    isLoading: true,
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByText('詳細を確認しています。')).toBeVisible()
    await expect(canvas.getByRole('button', { name: '変更を保存' })).toBeDisabled()
  },
}

/** Loaded detail pane displaying a recoverable query or mutation error. */
export const Error: Story = {
  args: {
    errorMessage: 'Issue 詳細を保存できませんでした。',
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByRole('alert')).toHaveTextContent('Issue 詳細を保存できませんでした。')
    await expect(canvas.getByRole('button', { name: '変更を保存' })).toBeEnabled()
  },
}

/** Matching detail rendered without update permission. */
export const ReadOnly: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByRole('textbox', { name: 'Issue' })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: '変更を保存' })).toBeDisabled()
    await expect(
      canvas.getByText(
        'このタスクを編集する権限がありません。Workspace の owner または admin に依頼してください。',
      ),
    ).toBeVisible()
  },
}

/** Stale detail for another task is ignored while the current task remains read-only. */
export const MismatchedDetail: Story = {
  args: {
    detail: mismatchedIssueDetail,
    onUpdateIssue: createUpdateIssueSpy(),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const titleInput = canvas.getByRole('textbox', { name: 'Issue' })

    await expect(titleInput).toHaveValue(taskViewStorySelectedTask.title)
    await expect(titleInput).toBeDisabled()
    await expect(canvas.queryByDisplayValue('別のタスクの古い詳細')).not.toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: '変更を保存' })).toBeDisabled()
  },
}

/** Detail pane shown before a task has been selected. */
export const Empty: Story = {
  args: {
    detail: undefined,
    task: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(
      canvas.getByText('タスクを選択すると詳細を確認できます。'),
    ).toBeVisible()
    await expect(canvas.queryByRole('button', { name: '変更を保存' })).not.toBeInTheDocument()
  },
}

/** Detail pane loading state while an explicitly routed Work Item is unresolved. */
export const MissingSelectionLoading: Story = {
  args: {
    detail: undefined,
    isLoading: true,
    task: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByRole('status')).toHaveTextContent('詳細を確認しています。')
    await expect(canvas.queryByText('タスクを選択すると詳細を確認できます。')).not.toBeInTheDocument()
  },
}

/** Detail pane error state while an explicitly routed Work Item cannot be loaded. */
export const MissingSelectionError: Story = {
  args: {
    detail: undefined,
    errorMessage: 'タスク詳細を取得できませんでした',
    isLoading: false,
    task: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.getByRole('alert')).toHaveTextContent('タスク詳細を取得できませんでした')
    await expect(canvas.queryByText('タスクを選択すると詳細を確認できます。')).not.toBeInTheDocument()
  },
}
