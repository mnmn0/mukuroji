import { DEFAULT_WORK_ITEM_TYPE } from '@mukuroji/contracts'
import type { WorkItemRelation } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { TeamIssueScreen } from '../../issues/ui/TeamIssueScreen'
import {
  collaborationWorkspaceMemberFixtures,
  issueCollaborationControllerFixture,
  teamIssueFixtures,
} from '../../issues/fixtures'
import type { TeamIssue } from '../../issues/api'
import type { ProjectMember } from '../../projects/api'
import { projectDirectoryFixtures } from '../../projects/fixtures'
import { fileArtifactsControllerFixture } from '../../files/fixtures'
import {
  teamWorkItemConfigurationFixture,
  workItemCustomFieldValueFixture,
} from '../../work-items/fixtures'

const assigneeOptions: ProjectMember[] = [
  {
    id: 'sato@example.com',
    email: 'sato@example.com',
    name: '佐藤 花子',
    role: 'member',
    updatedAt: '2026-06-08T00:00:00.000Z',
    workspaceStatus: 'active',
  },
  {
    id: 'suzuki@example.com',
    email: 'suzuki@example.com',
    name: '鈴木 大輔',
    role: 'member',
    updatedAt: '2026-06-08T00:00:00.000Z',
    workspaceStatus: 'active',
  },
]

const configuredIssues = [
  {
    ...teamIssueFixtures[0]!,
    workflowSchemaVersion: teamWorkItemConfigurationFixture.schemaVersion,
    workflowStatusId: 'active',
    statusCategory: 'started',
    customFieldValues: workItemCustomFieldValueFixture,
  },
  {
    ...teamIssueFixtures[1]!,
    workflowSchemaVersion: teamWorkItemConfigurationFixture.schemaVersion,
    workflowStatusId: 'ready',
    statusCategory: 'unstarted',
    customFieldValues: workItemCustomFieldValueFixture,
  },
  {
    ...teamIssueFixtures[1]!,
    id: 'release-readiness',
    title: 'リリース準備の判断材料を揃える',
    workflowSchemaVersion: teamWorkItemConfigurationFixture.schemaVersion,
    workflowStatusId: 'backlog',
    statusCategory: 'backlog',
    customFieldValues: workItemCustomFieldValueFixture,
  },
] satisfies Extract<TeamIssue, { source: 'dynamodb' }>[]

/** Configuration with a Team Issue type that deliberately omits the Activity section. */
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
  ],
}

type ExternalTypeRevalidationHarnessProps = {
  /** Team Issue screen inputs rendered before and after the simulated refresh. */
  teamIssueScreenProps: ComponentProps<typeof TeamIssueScreen>
}

/** Simulates an authoritative refresh whose Work Item Type no longer exposes Activity. */
function ExternalTypeRevalidationHarness({
  teamIssueScreenProps,
}: ExternalTypeRevalidationHarnessProps) {
  const [isExternalTypeUpdateApplied, setIsExternalTypeUpdateApplied] = useState(false)
  const initialIssues = teamIssueScreenProps.issues ?? []
  const refreshedIssues = isExternalTypeUpdateApplied
    ? initialIssues.map((issue) => issue.id === 'onboarding-friction'
      ? { ...issue, revision: issue.revision + 1, workItemTypeId: 'brief' }
      : issue)
    : initialIssues

  return (
    <>
      <button
        data-testid="simulate-team-external-type-revalidation"
        onClick={() => setIsExternalTypeUpdateApplied(true)}
        type="button"
      >
        Simulate external type update
      </button>
      <TeamIssueScreen
        {...teamIssueScreenProps}
        issues={refreshedIssues}
      />
    </>
  )
}

const storyRelations = [
  {
    sourceWorkItemId: 'onboarding-friction',
    targetWorkItemId: 'billing-copy',
    type: 'blocks',
    createdAt: '2026-07-12T08:12:00.000Z',
  },
] satisfies readonly WorkItemRelation[]

