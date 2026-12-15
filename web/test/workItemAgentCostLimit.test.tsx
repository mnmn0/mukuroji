import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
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
import { WorkItemAgentCostLimitBlock } from '../src/features/agent-settings/ui/WorkItemAgentCostLimitBlock'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('en')

/** Ignores a block action the test does not exercise. */
function ignore() {}

/**
 * Renders the block for a state as the server returned it.
 *
 * @param state - The Work Item's AI cost limit.
 * @param draft - Amount typed into the editor.
 * @param feedback - Outcome of the latest save.
 * @returns The rendered HTML.
 */
function renderBlock(
  state: Parameters<typeof readWorkItemAgentCostLimitDisplay>[0],
  draft = '',
  feedback?: WorkItemAgentCostLimitSaveFeedback,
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
      locale="en"
      onDraftChange={ignore}
      onReset={ignore}
      onRetry={ignore}
      onSave={ignore}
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
      amounts: { spentMicroUsd: 20_480_000, limitMicroUsd: 20_000_000, source: 'team', teamLimitMicroUsd: 20_000_000 },
    })
  })

  test('names the Work Item as the source of its own limit', () => {
    expect(readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture)).toEqual({
      kind: 'limit',
      limited: false,
      canManage: true,
      ownLimitMicroUsd: 50_000_000,
      amounts: { spentMicroUsd: 21_300_000, limitMicroUsd: 50_000_000, source: 'work-item', teamLimitMicroUsd: 20_000_000 },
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

  test('renders nothing for a viewer when no limit applies', () => {
    expect(renderBlock({ ...workItemAgentCostLimitNoTeamLimitFixture, canManage: false })).toBe('')
  })

  test('explains a refused save by what the reload found', () => {
    expect(renderBlock(workItemAgentCostLimitNoTeamLimitFixture, '', { kind: 'conflict' }))
      .toContain(t('agentSettings.workItemCostLimit.teamLimitMissing'))
    expect(renderBlock(workItemAgentCostLimitOwnLimitFixture, '50', { kind: 'conflict' }))
      .toContain(t('agentSettings.workItemCostLimit.conflict'))
  })
})
