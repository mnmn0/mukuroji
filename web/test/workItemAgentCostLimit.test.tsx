import { afterEach, describe, expect, jest, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentSettingsApiError } from '../src/features/agent-settings/api/errors'
import {
  workItemAgentCostLimitLowerBoundFixture,
  workItemAgentCostLimitManagerLimitedFixture,
  workItemAgentCostLimitNoTeamLimitFixture,
  workItemAgentCostLimitOwnLimitFixture,
  workItemAgentCostLimitViewerLimitedFixture,
} from '../src/features/agent-settings/fixtures'
import {
  createWorkItemAgentCostLimitChange,
  createWorkItemAgentCostLimitRequest,
  isWorkItemAgentCostLimitChangedSinceSave,
  isWorkItemAgentCostLimitOfGeneration,
  readWorkItemAgentCostLimitDisplay,
  readWorkItemAgentCostLimitEdit,
} from '../src/features/agent-settings/model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../src/features/agent-settings/model/workItemCostLimitInput'
import {
  sendWorkItemAgentCostLimitSave,
  type WorkItemAgentCostLimitSaveFeedback,
  type WorkItemAgentCostLimitSaveResult,
} from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import {
  createLatestWorkItemAgentCostLimitRefresh,
  readLatestWorkItemAgentCostLimit,
  readWorkItemAgentCostLimitLoadFailure,
} from '../src/features/agent-settings/queries/useWorkItemAgentCostLimit'
import {
  WorkItemAgentCostLimitBlock,
  type WorkItemAgentCostLimitBlockProps,
} from '../src/features/agent-settings/ui/WorkItemAgentCostLimitBlock'
import { createTranslator, type Locale } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch
const t = createTranslator('en')

afterEach(() => {
  jest.useRealTimers()
  globalThis.fetch = originalFetch
})

/** Creation of the Work Item the edits below were started from. */
const workItemGeneration = { createdAt: '2026-12-01T00:00:00.000Z', key: 'PLAT-42' }

/** Ignores a block action the test does not exercise. */
function ignore() {}

/**
 * Renders the block for a state as the server returned it.
 *
 * @param state - The Work Item's AI cost limit.
 * @param draft - Amount typed into the editor.
 * @param feedback - Outcome of the latest save.
 * @param locale - Display locale.
 * @param overrides - Other props, such as a failed read or a pending save.
 * @returns The rendered HTML.
 */
function renderBlock(
  state: Parameters<typeof readWorkItemAgentCostLimitDisplay>[0],
  draft = '',
  feedback?: WorkItemAgentCostLimitSaveFeedback,
  locale: Locale = 'en',
  overrides: Partial<WorkItemAgentCostLimitBlockProps> = {},
): string {
  return renderToStaticMarkup(
    <WorkItemAgentCostLimitBlock
      canSave={false}
      display={readWorkItemAgentCostLimitDisplay(state)}
      draft={draft}
      draftDiscarded={false}
      feedback={feedback}
      invalid={false}
      isSaving={false}
      locale={locale}
      onConfirmPending={ignore}
      onDiscardPending={ignore}
      onDraftChange={ignore}
      onReset={ignore}
      onRetry={ignore}
      onSave={ignore}
      workItemReplaced={false}
      {...overrides}
    />,
  )
}

describe('Work Item AI cost limit input', () => {
  test('saves a positive USD amount with at most two decimals, for the Work Item the edit was started on', () => {
    expect(createWorkItemAgentCostLimitRequest('12.5', { revision: 3, workItemGeneration }))
      .toEqual({ expectedRevision: 3, expectedWorkItemGeneration: workItemGeneration, limitMicroUsd: 12_500_000 })
    expect(createWorkItemAgentCostLimitRequest(' 0.01 ', { revision: 0, workItemGeneration })?.limitMicroUsd).toBe(10_000)
    expect(createWorkItemAgentCostLimitRequest('1000000', { revision: 0, workItemGeneration })?.limitMicroUsd).toBe(1_000_000_000_000)
  })

  test('saves a stored limit unchanged, since every limit is a whole number of cents', () => {
    for (const limitMicroUsd of [10_000, 12_340_000, 999_999_990_000]) {
      expect(createWorkItemAgentCostLimitRequest(formatWorkItemCostLimitInput(limitMicroUsd), { revision: 2, workItemGeneration })?.limitMicroUsd)
        .toBe(limitMicroUsd)
    }
  })

  test('refuses a blank, zero, malformed, or too large amount', () => {
    for (const text of ['', '  ', '0', '0.00', '1.234', '-5', '1e3', '$5', '1,000', '1000000.01']) {
      expect(createWorkItemAgentCostLimitRequest(text, { revision: 0, workItemGeneration })).toBeUndefined()
    }
  })
})

describe('Work Item AI cost limit after a save', () => {
  const base = { revision: 1, workItemGeneration }

  test('tells an answer that holds the save, or the removal, from one that holds a later save', () => {
    for (const limitMicroUsd of [60_000_000, null]) {
      const request = createWorkItemAgentCostLimitChange(limitMicroUsd, base)
      expect(isWorkItemAgentCostLimitChangedSinceSave(request, { revision: 2 })).toBe(false)
      expect(isWorkItemAgentCostLimitChangedSinceSave(request, { revision: 3 })).toBe(true)
    }
  })
})

