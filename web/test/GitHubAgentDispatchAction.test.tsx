import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentRunDispatchOptionsResponse } from '@mukuroji/contracts'
import { createAgentRunDispatch, getAgentRunDispatchOptions } from '../src/work-items/api/agentRuns'
import { agentRunDispatchRepositoryFixtures } from '../src/work-items/agentRunFixtures'
import { createAgentDispatcher, dispatchWorkItemToAgent } from '../src/work-items/mutations/useDispatchWorkItemToAgent'
import { pendingRefreshInterval, retryWhilePending } from '../src/work-items/queries/useAgentRunDispatchOptions'
import { GitHubAgentDispatchAction, type GitHubAgentDispatchOptionsState } from '../src/work-items/ui/GitHubAgentDispatchAction'
import { toGitHubAgentDispatchOptionsState } from '../src/work-items/ui/gitHubAgentDispatchOptionsState'
import { TaskHandoffPanel } from '../src/work-items/ui/TaskHandoffPanel'
import { createMutationRequestRunner } from '../src/shared/api/mutationHeaders'
import { createTranslator } from '../src/shared/i18n/i18n'
import { referoTaskFixtures } from '../src/tasks/fixtures'

const t = createTranslator('en')
const originalFetch = globalThis.fetch
const dispatchId = `dsp_${'a'.repeat(32)}`
/** Dispatch request for the Work Item `task-1` as the screen shows it. */
const dispatchRequest = { repositoryId: '100200300', expectedCreatedAt: '2026-12-01T00:00:00.000Z', expectedKey: 'CORE-1' }
const created = {
  dispatch: { dispatchId, repository: 'acme/onboarding-web', state: 'dispatched', createdAt: '2026-12-15T01:00:00.000Z' },
  actionsUrl: 'https://github.com/acme/onboarding-web/actions',
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** One request the stubbed fetch received. */
type RecordedRequest = {
  /** Requested URL. */
  url: string
  /** Request options. */
  init?: RequestInit
}

/**
 * Replaces fetch with one that answers each request with the next response, or throws it.
 *
 * @param responses - Responses in order; an Error is thrown as a lost connection.
 * @returns Requests the stub received.
 */
function respondWith(...responses: ({ status: number; body: unknown } | Error)[]): RecordedRequest[] {
  const requests: RecordedRequest[] = []
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init })
    const next = responses.shift()
    if (!next) throw new Error('Unexpected request')
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } })
  }, { preconnect: originalFetch.preconnect })
  return requests
}

/**
 * Renders the action with loaded options.
 *
 * @param value - Options the server returned.
 * @returns Markup.
 */
function renderLoaded(value: AgentRunDispatchOptionsResponse) {
  return renderAction({ status: 'loaded', value })
}

/**
 * Renders the action with a read state.
 *
 * @param options - Read state.
 * @returns Markup.
 */
function renderAction(options: GitHubAgentDispatchOptionsState) {
  return renderToStaticMarkup(
    <GitHubAgentDispatchAction
      onDispatch={async () => ({ status: 'failed', reason: 'failed' })}
      onRetry={() => undefined}
      options={options}
      t={t}
    />,
  )
}

describe('GitHub agent dispatch API', () => {
  test('reads available and blocked options and rejects malformed ones', async () => {
    const requests = respondWith(
      { status: 200, body: { available: true, repositories: agentRunDispatchRepositoryFixtures } },
      { status: 200, body: { available: false, blockedReason: 'not-ready', repositories: [] } },
      { status: 200, body: { available: true, repositories: [] } },
      { status: 200, body: { available: false, blockedReason: 'unknown', repositories: [] } },
      { status: 200, body: { available: true, repositories: [{ repositoryId: 'acme', repository: 'acme/web' }] } },
    )
    expect(await getAgentRunDispatchOptions('token', 'core', 'task/1')).toEqual({ available: true, repositories: agentRunDispatchRepositoryFixtures })
    expect(requests[0]?.url).toEndWith('/teams/core/work-items/task%2F1/agent-runs/dispatch-options')
    expect(await getAgentRunDispatchOptions('token', 'core', 'task-1')).toEqual({ available: false, blockedReason: 'not-ready', repositories: [] })
    for (let index = 0; index < 3; index += 1) {
      await expect(getAgentRunDispatchOptions('token', 'core', 'task-1')).rejects.toMatchObject({ status: 502 })
    }
  })

  test('posts the repository with the idempotency key and accepts only an https Actions link', async () => {
    const requests = respondWith(
      { status: 201, body: created },
      { status: 201, body: { ...created, actionsUrl: 'javascript:alert(1)' } },
    )
    const context = { idempotencyKey: 'key-1', correlationId: 'correlation-1' }
    expect(await createAgentRunDispatch('token', 'core', 'task-1', dispatchRequest, context)).toEqual(created)
    expect(requests[0]?.url).toEndWith('/teams/core/work-items/task-1/agent-runs/dispatches')
    expect(requests[0]?.init?.method).toBe('POST')
    expect(requests[0]?.init?.body).toBe(JSON.stringify(dispatchRequest))
    expect(new Headers(requests[0]?.init?.headers).get('Idempotency-Key')).toBe('key-1')
    await expect(createAgentRunDispatch('token', 'core', 'task-1', dispatchRequest, context)).rejects.toMatchObject({ status: 502 })
  })
})