const crowdedIssues = Array.from({ length: 20 }, (_, index) => {
  const baseIssue = configuredIssues[index % configuredIssues.length]!
  const workflowStatus = [
    { id: 'ready', category: 'unstarted' },
    { id: 'active', category: 'started' },
    { id: 'review', category: 'started' },
    { id: 'done', category: 'completed' },
  ] as const
  const selectedStatus = workflowStatus[index % workflowStatus.length]!

  return {
    ...baseIssue,
    id: `${baseIssue.id}-crowded-${index + 1}`,
    title: `${index + 1}. ${index % 2 === 0 ? '長い Issue 名の依存関係と担当者確認を完了する' : 'Operational backlog triage with release note follow-up'} ${index + 1}`,
    assignedProjectId: index % 2 === 0 ? 'refero' : 'brand-refresh',
    workflowStatusId: selectedStatus.id,
    statusCategory: selectedStatus.category,
    priority: (['high', 'medium', 'low'] as const)[index % 3],
  }
})

const onSelectIssueAction = fn()

const meta = {
  title: 'Application/Teams/Issue Page',
  component: TeamIssueScreen,
  parameters: {
    layout: 'fullscreen',
  },
  args: {
    locale: 'ja',
    assigneeOptions,
    artifacts: fileArtifactsControllerFixture,
    collaboration: issueCollaborationControllerFixture,
    currentWorkspaceMemberKey: 'demo@example.com',
    issues: configuredIssues,
    relations: storyRelations,
    resolvedConfiguration: { configuration: teamWorkItemConfigurationFixture },
    onAddRelation: async () => undefined,
    onCreateIssue: async () => undefined,
    onDeleteRelation: async () => undefined,
    onSelectIssue: onSelectIssueAction,
    onUpdateIssue: async () => undefined,
    selectedIssueId: 'onboarding-friction',
    teamId: 'core-team',
    teamName: 'コアチーム',
    teams: projectDirectoryFixtures,
    userInitial: 'J',
    workspaceMembers: collaborationWorkspaceMemberFixtures,
  },
} satisfies Meta<typeof TeamIssueScreen>

/**
 * TeamIssueScreen を fullscreen layout で確認する Storybook metadata です。
 */
export default meta

/**
 * チーム Issue 画面 Story の型です。
 */
type Story = StoryObj<typeof meta>

/**
 * チーム所有 Issue を一覧と詳細ペインで表示する標準状態です。
 */
export const Default: Story = {}

/** Confirms that a dirty Team Issue comment is retained when Activity would be removed. */
export const TypeChangeRemovingActivityProtectsCommentDraft: Story = {
  args: {
    onCommentDraftDirtyChange: fn(),
    resolvedConfiguration: { configuration: activityOptionalTypeConfiguration },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const commentBody = within(canvas.getByTestId('issue-collaboration-panel')).getByRole('textbox')
    const typeSelect = within(canvas.getByTestId('team-issue-detail-pane')).getByRole('combobox', {
      name: 'Work Item Type',
    })
    const composerButtons = within(canvas.getByTestId('issue-collaboration-panel'))
      .getAllByRole('button')
      .filter((button) => /コメント|送信|キャンセル|破棄|プレビュー/u.test(button.textContent ?? ''))
    expect(composerButtons.length).toBeGreaterThan(0)
    for (const button of composerButtons) {
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44)
    }
    await userEvent.type(commentBody, 'Team Issue の種別変更でも保持するコメント')

    const originalConfirm = globalThis.window.confirm
    let confirmCount = 0
    globalThis.window.confirm = () => {
      confirmCount += 1
      return false
    }
    try {
      await userEvent.selectOptions(typeSelect, 'brief')
      await expect(typeSelect).toHaveValue(DEFAULT_WORK_ITEM_TYPE.id)
      await expect(commentBody).toHaveValue('Team Issue の種別変更でも保持するコメント')
      expect(confirmCount).toBe(1)

      globalThis.window.confirm = () => true
      await userEvent.selectOptions(typeSelect, 'brief')
      await expect(typeSelect).toHaveValue('brief')
      await expect(canvas.queryByTestId('issue-collaboration-panel')).not.toBeInTheDocument()
      expect(args.onCommentDraftDirtyChange).toHaveBeenCalledWith(false, 'onboarding-friction')
    } finally {
      globalThis.window.confirm = originalConfirm
    }
  },
}

