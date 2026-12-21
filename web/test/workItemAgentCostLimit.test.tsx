import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  workItemAgentCostLimitLowerBoundFixture,
  workItemAgentCostLimitManagerLimitedFixture,
  workItemAgentCostLimitNoTeamLimitFixture,
  workItemAgentCostLimitOwnLimitFixture,
  workItemAgentCostLimitViewerLimitedFixture,
} from '../src/features/agent-settings/fixtures'
import {
  createWorkItemAgentCostLimitRequest,
  readWorkItemAgentCostLimitDisplay,
} from '../src/features/agent-settings/model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../src/features/agent-settings/model/workItemCostLimitInput'
import type { WorkItemAgentCostLimitSaveFeedback } from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import {
  WorkItemAgentCostLimitBlock,
  type WorkItemAgentCostLimitBlockProps,
} from '../src/features/agent-settings/ui/WorkItemAgentCostLimitBlock'
import { createTranslator, type Locale } from '../src/shared/i18n/i18n'

const t = createTranslator('en')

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
      hasLoadError={false}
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
  test('saves a positive USD amount with at most two decimals', () => {
    expect(createWorkItemAgentCostLimitRequest('12.5', 3)).toEqual({ expectedRevision: 3, limitMicroUsd: 12_500_000 })
    expect(createWorkItemAgentCostLimitRequest(' 0.01 ', 0)).toEqual({ expectedRevision: 0, limitMicroUsd: 10_000 })
    expect(createWorkItemAgentCostLimitRequest('1000000', 0)?.limitMicroUsd).toBe(1_000_000_000_000)
  })

  test('saves a stored limit unchanged, since every limit is a whole number of cents', () => {
    for (const limitMicroUsd of [10_000, 12_340_000, 999_999_990_000]) {
      expect(createWorkItemAgentCostLimitRequest(formatWorkItemCostLimitInput(limitMicroUsd), 2)).toEqual({ expectedRevision: 2, limitMicroUsd })
    }
  })

  test('refuses a blank, zero, malformed, or too large amount', () => {
    for (const text of ['', '  ', '0', '0.00', '1.234', '-5', '1e3', '$5', '1,000', '1000000.01']) {
      expect(createWorkItemAgentCostLimitRequest(text, 0)).toBeUndefined()
    }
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
    const html = renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', undefined, 'en', { hasLoadError: true })
    expect(html).toContain(t('agentSettings.workItemCostLimit.loadError'))
    expect(html).toContain(t('agentSettings.workItemCostLimit.retry'))
    expect(html).toContain('Cost $20.48 / limit $20.00')
    // A viewer whose block was hidden cannot tell whether agents were stopped since.
    const hidden = { ...workItemAgentCostLimitViewerLimitedFixture, limited: false }
    expect(renderBlock(hidden)).toBe('')
    expect(renderBlock(hidden, '', undefined, 'en', { hasLoadError: true })).toContain(t('agentSettings.workItemCostLimit.loadError'))
  })

  test('does not claim a refused save loaded the latest values while reading them fails', () => {
    for (const [state, setsLimit] of [
      [workItemAgentCostLimitOwnLimitFixture, true],
      [workItemAgentCostLimitNoTeamLimitFixture, true],
      [workItemAgentCostLimitOwnLimitFixture, false],
    ] as const) {
      const html = renderBlock(state, '', { kind: 'conflict', setsLimit }, 'en', { hasLoadError: true })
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

  test('holds the typed amount while the save is pending', () => {
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40', undefined, 'en', { isSaving: true }))
      .toMatch(/<input[^>]*readOnly=""[^>]*value="40"/)
    expect(renderBlock(workItemAgentCostLimitManagerLimitedFixture, '40')).not.toContain('readOnly')
  })
})
