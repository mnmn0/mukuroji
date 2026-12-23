import { describe, expect, test } from 'bun:test'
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
  createWorkItemAgentCostLimitRemoval,
  createWorkItemAgentCostLimitRequest,
  isWorkItemAgentCostLimitChangedSinceSave,
  readWorkItemAgentCostLimitConfirmation,
  readWorkItemAgentCostLimitDisplay,
} from '../src/features/agent-settings/model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../src/features/agent-settings/model/workItemCostLimitInput'
import type { WorkItemAgentCostLimitSaveFeedback } from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import { readWorkItemAgentCostLimitLoadFailure } from '../src/features/agent-settings/queries/useWorkItemAgentCostLimit'
import {
  WorkItemAgentCostLimitBlock,
  type WorkItemAgentCostLimitBlockProps,
} from '../src/features/agent-settings/ui/WorkItemAgentCostLimitBlock'
import { createTranslator, type Locale } from '../src/shared/i18n/i18n'

const t = createTranslator('en')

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

describe('Work Item AI cost limit confirmation', () => {
  const base = { revision: 1, workItemGeneration }

  test('offers to confirm a save whose answer was lost while the Work Item shows the same limit', () => {
    const unconfirmed = createWorkItemAgentCostLimitChange(40_000_000, base)
    const typed = createWorkItemAgentCostLimitRequest('40', base)
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, typed, 40_000_000)).toBe('limit')
    // While the limit shown differs, sending the save again is an ordinary save.
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, typed, undefined)).toBeUndefined()
    expect(readWorkItemAgentCostLimitConfirmation(undefined, typed, 40_000_000)).toBeUndefined()
    // Only the same request carries the Idempotency-Key of the lost save.
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, createWorkItemAgentCostLimitRequest('50', base), 40_000_000)).toBeUndefined()
    expect(readWorkItemAgentCostLimitConfirmation(
      unconfirmed, createWorkItemAgentCostLimitRequest('40', { ...base, revision: 2 }), 40_000_000,
    )).toBeUndefined()
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, undefined, 40_000_000)).toBeUndefined()
  })

  test('offers to confirm a removal whose answer was lost once the limit is gone', () => {
    const unconfirmed = createWorkItemAgentCostLimitChange(null, base)
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, undefined, undefined)).toBe('removal')
    expect(readWorkItemAgentCostLimitConfirmation(unconfirmed, undefined, 40_000_000)).toBeUndefined()
  })

  test('tells an answer that holds the save, or the removal, from one that holds a later save', () => {
    for (const limitMicroUsd of [60_000_000, null]) {
      const request = createWorkItemAgentCostLimitChange(limitMicroUsd, base)
      expect(isWorkItemAgentCostLimitChangedSinceSave(request, { revision: 2 })).toBe(false)
      expect(isWorkItemAgentCostLimitChangedSinceSave(request, { revision: 3 })).toBe(true)
    }
  })

  test('sends a lost removal as it was only while no limit is shown, and otherwise removes the limit shown', () => {
    const lost = createWorkItemAgentCostLimitChange(null, base)
    const shown = { ...base, revision: 3 }
    expect(createWorkItemAgentCostLimitRemoval(lost, 'removal', shown, shown)).toEqual(lost)
    // Another manager set a limit since: replaying the lost removal would leave that limit in place.
    expect(createWorkItemAgentCostLimitRemoval(lost, undefined, shown, shown)).toEqual({ ...lost, expectedRevision: 3 })
    // An amount typed before the removal keeps its older base, which would build the lost removal again.
    expect(createWorkItemAgentCostLimitRemoval(lost, undefined, base, shown)).toEqual({ ...lost, expectedRevision: 3 })
    // While the state has not moved, the request is the same one, so it keeps its Idempotency-Key.
    expect(createWorkItemAgentCostLimitRemoval(lost, undefined, base, base)).toEqual(lost)
    expect(createWorkItemAgentCostLimitRemoval(undefined, undefined, base, shown)).toEqual(lost)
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

  test('keeps the action of a save whose answer was lost, named as a confirmation', () => {
    const limit = renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', { kind: 'error' }, 'en', { canSave: true, confirms: 'limit' })
    expect(limit).toMatch(/<button(?![^>]*disabled)[^>]*type="submit"[^>]*>Confirm save</u)
    expect(limit).toContain(t('agentSettings.workItemCostLimit.saveUnconfirmed'))
    expect(limit).not.toContain(t('agentSettings.workItemCostLimit.saveError'))
    expect(limit).toContain(t('agentSettings.workItemCostLimit.reset'))
    // The removed limit is no longer shown, so only the confirmation keeps its action on the page.
    const removal = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '', { kind: 'error' }, 'en', { confirms: 'removal' })
    expect(removal).toMatch(/type="button"[^>]*>Confirm save</u)
    expect(removal).toContain(t('agentSettings.workItemCostLimit.save'))
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', { kind: 'error' })).toContain(t('agentSettings.workItemCostLimit.saveError'))
  })

  test('says that a save was applied to the Work Item that was created again since', () => {
    const html = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '', { kind: 'saved-to-replaced' })
    expect(html).toContain(t('agentSettings.workItemCostLimit.savedToReplaced'))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(t('agentSettings.workItemCostLimit.saved'))
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '', { kind: 'saved-to-replaced' }, 'ja'))
      .toContain('この保存は、削除される前の Work Item に適用されました。')
  })

  test('says that the limit shown is a later one than the save that was applied', () => {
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