describe('Work Item AI cost limit message after a save', () => {
  const request = createWorkItemAgentCostLimitChange(50_000_000, { revision: 1, workItemGeneration })
  const before = workItemAgentCostLimitOwnLimitFixture
  const changed = { ...before, revision: 3 }
  const conflict = { body: { code: 'conflict', message: 'The limit changed.' }, status: 409 }
  const replaced = {
    body: {
      workItemReplaced: true, workItemId: before.workItemId, workItemGeneration, revision: 2, limitMicroUsd: 50_000_000,
    },
    status: 200,
  }

  for (const { title, answer, failedBefore, reread, message, resent = false } of [
    { title: 'a refused resend whose reload finds other values', answer: conflict, reread: changed, message: 'resendConflict', resent: true },
    // The first send may still set the limit once the Team sets one again, so not even this says that it was not saved.
    { title: 'a refused resend whose reload finds no Team limit', answer: conflict, reread: workItemAgentCostLimitNoTeamLimitFixture, message: 'resendConflict', resent: true },
    { title: 'a refused resend whose reload fails', answer: conflict, reread: undefined, message: 'resendConflictNotReloaded', resent: true },
    { title: 'a conflict whose reload finds other values', answer: conflict, reread: changed, message: 'conflict' },
    { title: 'a conflict whose reload finds no Team limit', answer: conflict, reread: workItemAgentCostLimitNoTeamLimitFixture, message: 'teamLimitMissing' },
    { title: 'a conflict whose reload fails', answer: conflict, reread: undefined, message: 'conflictNotReloaded' },
    { title: 'a conflict whose reload succeeds after a failed read', answer: conflict, failedBefore: true, reread: changed, message: 'conflict' },
    { title: 'a save that another one followed', answer: { body: changed, status: 200 }, reread: changed, message: 'savedThenChanged' },
    { title: 'a save of a Work Item deleted since', answer: replaced, reread: changed, message: 'savedToReplaced' },
  ] as const) test(`reports ${title} only once the display was read again`, async () => {
    /**
     * Refuses or answers the save, and answers the read that looks for an archive.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns The answer to the request.
     */
    const fakeFetch: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === 'PUT'
      ? Response.json(answer.body, { status: answer.status })
      : Response.json(before)
    globalThis.fetch = fakeFetch
    let shown: Parameters<typeof renderBlock>[0] = before
    let loadFailure: WorkItemAgentCostLimitBlockProps['loadFailure'] = failedBefore ? 'failed' : undefined
    let result: WorkItemAgentCostLimitSaveResult | undefined
    const held = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    /** Renders the block over what is on display now, with the outcome if it was reported. */
    const render = () => renderBlock(shown, '', result?.feedback, 'en', { loadFailure })

    const sent = sendWorkItemAgentCostLimitSave({ request, context: { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' } }, {
      accessToken: 'token',
      /** Holds the read of the display until the test lets it end. */
      refreshLimit: () => {
        started.resolve()
        return held.promise
      },
      teamId: 'team-platform',
      workItemId: before.workItemId,
    }, { refusedForArchive: false, resent }).then((value) => {
      result = value
    })
    await started.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result).toBeUndefined()
    const messages = [
      'conflict', 'conflictNotReloaded', 'resendConflict', 'resendConflictNotReloaded', 'teamLimitMissing', 'savedThenChanged', 'savedToReplaced',
    ] as const
    for (const key of messages) expect(render()).not.toContain(t(`agentSettings.workItemCostLimit.${key}`))

    if (reread) {
      shown = reread
      loadFailure = undefined
      held.resolve()
    } else {
      loadFailure = 'failed'
      held.reject(new Error('The read failed.'))
    }
    await sent
    expect(result?.pending).toBeUndefined()
    const html = render()
    for (const key of messages) {
      const text = t(`agentSettings.workItemCostLimit.${key}`)
      if (key === message) expect(html).toContain(text)
      else expect(html).not.toContain(text)
    }
  })

  for (const { title, answer, kind } of [
    { title: 'a conflict', answer: conflict, kind: 'conflict' },
    { title: 'a save that another one followed', answer: { body: changed, status: 200 }, kind: 'saved-then-changed' },
    { title: 'a save of a Work Item deleted since', answer: replaced, kind: 'saved-to-replaced' },
  ] as const) test(`reports ${title} only once the read that replaced its reload ended`, async () => {
    /**
     * Refuses or answers the save, and answers the read that looks for an archive.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns The answer to the request.
     */
    const fakeFetch: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === 'PUT'
      ? Response.json(answer.body, { status: answer.status })
      : Response.json(before)
    globalThis.fetch = fakeFetch
    const reads: PromiseWithResolvers<void>[] = []
    const started = Promise.withResolvers<void>()
    const refresh = createLatestWorkItemAgentCostLimitRefresh(() => {
      const read = Promise.withResolvers<void>()
      reads.push(read)
      started.resolve()
      return read.promise
    })
    let result: WorkItemAgentCostLimitSaveResult | undefined
    const sent = sendWorkItemAgentCostLimitSave({ request, context: { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' } }, {
      accessToken: 'token', refreshLimit: refresh, teamId: 'team-platform', workItemId: before.workItemId,
    }, { refusedForArchive: false, resent: false }).then((value) => {
      result = value
    })
    await started.promise
    // The manager retries twice; SWR ends a replaced read with the old state still on display.
    const retried = [refresh(), refresh()]
    for (const replacedRead of reads.slice(0, 2)) {
      replacedRead.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(result).toBeUndefined()
    }
    reads[2]?.resolve()
    await Promise.all([sent, ...retried])
    expect(reads).toHaveLength(3)
    expect(result?.feedback.kind).toBe(kind)
  })

  test('settles a replaced read as the latest one does, whatever its own outcome', async () => {
    const reads: PromiseWithResolvers<string>[] = []
    const refresh = createLatestWorkItemAgentCostLimitRefresh(() => {
      const read = Promise.withResolvers<string>()
      reads.push(read)
      return read.promise
    })
    const first = refresh()
    const second = refresh()
    reads[0]?.reject(new Error('The replaced read failed.'))
    reads[1]?.resolve('latest')
    expect(await Promise.all([first, second])).toEqual(['latest', 'latest'])

    const third = refresh()
    reads[2]?.reject(new Error('The latest read failed.'))
    await expect(third).rejects.toThrow('The latest read failed.')
  })

  test('moves on to the later read while a replaced read never ends', async () => {
    const reads: PromiseWithResolvers<string>[] = []
    const refresh = createLatestWorkItemAgentCostLimitRefresh(() => {
      const read = Promise.withResolvers<string>()
      reads.push(read)
      return read.promise
    })
    const first = refresh()
    const second = refresh()
    // The first read stays pending for good; the waiter follows the retry that replaced it.
    reads[1]?.resolve('latest')
    expect(await Promise.all([first, second])).toEqual(['latest', 'latest'])
  })
})

describe('Work Item AI cost limit read deadline', () => {
  /**
   * Leaves a request unanswered until its signal ends it.
   *
   * @param init - Request options.
   * @returns A promise that only rejects, once the request is aborted.
   */
  const neverAnswer = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })

  /** Lets every promise callback that is due run, which fake timers leave alone. */
  const flush = async () => {
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve()
  }

  for (const { title, answer, feedback, message } of [
    {
      title: 'a conflict',
      answer: { body: { code: 'conflict', message: 'The limit changed.' }, status: 409 },
      feedback: { kind: 'conflict', setsLimit: true },
      message: 'conflictNotReloaded',
    },
    {
      title: 'a save that another one followed',
      answer: { body: { ...workItemAgentCostLimitOwnLimitFixture, revision: 9 }, status: 200 },
      feedback: { kind: 'saved-then-changed' },
      message: 'savedThenChanged',
    },
    {
      title: 'a save of a Work Item deleted since',
      answer: {
        body: { workItemReplaced: true, workItemId: 'work-item-42', workItemGeneration, revision: 2, limitMicroUsd: 50_000_000 },
        status: 200,
      },
      feedback: { kind: 'saved-to-replaced' },
      message: 'savedToReplaced',
    },
  ] as const) test(`reports ${title} after 30 seconds when its reload never answers, and gives the editor back`, async () => {
    let reads = 0
    /**
     * Answers the save and the read that looks for an archive, and never the reload of the display.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns The answer, or one that never arrives.
     */
    const fakeFetch: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') return Response.json(answer.body, { status: answer.status })
      reads += 1
      return answer.status === 409 && reads === 1 ? Response.json(workItemAgentCostLimitOwnLimitFixture) : neverAnswer(init)
    }
    globalThis.fetch = fakeFetch
    jest.useFakeTimers()
    let loadError: unknown
    let settled = false
    const sent = sendWorkItemAgentCostLimitSave({
      request: createWorkItemAgentCostLimitChange(50_000_000, { revision: 1, workItemGeneration }),
      context: { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' },
    }, {
      accessToken: 'token',
      refreshLimit: createLatestWorkItemAgentCostLimitRefresh(() => readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42').catch((error: unknown) => {
        loadError = error
      })),
      teamId: 'team-platform',
      workItemId: 'work-item-42',
    }, { refusedForArchive: false, resent: false }).finally(() => {
      settled = true
    })
    // Reading the bodies of the answers takes real turns of the event loop before the reload starts.
    while (reads < (answer.status === 409 ? 2 : 1)) await new Promise((resolve) => setImmediate(resolve))
    jest.advanceTimersByTime(29_999)
    await flush()
    expect(settled).toBe(false)
    jest.advanceTimersByTime(1)

    expect(await sent).toEqual({ feedback })
    expect(jest.getTimerCount()).toBe(0)
    const loadFailure = readWorkItemAgentCostLimitLoadFailure(loadError, false)
    expect(loadFailure).toBe('failed')
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', feedback, 'en', { canSave: true, loadFailure })
    expect(html).toContain(t(`agentSettings.workItemCostLimit.${message}`))
    expect(html).toContain(t('agentSettings.workItemCostLimit.retry'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.save'))
    expect(html).not.toMatch(/readOnly=|disabled=""/u)
  })

  test('ends a replaced read that reaches its deadline as the later read of the same Work Item', async () => {
    /** Answers one held request. */
    type Answer = (response: Response) => void
    const answers: Answer[] = []
    /**
     * Holds each request until the test answers it or its signal ends it.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns The answer the test gives.
     */
    const fakeFetch: typeof fetch = (_input: RequestInfo | URL, init?: RequestInit) => Promise.race([
      neverAnswer(init),
      new Promise<Response>((resolve) => {
        answers.push(resolve)
      }),
    ])
    globalThis.fetch = fakeFetch
    jest.useFakeTimers()
    const stalled = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    jest.advanceTimersByTime(10_000)
    const later = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    answers[1]?.(Response.json(workItemAgentCostLimitOwnLimitFixture))
    expect(await later).toEqual(workItemAgentCostLimitOwnLimitFixture)
    jest.advanceTimersByTime(20_000)
    expect(await stalled).toEqual(workItemAgentCostLimitOwnLimitFixture)

    // The latest read fails for itself, and one for another access token does not stand in for it.
    const latest = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    const refreshed = readLatestWorkItemAgentCostLimit('refreshed-token', 'team-platform', 'work-item-42')
    answers[3]?.(Response.json(workItemAgentCostLimitOwnLimitFixture))
    expect(await refreshed).toEqual(workItemAgentCostLimitOwnLimitFixture)
    jest.advanceTimersByTime(30_000)
    await expect(latest).rejects.toThrow()
  })

  test('ends a read left behind by a closed Work Item as the latest one, and still fails when that one failed', async () => {
    /** What each request in turn is answered with; a request without an answer runs into its deadline. */
    const answers = new Map<number, Response>()
    let requests = 0
    /**
     * Answers a request with the response the test set for it, if any.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns The answer, or one that never arrives.
     */
    const fakeFetch: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      requests += 1
      return answers.get(requests) ?? neverAnswer(init)
    }
    globalThis.fetch = fakeFetch
    jest.useFakeTimers()
    // The periodic read stalls and the Work Item is closed; opened again, one read fails and the next succeeds.
    const stalled = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    jest.advanceTimersByTime(10_000)
    answers.set(2, Response.json({ code: 'internal', message: 'Failed.' }, { status: 500 }))
    await expect(readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')).rejects.toThrow()
    answers.set(3, Response.json(workItemAgentCostLimitOwnLimitFixture))
    await readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    jest.advanceTimersByTime(20_000)
    expect(await stalled).toEqual(workItemAgentCostLimitOwnLimitFixture)

    // Nothing of those reads is left to stand in for a later one that fails.
    const replaced = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    const latest = readLatestWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42')
    const outcomes = Promise.allSettled([replaced, latest])
    jest.advanceTimersByTime(30_000)
    expect((await outcomes).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe('Work Item AI cost limit typed for a Work Item created again', () => {
  const successor = {
    ...workItemAgentCostLimitOwnLimitFixture,
    workItemGeneration: { ...workItemAgentCostLimitOwnLimitFixture.workItemGeneration, createdAt: '2027-01-01T00:00:00.000Z' },
  }
  const { revision, workItemGeneration: typedFor } = workItemAgentCostLimitOwnLimitFixture
  const draft = { base: { revision, workItemGeneration: typedFor }, value: '60' }

  test('keeps the amount and what it was started from while the Work Item is the same', () => {
    const later = { ...workItemAgentCostLimitOwnLimitFixture, revision: revision + 1 }
    expect(readWorkItemAgentCostLimitEdit(draft, later, undefined)).toEqual({
      value: '60', base: draft.base, request: createWorkItemAgentCostLimitChange(60_000_000, draft.base), canSave: true, draftDiscarded: false,
    })
  })

  test('drops the amount instead of saving it from the earlier Work Item, and starts the next edit from the new one', () => {
    const edit = readWorkItemAgentCostLimitEdit(draft, successor, undefined)
    expect(edit).toMatchObject({ value: '50', canSave: false, draftDiscarded: true })
    expect(edit.base?.workItemGeneration).toEqual(successor.workItemGeneration)
    const retyped = { base: { revision: successor.revision, workItemGeneration: successor.workItemGeneration }, value: '60' }
    expect(readWorkItemAgentCostLimitEdit(retyped, successor, undefined)).toMatchObject({
      request: createWorkItemAgentCostLimitChange(60_000_000, retyped.base), canSave: true, draftDiscarded: false,
    })
  })

  test('holds the amount of a save in flight', () => {
    expect(readWorkItemAgentCostLimitEdit(draft, successor, '60')).toMatchObject({ value: '60', base: draft.base, draftDiscarded: false })
  })

  test('holds the amount shown when a return to the Team limit started, not the limit of the Work Item read meanwhile', () => {
    const successorLimit = { ...successor, amounts: { ...successor.amounts, workItemLimitMicroUsd: 80_000_000 } }
    const started = readWorkItemAgentCostLimitEdit(undefined, workItemAgentCostLimitOwnLimitFixture, undefined).value
    const { draftDiscarded, value } = readWorkItemAgentCostLimitEdit(undefined, successorLimit, started)
    expect({ draftDiscarded, value }).toEqual({ draftDiscarded: false, value: '50' })
    const saving = renderBlock(successorLimit, value, undefined, 'en', { isSaving: true, workItemReplaced: true })
    expect(saving).toMatch(/<input[^>]*readOnly=""[^>]*value="50"/u)
    expect(saving).not.toContain('80')
    expect(saving).toContain(t('agentSettings.workItemCostLimit.workItemReplacedUnsettled'))
    // Without an answer the removal stays to be confirmed or discarded, whichever Work Item was read.
    const pending = createWorkItemAgentCostLimitChange(null, { revision, workItemGeneration: typedFor })
    const unknown = renderBlock(successorLimit, value, { kind: 'error' }, 'en', { pending, workItemReplaced: true })
    expect(unknown).toContain(t('agentSettings.workItemCostLimit.confirmSave'))
    expect(unknown).toContain(t('agentSettings.workItemCostLimit.discardPending'))
    expect(unknown).not.toContain('80')
  })

  test('tells the manager also when the Team removed its limit, so no editor is left', () => {
    const message = t('agentSettings.workItemCostLimit.draftDiscardedNoTeamLimit')
    const waitingOwnLimit = { ...workItemAgentCostLimitNoTeamLimitFixture, amounts: { workItemLimitMicroUsd: 30_000_000 } }
    for (const state of [workItemAgentCostLimitNoTeamLimitFixture, waitingOwnLimit]) {
      const html = renderBlock(state, '', undefined, 'en', { draftDiscarded: true })
      expect(html).toContain(message)
      expect(html).not.toContain('<input')
      expect(renderBlock(state)).not.toContain(message)
      expect(renderBlock(state, '', undefined, 'en', { draftDiscarded: true, workItemReplaced: true })).not.toContain(message)
      const pending = createWorkItemAgentCostLimitChange(60_000_000, draft.base)
      expect(renderBlock(state, '', { kind: 'error' }, 'en', { draftDiscarded: true, pending })).not.toContain(message)
    }
  })

  test('tells the manager beside the editor, and not over a pending save or another Work Item', () => {
    const message = t('agentSettings.workItemCostLimit.draftDiscarded')
    expect(renderBlock(successor, '50', undefined, 'en', { draftDiscarded: true })).toContain(message)
    expect(renderBlock(successor, '50', undefined, 'en', { draftDiscarded: true, workItemReplaced: true })).not.toContain(message)
    const pending = createWorkItemAgentCostLimitChange(60_000_000, draft.base)
    const html = renderBlock(successor, '50', { kind: 'error' }, 'en', { draftDiscarded: true, pending })
    expect(html).not.toContain(message)
    expect(html).toContain(t('agentSettings.workItemCostLimit.confirmSave'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.discardPending'))
  })
})

describe('Work Item AI cost limit of the Work Item on display', () => {
  test('matches only the same creation time and key', () => {
    const state = { workItemGeneration }
    expect(isWorkItemAgentCostLimitOfGeneration({ ...workItemGeneration }, state)).toBe(true)
    expect(isWorkItemAgentCostLimitOfGeneration({ ...workItemGeneration, key: 'PLAT-43' }, state)).toBe(false)
    expect(isWorkItemAgentCostLimitOfGeneration({ ...workItemGeneration, createdAt: '2026-12-02T00:00:00.000Z' }, state)).toBe(false)
    const { createdAt } = workItemGeneration
    expect(isWorkItemAgentCostLimitOfGeneration({ createdAt }, state)).toBe(false)
    expect(isWorkItemAgentCostLimitOfGeneration({ createdAt }, { workItemGeneration: { createdAt } })).toBe(true)
  })

  test('shows a manager neither the state nor an edit of the limit of a Work Item other than the one on display', () => {
    const waitingOwnLimit = { ...workItemAgentCostLimitNoTeamLimitFixture, amounts: { workItemLimitMicroUsd: 30_000_000 } }
    for (const state of [workItemAgentCostLimitManagerLimitedFixture, workItemAgentCostLimitOwnLimitFixture, waitingOwnLimit]) {
      const html = renderBlock(state, '60', undefined, 'en', { canSave: true, workItemReplaced: true })
      expect(html).toContain(t('agentSettings.workItemCostLimit.workItemReplaced'))
      expect(html).not.toContain('<input')
      expect(html).not.toContain('<button')
      expect(html).not.toContain('$')
      expect(html).not.toContain('work-item-agent-cost-limit-reached')
      expect(html).not.toContain(t('agentSettings.workItemCostLimit.noTeamLimit'))
    }
  })

  test('tells a viewer that the limit of another Work Item is not shown, instead of that agents are stopped', () => {
    for (const locale of ['ja', 'en'] as const) {
      const html = renderBlock(workItemAgentCostLimitViewerLimitedFixture, '', undefined, locale, { workItemReplaced: true })
      expect(html).toContain(createTranslator(locale)('agentSettings.workItemCostLimit.workItemReplaced'))
      expect(html).not.toContain('work-item-agent-cost-limit-reached')
    }
    // Nothing is withheld from a viewer for whom there was nothing to show.
    const unlimited = { ...workItemAgentCostLimitViewerLimitedFixture, limited: false }
    expect(renderBlock(unlimited, '', undefined, 'en', { workItemReplaced: true })).toBe('')
  })

  test('does not ask to save again after a conflict that found another Work Item', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '', { kind: 'conflict', setsLimit: true }, 'en', { workItemReplaced: true })
    expect(html).toContain(t('agentSettings.workItemCostLimit.conflictReplaced'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.workItemReplaced'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.conflict'))
  })

  test('says only that the resend was refused when it found another Work Item', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '', { kind: 'resend-conflict' }, 'en', { workItemReplaced: true })
    expect(html).toContain(t('agentSettings.workItemCostLimit.resendConflictReplaced'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.conflictReplaced'))
  })

  test('still offers to confirm or discard a pending save, and holds the form of a save in flight', () => {
    const pending = createWorkItemAgentCostLimitChange(60_000_000, { revision: 1, workItemGeneration })
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'error' }, 'en', { pending, workItemReplaced: true })
    expect(html).toContain(t('agentSettings.workItemCostLimit.confirmSave'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.discardPending'))
    expect(html).not.toContain('<input')
    expect(html).not.toContain('work-item-agent-cost-limit-amounts')
    // A reload would lose the save, so neither state asks for one.
    expect(html).toContain(t('agentSettings.workItemCostLimit.workItemReplacedUnsettled'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.workItemReplaced'))
    const saving = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', undefined, 'en', { canSave: true, isSaving: true, workItemReplaced: true })
    expect(saving).toMatch(/<input[^>]*readOnly=""/u)
    expect(saving.match(/<button[^>]*disabled=""/gu)).toHaveLength(2)
    expect(saving).not.toContain('work-item-agent-cost-limit-amounts')
    expect(saving).not.toContain(t('agentSettings.workItemCostLimit.workItemReplaced'))
  })
})

describe('Work Item AI cost limit display', () => {
  test('tells a viewer only that agents are stopped', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitViewerLimitedFixture))
      .toEqual({ kind: 'limit', limited: true, canManage: false })
  })

  test('shows a manager the spent cost against the Team limit', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitManagerLimitedFixture)).toEqual({
      kind: 'limit',
      limited: true,
      canManage: true,
      amounts: { spentMicroUsd: 20_480_000, spentIsLowerBound: false, limitMicroUsd: 20_000_000, source: 'team', teamLimitMicroUsd: 20_000_000 },
    })
  })

  test('names the Work Item as the source of its own limit', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture)).toEqual({
      kind: 'limit',
      limited: false,
      canManage: true,
      ownLimitMicroUsd: 50_000_000,
      amounts: { spentMicroUsd: 21_300_000, spentIsLowerBound: false, limitMicroUsd: 50_000_000, source: 'work-item', teamLimitMicroUsd: 20_000_000 },
    })
  })

  test('keeps whether the spent cost is only a lower bound', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitLowerBoundFixture)).toEqual({
      kind: 'limit',
      limited: false,
      canManage: true,
      amounts: { spentMicroUsd: 18_750_000, spentIsLowerBound: true, limitMicroUsd: 20_000_000, source: 'team', teamLimitMicroUsd: 20_000_000 },
    })
  })

  test('hides the block when no limit stops agents and the caller cannot set one', () => {
    const viewer = { ...workItemAgentCostLimitViewerLimitedFixture, limited: false }
    expect(readWorkItemAgentCostLimitDisplay(viewer)).toEqual({ kind: 'hidden' })
    expect(readWorkItemAgentCostLimitDisplay({ ...viewer, hasLimit: false })).toEqual({ kind: 'hidden' })
  })

  test('tells a manager of a Team without a limit where to set one, keeping a waiting own limit', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitNoTeamLimitFixture)).toEqual({ kind: 'no-team-limit' })
    expect(readWorkItemAgentCostLimitDisplay({
      ...workItemAgentCostLimitNoTeamLimitFixture,
      amounts: { workItemLimitMicroUsd: 30_000_000 },
    })).toEqual({ kind: 'no-team-limit', ownLimitMicroUsd: 30_000_000 })
  })
})