describe('dispatchWorkItemToAgent', () => {
  /**
   * Builds the mutation input with a counting refresh.
   *
   * @returns Input and the number of refreshes so far.
   */
  function createInput() {
    const refreshes = { count: 0 }
    return {
      refreshes,
      input: { accessToken: 'token', teamId: 'core', workItemId: 'task-1', workItemCreatedAt: '2026-12-01T00:00:00.000Z', workItemKey: 'CORE-1', refreshOptions: async () => { refreshes.count += 1 } },
    }
  }

  test('reports a request without an answer as unanswered, and sends it again with the same key', async () => {
    const requests = respondWith(
      new TypeError('Failed to fetch'),
      { status: 500, body: { code: 'InternalServerError', message: 'Failed.' } },
      { status: 201, body: created },
    )
    const runner = createMutationRequestRunner()
    const { input, refreshes } = createInput()
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({
      status: 'dispatched', repository: 'acme/onboarding-web', actionsUrl: created.actionsUrl,
    })
    const keys = requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key'))
    expect(keys[0]).toBeTruthy()
    expect(keys).toEqual([keys[0], keys[0], keys[0]])
    expect(requests.map((request) => request.init?.body)).toEqual(Array(3).fill(JSON.stringify(dispatchRequest)))
    expect(refreshes.count).toBe(3)
  })

  test('keeps the key when the server answers that the dispatch is still being sent', async () => {
    const requests = respondWith(
      { status: 409, body: { code: 'AgentDispatchConflict', message: 'This dispatch is still being sent.' } },
      { status: 201, body: created },
    )
    const runner = createMutationRequestRunner()
    const { input } = createInput()
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    expect((await dispatchWorkItemToAgent(runner, input, '100200300')).status).toBe('dispatched')
    const keys = requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key'))
    expect(keys[1]).toBe(keys[0])
  })

  test('sends an unanswered request again for the Work Item it first named, even after the screen shows another', async () => {
    const requests = respondWith(
      new TypeError('Failed to fetch'),
      { status: 409, body: { code: 'AgentDispatchWorkItemChanged', message: 'Created again.' } },
      { status: 201, body: created },
    )
    const dispatcher = createAgentDispatcher(createMutationRequestRunner())
    const { input } = createInput()
    expect(await dispatcher(input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    // The screen now shows a Work Item created again under the same ID.
    const recreated = { ...input, workItemCreatedAt: '2026-12-02T00:00:00.000Z', workItemKey: 'CORE-9' }
    expect(await dispatcher(recreated, '100200300')).toEqual({ status: 'failed', reason: 'changed' })
    expect((await dispatcher(recreated, '100200300')).status).toBe('dispatched')
    expect(requests.map((request) => request.init?.body)).toEqual([
      JSON.stringify(dispatchRequest),
      JSON.stringify(dispatchRequest),
      JSON.stringify({ ...dispatchRequest, expectedCreatedAt: '2026-12-02T00:00:00.000Z', expectedKey: 'CORE-9' }),
    ])
    const keys = requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key'))
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  test('sends another Work Item with its own generation after an unanswered request', async () => {
    const requests = respondWith(new TypeError('Failed to fetch'), { status: 201, body: created })
    const dispatcher = createAgentDispatcher(createMutationRequestRunner())
    const { input } = createInput()
    expect(await dispatcher(input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    // The same screen now shows another task, handed to the same repository.
    const other = { ...input, workItemId: 'wi-other', workItemCreatedAt: '2026-12-03T00:00:00.000Z', workItemKey: 'CORE-7' }
    expect((await dispatcher(other, '100200300')).status).toBe('dispatched')
    expect(requests[1]?.url).toContain('/work-items/wi-other/')
    expect(requests[1]?.init?.body).toBe(JSON.stringify({ ...dispatchRequest, expectedCreatedAt: '2026-12-03T00:00:00.000Z', expectedKey: 'CORE-7' }))
    const keys = requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key'))
    expect(keys[1]).not.toBe(keys[0])
  })

  test('ends the key of an unanswered request once the server answers it', async () => {
    const requests = respondWith(
      new TypeError('Failed to fetch'),
      { status: 409, body: { code: 'AgentDispatchBlocked', message: 'Blocked.', blockedReason: 'not-ready' } },
      { status: 201, body: created },
    )
    const runner = createMutationRequestRunner()
    const { input } = createInput()
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({ status: 'unanswered', repositoryId: '100200300' })
    expect(await dispatchWorkItemToAgent(runner, input, '100200300')).toEqual({ status: 'failed', reason: 'changed' })
    expect((await dispatchWorkItemToAgent(runner, input, '100200300')).status).toBe('dispatched')
    const keys = requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key'))
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  test('sends a new key after GitHub refused the dispatch, and names each refusal', async () => {
    const requests = respondWith(
      { status: 502, body: { code: 'AgentDispatchGitHubRejected', message: 'Rejected.' } },
      { status: 503, body: { code: 'AgentDispatchGitHubUnavailable', message: 'Unavailable.' } },
      { status: 409, body: { code: 'AgentDispatchBlocked', message: 'Blocked.', blockedReason: 'dispatch-pending' } },
      { status: 409, body: { code: 'AgentDispatchFailed', message: 'Failed.' } },
      { status: 409, body: { code: 'AgentDispatchWorkItemChanged', message: 'Created again.' } },
    )
    const runner = createMutationRequestRunner()
    const { input } = createInput()
    const reasons = []
    for (let index = 0; index < 5; index += 1) reasons.push(await dispatchWorkItemToAgent(runner, input, '100200300'))
    expect(reasons).toEqual([
      { status: 'failed', reason: 'github-rejected' },
      { status: 'failed', reason: 'github-unavailable' },
      { status: 'failed', reason: 'changed' },
      { status: 'failed', reason: 'failed' },
      { status: 'failed', reason: 'changed' },
    ])
    const keys = new Set(requests.map((request) => new Headers(request.init?.headers).get('Idempotency-Key')))
    expect(keys.size).toBe(5)
    // Each request names the Work Item the screen showed.
    expect(requests.every((request) => request.init?.body === JSON.stringify(dispatchRequest))).toBe(true)
  })
})

describe('GitHubAgentDispatchAction', () => {
  test('shows nothing while loading or when the deployment has no GitHub App', () => {
    expect(renderAction({ status: 'loading' })).toBe('')
    expect(renderLoaded({ available: false, blockedReason: 'github-app-not-configured', repositories: [] })).toBe('')
  })

  test('offers one click for one repository and a choice for several', () => {
    const single = renderLoaded({ available: true, repositories: agentRunDispatchRepositoryFixtures.slice(0, 1) })
    expect(single).toContain('Claude Code works in a workflow of acme/onboarding-web and opens a pull request.')
    expect(single).not.toContain('type="radio"')
    expect(single).toMatch(/<button[^>]*data-testid="github-agent-dispatch-action"(?![^>]*disabled)[^>]*>Hand off to the GitHub agent<\/button>/)

    const several = renderLoaded({ available: true, repositories: agentRunDispatchRepositoryFixtures })
    expect(several.match(/type="radio"/g)).toHaveLength(2)
    expect(several).toContain('<legend')
    expect(several).toMatch(/<button[^>]*disabled=""[^>]*>Hand off to the GitHub agent<\/button>/)
  })

  test('keeps a blocked action visible, disabled, and described by its reason', () => {
    const html = renderLoaded({ available: false, blockedReason: 'not-accepting-runs', repositories: agentRunDispatchRepositoryFixtures })
    const describedBy = /<button aria-describedby="([^"]+)"[^>]*disabled=""/.exec(html)?.[1]
    expect(describedBy).toBeTruthy()
    expect(html).toContain(`id="${describedBy}">${t('agents.handoff.github.blocked.notAcceptingRuns')}</p>`)
    expect(html).not.toContain('type="radio"')
  })

  test('names the missing Web application origin instead of hiding the action', () => {
    const html = renderLoaded({ available: false, blockedReason: 'web-app-origin-not-configured', repositories: [] })
    expect(html).toContain(t('agents.handoff.github.blocked.webAppOriginNotConfigured'))
    expect(html).toContain('WEB_APP_ORIGINS')
  })

  test('offers to read the options again after a failed read', () => {
    expect(renderAction({ status: 'failed' })).toContain(`>${t('agents.handoff.github.retry')}</button>`)
  })

  test('is not shown in the handoff panel without a session', () => {
    const html = renderToStaticMarkup(<TaskHandoffPanel includeDescription task={referoTaskFixtures[0]} t={t} />)
    expect(html).not.toContain('data-testid="github-agent-dispatch"')
  })
})

describe('GitHub agent dispatch options state', () => {
  test('shows a failed refresh with its retry instead of options kept from an earlier read', () => {
    const kept: AgentRunDispatchOptionsResponse = { available: false, blockedReason: 'not-ready', repositories: [] }
    expect(toGitHubAgentDispatchOptionsState(kept, new Error('offline'))).toEqual({ status: 'failed' })
    expect(toGitHubAgentDispatchOptionsState(kept, undefined)).toEqual({ status: 'loaded', value: kept })
    expect(toGitHubAgentDispatchOptionsState(undefined, undefined)).toEqual({ status: 'loading' })
  })

  test('marks options kept from an earlier revision stale while the current one loads, and they cannot be sent', () => {
    const kept: AgentRunDispatchOptionsResponse = { available: true, repositories: agentRunDispatchRepositoryFixtures.slice(0, 1) }
    const state = toGitHubAgentDispatchOptionsState(kept, undefined, true)
    expect(state).toEqual({ status: 'loaded', value: kept, stale: true })
    expect(renderAction(state)).toMatch(/<button[^>]*data-testid="github-agent-dispatch-action"[^>]*disabled=""[^>]*>Hand off to the GitHub agent<\/button>/)
  })

  test('reads the options again every minute only while a hand-off is pending', () => {
    expect(pendingRefreshInterval({ available: false, blockedReason: 'dispatch-pending', repositories: [] })).toBe(60_000)
    expect(pendingRefreshInterval({ available: false, blockedReason: 'not-ready', repositories: [] })).toBe(0)
    expect(pendingRefreshInterval({ available: true, repositories: [] })).toBe(0)
    expect(pendingRefreshInterval(undefined)).toBe(0)
  })

  test('keeps reading every minute after a failed read only while a hand-off is pending', () => {
    const scheduled: number[] = []
    let reads = 0
    const schedule = (run: () => void, delay: number) => {
      scheduled.push(delay)
      run()
    }
    const pending: AgentRunDispatchOptionsResponse = { available: false, blockedReason: 'dispatch-pending', repositories: [] }
    expect(retryWhilePending(() => pending, () => { reads += 1 }, schedule)).toBe(true)
    expect(retryWhilePending(() => ({ available: false, blockedReason: 'not-ready', repositories: [] }), () => { reads += 1 }, schedule)).toBe(false)
    expect(retryWhilePending(() => undefined, () => { reads += 1 }, schedule)).toBe(false)
    expect(scheduled).toEqual([60_000])
    expect(reads).toBe(1)
  })

  test('drops a scheduled retry when a read in the meantime ended the pending hand-off', () => {
    let runRetry: (() => void) | undefined
    let last: AgentRunDispatchOptionsResponse = { available: false, blockedReason: 'dispatch-pending', repositories: [] }
    let reads = 0
    expect(retryWhilePending(() => last, () => { reads += 1 }, (run) => { runRetry = run })).toBe(true)
    // The member read again before the minute passed, and the hand-off is no longer pending.
    last = { available: true, repositories: [] }
    runRetry?.()
    expect(reads).toBe(0)
  })
})
