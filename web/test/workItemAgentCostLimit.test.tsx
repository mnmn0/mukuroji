import { afterEach, describe, expect, test } from 'bun:test'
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
  readWorkItemAgentCostLimitDisplay,
} from '../src/features/agent-settings/model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../src/features/agent-settings/model/workItemCostLimitInput'
import {
  sendWorkItemAgentCostLimitSave,
  type WorkItemAgentCostLimitSaveFeedback,
  type WorkItemAgentCostLimitSaveResult,
} from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import {
  createLatestWorkItemAgentCostLimitRefresh,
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

  for (const { title, answer, failedBefore, reread, message } of [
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
    }, { refusedForArchive: false, resent: true }).then((value) => {
      result = value
    })
    await started.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result).toBeUndefined()
    const messages = ['conflict', 'conflictNotReloaded', 'teamLimitMissing', 'savedThenChanged', 'savedToReplaced'] as const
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
