import type { Meta, StoryObj } from '@storybook/react-vite'
import { createDefaultUnscheduledWorkItemSchedule } from '@mukuroji/contracts'
import { useState } from 'react'
import { expect, userEvent, within } from 'storybook/test'
import { agentSettingsFixture } from '../../features/agent-settings/fixtures'
import { createTranslator } from '../../shared/i18n/i18n'
import { referoTaskFixtures } from '../../tasks/fixtures'
import { agentRunDispatchRepositoryFixtures } from '../agentRunFixtures'
import { teamWorkItemConfigurationFixture } from '../fixtures'
import { TaskHandoffPanel, type TaskHandoffPanelProps } from './TaskHandoffPanel'

const task = {
  ...referoTaskFixtures[0],
  workflowStatusId: 'active',
  description: '目的: モバイルでもタスクを迷わず確認できること。\n完了条件: キーボード操作と狭い画面での表示を検証し、差分と結果を共有する。',
}

/** Storybook metadata of TaskHandoffPanel. */
const meta = {
  title: 'Application/Work Items/TaskHandoffPanel',
  component: TaskHandoffPanel,
  args: {
    configuration: teamWorkItemConfigurationFixture,
    includeDescription: true,
    task,
    t: createTranslator('ja'),
  },
  decorators: [
    (Story) => <div className="mx-auto w-full max-w-xl bg-surface px-5 py-4"><Story /></div>,
  ],
} satisfies Meta<typeof TaskHandoffPanel>

export default meta
/** Interactive handoff scenarios for Storybook validation. */
type Story = StoryObj<typeof meta>

/** Shows the saved preview and supports manual copying without clipboard permission. */
export const SavedBrief: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByText('エージェントへ引き継ぐ'))
    const preview = canvas.getByRole('textbox', { name: '引き継ぎ内容' })
    if (!(preview instanceof HTMLTextAreaElement)) throw new Error('Expected a handoff preview textarea')
    await expect(preview.value).toContain('Team ID: core-team')
    await userEvent.click(canvas.getByRole('button', { name: '全文を選択' }))
    await expect(preview).toHaveFocus()
    if (preview instanceof HTMLTextAreaElement) {
      await expect(preview.selectionStart).toBe(0)
      await expect(preview.selectionEnd).toBe(preview.value.length)
    }
  },
}

/** Presents an English brief with an omitted description and no deadline. */
export const EnglishWithoutDescription: Story = {
  args: {
    includeDescription: false,
    task: { ...task, dueDate: '', schedule: createDefaultUnscheduledWorkItemSchedule(), assignedProjectId: undefined },
    t: createTranslator('en'),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByText('Hand off to an agent'))
  },
}

/** Keeps the visible preview usable when the browser denies clipboard writes. */
export const ClipboardDenied: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('Clipboard denied') } },
    })
    try {
      await userEvent.click(canvas.getByText('エージェントへ引き継ぐ'))
      await userEvent.click(canvas.getByRole('button', { name: '引き継ぎ内容をコピー' }))
      await expect(canvas.getByRole('alert')).toHaveTextContent('コピーできませんでした。')
      await expect(canvas.getByRole('textbox', { name: '引き継ぎ内容' })).toHaveFocus()
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  },
}

/** Simulates an external task revision while keeping the panel mounted. */
function RevisionHarness(props: TaskHandoffPanelProps) {
  const [revision, setRevision] = useState(props.task.revision)
  return (
    <>
      <button className="workbench-button-secondary mb-4 min-h-[44px] px-3" onClick={() => setRevision((value) => value + 1)} type="button">Load newer revision</button>
      <TaskHandoffPanel {...props} task={{ ...props.task, revision }} />
    </>
  )
}

/** Clears a successful clipboard message when a newer saved revision arrives, keeping the disclosure open. */
export const RevisionChanged: Story = {
  render: (args) => <RevisionHarness {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } })
    try {
      await userEvent.click(canvas.getByText('エージェントへ引き継ぐ'))
      await userEvent.click(canvas.getByRole('button', { name: '引き継ぎ内容をコピー' }))
      await expect(canvas.getByRole('status')).toHaveTextContent('コピーしました')
      await userEvent.click(canvas.getByRole('button', { name: 'Load newer revision' }))
      await expect(canvas.queryByRole('status')).toBeNull()
      // The disclosure stays open across a newer snapshot, so the refreshed brief is visible without toggling it.
      await expect(canvas.getByTestId('task-handoff-panel')).toHaveAttribute('open')
      const preview = canvas.getByRole('textbox', { name: '引き継ぎ内容' })
      if (!(preview instanceof HTMLTextAreaElement)) throw new Error('Expected a handoff preview textarea')
      await expect(preview.value).toContain('取得済み revision: 2')
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  },
}

