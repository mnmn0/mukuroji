import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { agentRunDispatchRepositoryFixtures } from '../agentRunFixtures'
import type { AgentRunDispatchOutcome } from '../mutations/useDispatchWorkItemToAgent'
import { GitHubAgentDispatchAction, type GitHubAgentDispatchActionProps } from './GitHubAgentDispatchAction'

const [webRepository] = agentRunDispatchRepositoryFixtures
const actionsUrl = 'https://github.com/acme/onboarding-web/actions'

const meta = {
  title: 'Application/Work Items/GitHubAgentDispatchAction',
  component: GitHubAgentDispatchAction,
  args: {
    onDispatch: fn(async (): Promise<AgentRunDispatchOutcome> => ({ status: 'dispatched', repository: webRepository?.repository ?? '', actionsUrl })),
    onRetry: fn(),
    options: { status: 'loaded', value: { available: true, repositories: agentRunDispatchRepositoryFixtures.slice(0, 1) } },
    t: createTranslator('ja'),
  },
  decorators: [
    (Story) => <div className="mx-auto w-full max-w-xl bg-surface px-5 py-4"><Story /></div>,
  ],
} satisfies Meta<typeof GitHubAgentDispatchAction>

export default meta

/** Hand-off scenarios. */
type Story = StoryObj<typeof meta>

/** One linked repository: the hand-off is one click. */
export const SingleRepository: Story = {}

/** Several linked repositories: the member chooses one before handing off. */
export const ChooseRepository: Story = {
  args: {
    options: { status: 'loaded', value: { available: true, repositories: agentRunDispatchRepositoryFixtures } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const action = canvas.getByRole('button', { name: 'GitHub の agent に渡す' })
    await expect(action).toBeDisabled()
    await userEvent.click(canvas.getByRole('radio', { name: 'acme/onboarding-api' }))
    await expect(action).toBeEnabled()
  },
}

/** The task is not Ready, so the action is disabled and says why. */
export const BlockedNotReady: Story = {
  args: {
    options: { status: 'loaded', value: { available: false, blockedReason: 'not-ready', repositories: agentRunDispatchRepositoryFixtures } },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const action = canvas.getByRole('button', { name: 'GitHub の agent に渡す' })
    await expect(action).toBeDisabled()
    await expect(action).toHaveAccessibleDescription('エージェントが着手できる状態（Ready）にすると渡せます。')
  },
}

/**
 * After the hand-off, the action links to the repository's GitHub Actions page. The options read
 * again report the hand-off pending, as they do after the real request.
 */
export const Dispatched: Story = {
  render: function DispatchedStory(args) {
    const [options, setOptions] = useState(args.options)
    const onDispatch: GitHubAgentDispatchActionProps['onDispatch'] = args.onDispatch
    /**
     * Hands off as the args do, then reads the options as the server reports them afterwards.
     *
     * @param repositoryId - Repository the request names.
     * @returns The outcome the args give.
     */
    async function dispatch(repositoryId: string) {
      const outcome = await onDispatch(repositoryId)
      setOptions({ status: 'loaded', value: { available: false, blockedReason: 'dispatch-pending', repositories: agentRunDispatchRepositoryFixtures.slice(0, 1) } })
      return outcome
    }
    return <GitHubAgentDispatchAction {...args} onDispatch={dispatch} options={options} />
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'GitHub の agent に渡す' }))
    await expect(args.onDispatch).toHaveBeenCalledWith('100200300')
    await expect(canvas.getByRole('status')).toHaveTextContent('acme/onboarding-web の GitHub Actions に渡しました。')
    const link = canvas.getByRole('link', { name: 'GitHub Actions で進み具合を見る（新しいタブ）' })
    await expect(link).toHaveAttribute('href', actionsUrl)
    await expect(link).toHaveFocus()
  },
}