describe('Work Item AI cost limit block', () => {
  test('shows a viewer that agents are stopped, without amounts or an editor', () => {
    const html = renderBlock(workItemAgentCostLimitViewerLimitedFixture)
    expect(html).toContain(t('agentSettings.workItemCostLimit.limited'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.limitedManageHint'))
    expect(html).not.toContain('$')
    expect(html).not.toContain('<input')
  })

  test('shows a manager the amounts and an editor to raise the limit', () => {
    const html = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40')
    expect(html).toContain(t('agentSettings.workItemCostLimit.limitedManageHint'))
    expect(html).toContain('Cost $20.48 / limit $20.00')
    expect(html).toContain(t('agentSettings.workItemCostLimit.sourceTeam'))
    expect(html).toContain('value="40"')
    // The Work Item follows the Team limit, so there is nothing to return to.
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.reset'))
  })

  test('offers to return to the Team limit when the Work Item has its own', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '50')
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.limited'))
    expect(html).toContain('Cost $21.30 / limit $50.00')
    expect(html).toContain('the Team’s limit is $20.00')
    expect(html).toContain(t('agentSettings.workItemCostLimit.reset'))
  })

  test('shows a spent cost the server read only in part as at least that amount', () => {
    expect(renderBlock(workItemAgentCostLimitLowerBoundFixture)).toContain('Cost at least $18.75 / limit $20.00')
    expect(renderBlock(workItemAgentCostLimitLowerBoundFixture, '', undefined, 'ja')).toContain('費用 $18.75 以上 / 上限 $20.00')
  })

  test('renders nothing for a viewer when no limit applies', () => {
    expect(renderBlock({ ...workItemAgentCostLimitNoTeamLimitFixture, canManage: false })).toBe('')
  })

  test('explains a refused save by what the reload found and what the save asked', () => {
    expect(renderBlock(workItemAgentCostLimitNoTeamLimitFixture, '', { kind: 'conflict', setsLimit: true }))
      .toContain(t('agentSettings.workItemCostLimit.teamLimitMissing'))
    expect(renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', { kind: 'conflict', setsLimit: true }))
      .toContain(t('agentSettings.workItemCostLimit.conflict'))
    // A return to the Team limit is never refused for a missing Team limit, only because someone saved first.
    const removal = renderBlock(
      { ...workItemAgentCostLimitNoTeamLimitFixture, amounts: { workItemLimitMicroUsd: 30_000_000 } }, '', { kind: 'conflict', setsLimit: false },
    )
    expect(removal).toContain(t('agentSettings.workItemCostLimit.conflict'))
    expect(removal).not.toContain(t('agentSettings.workItemCostLimit.teamLimitMissing'))
  })

  test('shows a failed read over the values read earlier, with a retry', () => {
    const html = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', undefined, 'en', { loadFailure: 'failed' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.loadError'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.retry'))
    expect(html).toContain('Cost $20.48 / limit $20.00')
    // A viewer whose block was hidden cannot tell whether agents were stopped since.
    const hidden = { ...workItemAgentCostLimitViewerLimitedFixture, limited: false }
    expect(renderBlock(hidden)).toBe('')
    expect(renderBlock(hidden, '', undefined, 'en', { loadFailure: 'failed' })).toContain(t('agentSettings.workItemCostLimit.loadError'))
  })

  test('does not claim a refused save loaded the latest values while reading them fails', () => {
    for (const [state, setsLimit] of [
      [workItemAgentCostLimitOwnLimitFixture, true],
      [workItemAgentCostLimitNoTeamLimitFixture, true],
      [workItemAgentCostLimitOwnLimitFixture, false],
    ] as const) {
      const html = renderBlock(state, '', { kind: 'conflict', setsLimit }, 'en', { loadFailure: 'failed' })
      expect(html).toContain(t('agentSettings.workItemCostLimit.conflictNotReloaded'))
      expect(html).not.toContain(t('agentSettings.workItemCostLimit.conflict'))
      expect(html).not.toContain(t('agentSettings.workItemCostLimit.teamLimitMissing'))
    }
  })

  test('names an archived Team or Project as the reason, without asking for a reload', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'scope-archived' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.scopeArchived'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.notFound'))
    // The restore happens elsewhere, so the amount and its save action stay for the save that follows.
    expect(html).toContain('value="60"')
    expect(html).toContain(t('agentSettings.workItemCostLimit.save'))
    expect(renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'scope-archived' }, 'ja'))
      .toContain('この Work Item の Project または Team がアーカイブされたため、上限を保存できません。')
  })

  test('tells a manager to save after the restore, without a retry, when the archive fails the read', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', undefined, 'en', { canSave: true, loadFailure: 'scope-archived' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.loadScopeArchivedEditor'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.loadError'))
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.retry'))
    expect(html).toContain('value="60"')
    expect(html).toContain(t('agentSettings.workItemCostLimit.save'))
    // After a refused save, the refusal alone says so, whether the save or its commit found the archive.
    for (const feedback of [{ kind: 'scope-archived' }, { kind: 'conflict', setsLimit: true }] as const) {
      const refused = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', feedback, 'en', { loadFailure: 'scope-archived' })
      expect(refused).toContain(t('agentSettings.workItemCostLimit.scopeArchived'))
      expect(refused.match(/role="alert"/gu)).toHaveLength(1)
      expect(refused).not.toContain(t('agentSettings.workItemCostLimit.retry'))
    }
  })

  test('says that the first send may be applied when a refused resend finds the archive, and offers to read the limit again', () => {
    for (const locale of ['ja', 'en'] as const) {
      const translate = createTranslator(locale)
      // The read made to explain the refusal finds the archive, or only the reload after it does.
      for (const feedback of [{ kind: 'scope-archived', afterResendConflict: true }, { kind: 'resend-conflict' }] as const) {
        const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', feedback, locale, { canSave: true, loadFailure: 'scope-archived' })
        expect(html).toContain(translate('agentSettings.workItemCostLimit.resendScopeArchived'))
        expect(html).toContain(translate('agentSettings.workItemCostLimit.loadScopeArchived'))
        expect(html).toContain(translate('agentSettings.workItemCostLimit.retry'))
        for (const key of ['scopeArchived', 'loadScopeArchivedEditor', 'resendConflictNotReloaded'] as const) {
          expect(html).not.toContain(translate(`agentSettings.workItemCostLimit.${key}`))
        }
        expect(html).toContain('value="60"')
      }
      // Someone who still reads the limit of an archived Project, or reads it after the restore, keeps the warning.
      const readable = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'scope-archived', afterResendConflict: true }, locale)
      expect(readable).toContain(translate('agentSettings.workItemCostLimit.resendScopeArchived'))
      expect(readable).not.toContain(translate('agentSettings.workItemCostLimit.retry'))
    }
  })

  test('does not ask for a reload, which loses the save, when the archive fails a read before the save is settled', () => {
    const pending = createWorkItemAgentCostLimitChange(60_000_000, { revision: 1, workItemGeneration })
    for (const locale of ['ja', 'en'] as const) {
      const translate = createTranslator(locale)
      const message = translate('agentSettings.workItemCostLimit.loadScopeArchivedUnsettled')
      const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'error' }, locale, { loadFailure: 'scope-archived', pending })
      expect(html).toContain(message)
      expect(html).toContain(translate('agentSettings.workItemCostLimit.confirmSave'))
      expect(html).toContain(translate('agentSettings.workItemCostLimit.discardPending'))
      // The editor is gone when a read during the save lost it, and with it the message beside it.
      const saving = renderBlock(workItemAgentCostLimitViewerLimitedFixture, '', undefined, locale, { isSaving: true, loadFailure: 'scope-archived' })
      expect(saving).toContain(message)
      for (const unsettled of [html, saving]) {
        expect(unsettled).not.toContain(translate('agentSettings.workItemCostLimit.loadScopeArchived'))
        expect(unsettled).not.toContain(translate('agentSettings.workItemCostLimit.retry'))
      }
    }
  })

  test('offers a viewer of an archived Team or Project to load the limit after the restore', () => {
    const html = renderBlock(workItemAgentCostLimitViewerLimitedFixture, '', undefined, 'en', { loadFailure: 'scope-archived' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.loadScopeArchived'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.retry'))
  })

  test('tells a read the archive fails from one a retry may pass', () => {
    const teamArchived = new AgentSettingsApiError(404, 'Team was not found.', 'TeamNotFound')
    const hidden = new AgentSettingsApiError(404, 'Work Item was not found.', 'not_found')
    expect(readWorkItemAgentCostLimitLoadFailure(undefined, true)).toBeUndefined()
    expect(readWorkItemAgentCostLimitLoadFailure(teamArchived, false)).toBe('scope-archived')
    expect(readWorkItemAgentCostLimitLoadFailure(hidden, false)).toBe('failed')
    // A manager of an archived Project can no longer see its Work Items, which a refused save explains.
    expect(readWorkItemAgentCostLimitLoadFailure(hidden, true)).toBe('scope-archived')
    expect(readWorkItemAgentCostLimitLoadFailure(new AgentSettingsApiError(503, 'Unavailable.'), true)).toBe('failed')
    expect(readWorkItemAgentCostLimitLoadFailure(new TypeError('Failed to fetch'), true)).toBe('failed')
  })

  test('offers only to confirm or discard a save whose outcome is unknown, whatever is shown', () => {
    const states = [
      workItemAgentCostLimitOwnLimitFixture,
      // The Team removed its limit since, or the caller lost the grant to change the limit.
      workItemAgentCostLimitNoTeamLimitFixture,
      { ...workItemAgentCostLimitViewerLimitedFixture, limited: false },
    ]
    for (const [limitMicroUsd, message] of [
      [60_000_000, t('agentSettings.workItemCostLimit.pendingLimit').replace('{limit}', '$60.00')],
      [null, t('agentSettings.workItemCostLimit.pendingRemoval')],
    ] as const) {
      const pending = createWorkItemAgentCostLimitChange(limitMicroUsd, { revision: 1, workItemGeneration })
      for (const state of states) {
        const html = renderBlock(state, '60', { kind: 'error' }, 'en', { canSave: true, pending })
        expect(html).toContain(message)
        expect(html).toContain(t('agentSettings.workItemCostLimit.confirmSave'))
        expect(html).toContain(t('agentSettings.workItemCostLimit.discardPending'))
        expect(html).not.toContain('<input')
        expect(html).not.toContain(t('agentSettings.workItemCostLimit.save'))
        expect(html).not.toContain(t('agentSettings.workItemCostLimit.reset'))
      }
      // While the resend runs, neither action can start another request.
      const sending = renderBlock(states[0], '60', undefined, 'en', { isSaving: true, pending })
      expect(sending.match(/<button[^>]*disabled=""/gu)).toHaveLength(2)
      // A display that is still loading, or failed to, does not hide the pending save either.
      expect(renderBlock(states[0], '', { kind: 'error' }, 'en', { display: undefined, loadFailure: 'failed', pending })).toContain(message)
    }
    // A failure that never reached the server leaves the ordinary editor.
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', { kind: 'error' })).toContain(t('agentSettings.workItemCostLimit.saveError'))
  })

  test('keeps saying that the outcome is unknown when a resend is refused, with the reason', () => {
    const pending = createWorkItemAgentCostLimitChange(60_000_000, { revision: 1, workItemGeneration })
    const unknown = t('agentSettings.workItemCostLimit.pendingLimit').replace('{limit}', '$60.00')
    const refusal = 'expectedWorkItemGeneration is not supported.'
    for (const [feedback, reason, settledMessage] of [
      [{ kind: 'forbidden' }, t('agentSettings.workItemCostLimit.pendingForbidden'), t('agentSettings.workItemCostLimit.forbidden')],
      [{ kind: 'not-found' }, t('agentSettings.workItemCostLimit.pendingNotFound'), t('agentSettings.workItemCostLimit.notFound')],
      [{ kind: 'scope-archived' }, t('agentSettings.workItemCostLimit.pendingScopeArchived'), t('agentSettings.workItemCostLimit.scopeArchived')],
      [{ kind: 'invalid', message: refusal }, t('agentSettings.workItemCostLimit.pendingInvalid'), t('agentSettings.workItemCostLimit.invalid').replace('{message}', refusal)],
    ] as const) {
      const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', feedback, 'en', { pending })
      expect(html).toContain(`${unknown} ${reason}`)
      expect(html).not.toContain(settledMessage)
      expect(html).toContain(t('agentSettings.workItemCostLimit.confirmSave'))
      expect(html).toContain(t('agentSettings.workItemCostLimit.discardPending'))
      expect(html).not.toContain('<input')
    }
    // The archive that refused the resend also fails the read, which is not reported a second time.
    const archived = renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'scope-archived' }, 'en', { loadFailure: 'scope-archived', pending })
    expect(archived.match(/role="alert"/gu)).toHaveLength(1)
    expect(archived).not.toContain(t('agentSettings.workItemCostLimit.retry'))
    // A read that failed for another reason is.
    expect(renderBlock(workItemAgentCostLimitOwnLimitFixture, '60', { kind: 'scope-archived' }, 'en', { loadFailure: 'failed', pending }))
      .toContain(t('agentSettings.workItemCostLimit.loadError'))
  })

  test('says that a save was applied to a Work Item that was deleted since', () => {
    const html = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '', { kind: 'saved-to-replaced' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.savedToReplaced'))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.saved'))
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '', { kind: 'saved-to-replaced' }, 'ja'))
      .toContain('この保存は、削除される前の Work Item に適用されました。')
  })

  test('says that the limit was changed again after the save that was applied', () => {
    const html = renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', { kind: 'saved-then-changed' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.savedThenChanged'))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.saved'))
    expect(renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', { kind: 'saved-then-changed' }, 'ja'))
      .toContain('この保存は済みましたが、そのあとに上限が変更されています')
  })

  test('holds the typed amount while the save is pending', () => {
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', undefined, 'en', { isSaving: true }))
      .toMatch(/<input[^>]*readOnly=""[^>]*value="40"/)
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40')).not.toContain('readOnly')
  })
})