/** Retains a dirty Team Issue comment as read-only after external type revalidation. */
export const ExternalTypeRefreshRemovingActivityRetainsCommentDraft: Story = {
  args: {
    onCommentDraftDirtyChange: fn(),
    resolvedConfiguration: { configuration: activityOptionalTypeConfiguration },
  },
  render: (args) => (
    <ExternalTypeRevalidationHarness teamIssueScreenProps={args} />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const panel = within(canvas.getByTestId('issue-collaboration-panel'))
    const commentBody = panel.getByRole('textbox', { name: 'コメント本文' })

    await userEvent.type(commentBody, '外部更新後も保持する Team Issue コメント')
    await userEvent.click(canvas.getByTestId('simulate-team-external-type-revalidation'))

    await waitFor(() => expect(commentBody).toHaveValue('外部更新後も保持する Team Issue コメント'))
    await expect(commentBody).toHaveAttribute('readonly')
    await expect(canvas.getByText('この Work Item でコメントを変更する権限がありません。')).toBeVisible()
    await expect(panel.getByRole('button', { name: /ウォッチ中/u })).toBeDisabled()
    await expect(panel.getByRole('button', { name: '削除' })).toBeDisabled()
  },
}

/**
 * Issue 作成フォームを開いた状態です。
 */
export const CreateOpen: Story = {
  args: {
    defaultCreateIssueOpen: true,
  },
}

/**
 * Duplicates the selected Work Item into an editable create draft, drops the copied contributor
 * plan, and saves the edited copy.
 */
export const DuplicateIntoDraft: Story = {
  args: {
    issues: configuredIssues.map((issue) => issue.id === 'onboarding-friction'
      ? {
          ...issue,
          // The create form applies the field pattern `\S+` to the whole value, so use one word.
          customFieldValues: { ...issue.customFieldValues, 'customer-impact': 'Enterprise-setup-without-support' },
          contributorAssignments: [
            {
              assignmentId: 'onboarding-friction-review',
              memberUserId: 'suzuki@example.com',
              plannedEffortMinutes: 60,
              status: 'in-progress',
            },
          ],
        }
      : issue),
    onCreateIssue: fn(async () => undefined),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId('team-issue-duplicate'))

    const form = await canvas.findByTestId('create-issue-form')
    await expect(within(form).getByTestId('create-issue-duplicate-note')).toBeVisible()
    const title = within(form).getByRole('textbox', { name: 'Issue 名' })
    await expect(title).toHaveValue('初回オンボーディングの離脱要因を減らす')
    await expect(args.onCreateIssue).not.toHaveBeenCalled()

    await userEvent.clear(title)
    await userEvent.type(title, 'オンボーディングの離脱要因を減らす（第2期）')
    await userEvent.click(within(form).getByTestId('create-issue-duplicate-contributors'))
    await userEvent.click(within(form).getByRole('button', { name: 'Issue を作成' }))

    await waitFor(() => expect(args.onCreateIssue).toHaveBeenCalledTimes(1))
    await expect(args.onCreateIssue).toHaveBeenCalledWith(expect.objectContaining({
      title: 'オンボーディングの離脱要因を減らす（第2期）',
      assignedProjectId: 'refero',
      assigneeUserId: 'sato@example.com',
      priority: 'high',
      customFieldValues: expect.objectContaining({
        'customer-impact': 'Enterprise-setup-without-support',
        'story-points': 8,
      }),
    }))
    await expect(args.onCreateIssue).not.toHaveBeenCalledWith(expect.objectContaining({
      contributorAssignments: expect.anything(),
    }))
  },
}

/**
 * Issue 詳細取得失敗時の表示です。
 */
export const DetailError: Story = {
  args: {
    detailErrorMessage: 'Issue 詳細を取得できませんでした。',
  },
}

/**
 * 長い Issue 名と混雑データの表示です。
 */
export const LongCrowdedData: Story = {
  args: {
    issues: crowdedIssues,
    selectedIssueId: 'onboarding-friction-crowded-1',
  },
}

/** Opens one Work Item as its own page, with the body and timeline beside the right column. */
export const WorkItemPage: Story = {
  args: {
    listBackLink: <a className="inline-flex min-h-[44px] items-center font-semibold text-[var(--workbench-primary-text)]" href="#list">← 一覧に戻る</a>,
    selectedIssueId: 'onboarding-friction',
  },
}

/** Names a Work Item the Team does not have, so the page says so instead of opening another one. */
export const WorkItemPageNotFound: Story = {
  args: {
    listBackLink: <a href="#list">← 一覧に戻る</a>,
    selectedIssueId: 'missing-work-item',
  },
}