/** GitHub refused the event, usually because the GitHub App lacks Contents write. */
export const GitHubRejected: Story = {
  args: {
    onDispatch: fn(async (): Promise<AgentRunDispatchOutcome> => ({ status: 'failed', reason: 'github-rejected' })),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'GitHub の agent に渡す' }))
    await expect(canvas.getByRole('alert')).toHaveTextContent('GitHub が受け付けませんでした。')
    await expect(canvas.getByRole('button', { name: 'GitHub の agent に渡す' })).toBeEnabled()
  },
}

/**
 * No answer arrived, and the options read again report the hand-off pending. The action still
 * offers to send the same request again, which returns the recorded dispatch.
 */
export const Unanswered: Story = {
  render: function UnansweredStory(args) {
    const [options, setOptions] = useState(args.options)
    const onDispatch: GitHubAgentDispatchActionProps['onDispatch'] = args.onDispatch
    /**
     * Hands off as the args do, then reads the options as the server reports them afterwards.
     *
     * @param repositoryId - Repository the request names.
     * @returns The outcome the args give.
     */
    async function dispatch(repositoryId: string) {
      const outcome = await onDispatch(repositoryId)
      setOptions({ status: 'loaded', value: { available: false, blockedReason: 'dispatch-pending', repositories: agentRunDispatchRepositoryFixtures.slice(0, 1) } })
      return outcome
    }
    return <GitHubAgentDispatchAction {...args} onDispatch={dispatch} options={options} />
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    args.onDispatch.mockResolvedValueOnce({ status: 'unanswered', repositoryId: '100200300' })
    await userEvent.click(canvas.getByRole('button', { name: 'GitHub の agent に渡す' }))
    await expect(canvas.getByRole('alert')).toHaveTextContent('応答が届かず、渡せたかどうか分かりません。')
    const resend = canvas.getByRole('button', { name: '同じ依頼を送り直す' })
    await expect(resend).toBeEnabled()
    await expect(resend).toHaveFocus()
    await expect(canvas.queryByRole('button', { name: 'GitHub の agent に渡す' })).toBeNull()
    await userEvent.click(resend)
    await expect(args.onDispatch).toHaveBeenNthCalledWith(2, '100200300')
    await expect(canvas.getByRole('link', { name: 'GitHub Actions で進み具合を見る（新しいタブ）' })).toHaveAttribute('href', actionsUrl)
  },
}

/** The options could not be read; the member can read them again. */
export const LoadFailed: Story = {
  args: { options: { status: 'failed' } },
}

/**
 * The hand-off succeeded but reading the options again failed. The confirmed hand-off and its
 * Actions link stay visible beside the read error and its retry.
 */
export const DispatchedThenLoadFailed: Story = {
  render: function DispatchedThenLoadFailedStory(args) {
    const [options, setOptions] = useState(args.options)
    const onDispatch: GitHubAgentDispatchActionProps['onDispatch'] = args.onDispatch
    /**
     * Hands off as the args do, then fails to read the options again.
     *
     * @param repositoryId - Repository the request names.
     * @returns The outcome the args give.
     */
    async function dispatch(repositoryId: string) {
      const outcome = await onDispatch(repositoryId)
      setOptions({ status: 'failed' })
      return outcome
    }
    return <GitHubAgentDispatchAction {...args} onDispatch={dispatch} options={options} />
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'GitHub の agent に渡す' }))
    await expect(canvas.getByRole('status')).toHaveTextContent('acme/onboarding-web の GitHub Actions に渡しました。')
    const link = canvas.getByRole('link', { name: 'GitHub Actions で進み具合を見る（新しいタブ）' })
    await expect(link).toHaveAttribute('href', actionsUrl)
    await expect(link).toHaveFocus()
    await userEvent.click(canvas.getByRole('button', { name: '渡せるかをもう一度確認' }))
    await expect(args.onRetry).toHaveBeenCalledTimes(1)
  },
}

/** English labels while a hand-off from earlier is still pending. */
export const EnglishDispatchPending: Story = {
  args: {
    options: { status: 'loaded', value: { available: false, blockedReason: 'dispatch-pending', repositories: agentRunDispatchRepositoryFixtures } },
    t: createTranslator('en'),
  },
}