/** Ignores completion of an old clipboard request after the selected snapshot changes. */
export const PendingCopyRevisionChanged: Story = {
  render: (args) => <RevisionHarness {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    let finishCopy: (() => void) | undefined
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => new Promise<void>((resolve) => { finishCopy = resolve }) },
    })
    try {
      await userEvent.click(canvas.getByText('エージェントへ引き継ぐ'))
      await userEvent.click(canvas.getByRole('button', { name: '引き継ぎ内容をコピー' }))
      await expect(canvas.getByRole('button', { name: 'コピー中…' })).toBeDisabled()
      await userEvent.click(canvas.getByRole('button', { name: 'Load newer revision' }))
      finishCopy?.()
      await expect(canvas.getByTestId('task-handoff-panel')).toHaveAttribute('open')
      await expect(canvas.queryByRole('status')).toBeNull()
      await expect(canvas.getByRole('button', { name: '引き継ぎ内容をコピー' })).toBeEnabled()
      const preview = canvas.getByRole('textbox', { name: '引き継ぎ内容' })
      if (!(preview instanceof HTMLTextAreaElement)) throw new Error('Expected a handoff preview textarea')
      await expect(preview.value).toContain('取得済み revision: 2')
    } finally {
      finishCopy?.()
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  },
}

/** Requests the GitHub hand-off story's stubbed server received. */
const githubHandoffRequests: { method: string; path: string; idempotencyKey: string | null; body?: string }[] = []

/**
 * Answers the requests of a signed-in handoff panel: no Agent Runs or Documents, Ready settings, and
 * two repositories until a hand-off is recorded.
 *
 * @param input - Requested URL.
 * @param init - Request options.
 * @returns Stubbed response.
 */
async function answerGitHubHandoff(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
  const method = init?.method ?? 'GET'
  githubHandoffRequests.push({
    method,
    path: url.pathname,
    idempotencyKey: new Headers(init?.headers).get('Idempotency-Key'),
    ...(typeof init?.body === 'string' ? { body: init.body } : {}),
  })
  const dispatched = githubHandoffRequests.some((request) => request.method === 'POST')
  if (url.pathname.endsWith('/agent-runs/dispatches')) {
    return Response.json({
      dispatch: { dispatchId: `dsp_${'0'.repeat(32)}`, repository: 'acme/onboarding-api', state: 'dispatched', createdAt: '2026-12-15T01:00:00.000Z' },
      actionsUrl: 'https://github.com/acme/onboarding-api/actions',
    }, { status: 201 })
  }
  if (url.pathname.endsWith('/agent-runs/dispatch-options')) {
    return Response.json(dispatched
      ? { available: false, blockedReason: 'dispatch-pending', repositories: agentRunDispatchRepositoryFixtures }
      : { available: true, repositories: agentRunDispatchRepositoryFixtures })
  }
  if (url.pathname.endsWith('/agent-runs')) return Response.json({ items: [], hasMore: false })
  if (url.pathname.endsWith('/agent-settings')) return Response.json({ ...agentSettingsFixture, teamId: task.teamId, requireAcceptanceCriteria: false })
  if (url.pathname.endsWith('/document-backlinks')) return Response.json({ backlinks: [] })
  return Response.json({ message: 'Not stubbed.' }, { status: 404 })
}

/** A Ready task's assignee hands it to the GitHub agent in a chosen repository. */
export const GitHubHandoff: Story = {
  args: {
    accessToken: 'story-github-handoff',
    task: { ...task, workflowStatusId: 'ready', statusCategory: 'unstarted', relationIds: [] },
  },
  beforeEach: () => {
    const originalFetch = globalThis.fetch
    githubHandoffRequests.length = 0
    globalThis.fetch = answerGitHubHandoff
    return () => {
      globalThis.fetch = originalFetch
    }
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByText('エージェントへ引き継ぐ'))
    await userEvent.click(await canvas.findByRole('radio', { name: 'acme/onboarding-api' }))
    await userEvent.click(canvas.getByRole('button', { name: 'GitHub の agent に渡す' }))
    await expect(await canvas.findByRole('status')).toHaveTextContent('acme/onboarding-api の GitHub Actions に渡しました。')
    const post = githubHandoffRequests.find((request) => request.method === 'POST')
    // The request names the Work Item this screen shows (the fixture has no key), so the server refuses one created again under its ID.
    await expect(post?.body).toBe(JSON.stringify({
      repositoryId: '100200301', expectedCreatedAt: task.createdAt, expectedKey: null,
    }))
    await expect(post?.idempotencyKey).toBeTruthy()
  },
}
