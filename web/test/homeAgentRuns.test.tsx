import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { factoryBoardFixture, factoryBoardFixtureNow } from '../src/features/factory-board/fixtures'
import { createHomeAgentRuns, getHomeAgentRunMinutes } from '../src/features/factory-board/model/homeAgentRuns'
import { HomeAgentRuns, type HomeAgentRunsProps } from '../src/features/factory-board/ui/HomeAgentRuns'
import { createTranslator } from '../src/shared/i18n/i18n'

/**
 * Renders the Home agents group.
 *
 * @param overrides - Props that differ from a loaded group.
 * @returns Static markup.
 */
function renderAgents(overrides: Partial<HomeAgentRunsProps> = {}): string {
  return renderToStaticMarkup(
    <HomeAgentRuns
      hasLoadError={false}
      incomplete={false}
      isLoading={false}
      onOpenRun={() => undefined}
      onRetry={() => undefined}
      runs={createHomeAgentRuns([{ teamId: 'core', board: factoryBoardFixture }], ['SATO@example.com'])}
      t={createTranslator('en')}
      {...overrides}
    />,
  )
}

describe('Home agents at work', () => {
  test('lists only active runs on the member\'s Work Items, decisions and stalls first', () => {
    const sato = createHomeAgentRuns([{ teamId: 'core', board: factoryBoardFixture }], ['sato@example.com'])
    expect(sato.map((run) => [run.workItem.id, run.lane])).toEqual([
      ['schema-change', 'decision'],
      ['auth-flow', 'processing'],
    ])
    const tanaka = createHomeAgentRuns(
      [{ teamId: 'core', board: factoryBoardFixture }, { teamId: 'core', board: factoryBoardFixture }],
      ['tanaka@example.com'],
    )
    expect(tanaka.map((run) => [run.workItem.id, run.lane])).toEqual([
      ['stalled-import', 'stalled'],
      ['release-notes', 'processing'],
    ])
  })

  test('counts whole minutes since the run started', () => {
    expect(getHomeAgentRunMinutes({ startedAt: '2026-10-22T01:00:00.000Z' }, new Date(factoryBoardFixtureNow))).toBe(60)
    expect(getHomeAgentRunMinutes({ startedAt: 'not a date' }, new Date(factoryBoardFixtureNow))).toBe(0)
  })

  test('shows each run with its state, agent, and elapsed time', () => {
    const html = renderAgents()
    expect(html).toContain('data-testid="home-group-agents"')
    expect(html).toContain('data-testid="home-agent-core-schema-change"')
    expect(html).toContain('Kiro · 60 min')
    expect(html).toContain('Claude Code · 60 min')
  })

  test('measures each run up to the time its own board was read', () => {
    const laterBoard = { ...factoryBoardFixture, generatedAt: '2026-10-22T02:02:00.000Z' }
    const runs = createHomeAgentRuns(
      [{ teamId: 'core', board: factoryBoardFixture }, { teamId: 'ops', board: laterBoard }],
      ['sato@example.com'],
    )
    const readAtByTeam = new Map(runs.map((run) => [run.teamId, run.readAt]))
    expect(readAtByTeam.get('core')).toBe(factoryBoardFixtureNow)
    expect(readAtByTeam.get('ops')).toBe('2026-10-22T02:02:00.000Z')
    const html = renderAgents({ runs: runs.filter((run) => run.workItem.id === 'auth-flow') })
    expect(html).toContain('Claude Code · 60 min')
    expect(html).toContain('Claude Code · 62 min')
  })

  test('says the boards are loading on the first read', () => {
    const loading = renderAgents({ runs: [], isLoading: true })
    expect(loading).toContain('data-testid="home-agents-loading"')
    expect(loading).toContain('Checking what agents are working on.')
    expect(renderAgents({ isLoading: true })).not.toContain('data-testid="home-agents-loading"')
    expect(renderAgents({ runs: [], isLoading: true, hasLoadError: true })).not.toContain('data-testid="home-agents-loading"')
  })

  test('is left out with no active run, and offers a reload when a board failed', () => {
    expect(renderAgents({ runs: [] })).toBe('')
    const failed = renderAgents({ runs: [], hasLoadError: true })
    expect(failed).toContain('data-testid="home-agents-error"')
    expect(failed).toContain('Reload')
    expect(renderAgents({ incomplete: true })).toContain('data-testid="home-agents-incomplete"')
    expect(renderAgents({ runs: [], incomplete: true })).toContain('data-testid="home-agents-incomplete"')
  })
})
