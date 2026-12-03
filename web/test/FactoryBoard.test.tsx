import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { classifyFactoryBoardItem, type AgentRunView, type FactoryBoardItem } from '@mukuroji/contracts'
import { getTeamAgentRunBoard } from '../src/work-items/api/agentRuns'
import {
  factoryBoardFixture,
  factoryBoardFixtureItems,
  factoryBoardFixtureNow,
  factoryBoardFixtureProjectNames,
} from '../src/features/factory-board/fixtures'
import {
  applyReleasedRunToBoard,
  defaultFactoryBoardFilters,
  filterFactoryBoardItems,
  groupFactoryBoardItems,
  isFactoryBoardIncomplete,
  listFactoryBoardAttention,
  mergeFactoryBoardPages,
  readFactoryBoardFilterOptions,
  readLeaseMinutesRemaining,
} from '../src/features/factory-board/model/factoryBoard'
import { FactoryBoard } from '../src/features/factory-board/ui/FactoryBoard'
import { createFactoryBoardLabels } from '../src/features/factory-board/ui/factoryBoardLabels'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch
const now = new Date(factoryBoardFixtureNow)

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Replaces fetch with one that returns a JSON body.
 *
 * @param body - Response body.
 * @param status - HTTP status.
 * @returns Requested URLs.
 */
function respondWith(body: unknown, status = 200): string[] {
  const urls: string[] = []
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    urls.push(String(input))
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }, { preconnect: originalFetch.preconnect })
  return urls
}

/**
 * Finds a fixture item by Work Item ID.
 *
 * @param id - Work Item ID.
 * @returns Fixture item.
 */
function fixtureItem(id: string): FactoryBoardItem {
  const item = factoryBoardFixtureItems.find((candidate) => candidate.workItem.id === id)
  if (!item) throw new Error(`Missing fixture ${id}`)
  return item
}

describe('Factory board API', () => {
  test('reads and validates the Team board', async () => {
    const urls = respondWith(factoryBoardFixture)
    expect(await getTeamAgentRunBoard('token', 'core team')).toEqual(factoryBoardFixture)
    expect(urls).toEqual(['/api/teams/core%20team/agent-runs'])
  })

  test('rejects a malformed item instead of showing a smaller board', async () => {
    const base = fixtureItem('auth-flow')
    const malformed = [
      { ...base, workItem: { ...base.workItem, statusCategory: 'unknown' } },
      { ...base, workItem: { ...base.workItem, assigneeName: '' } },
      { ...base, workItem: { ...base.workItem, assigneeEmail: 42 } },
      { ...base, run: { ...base.run, runtime: 'gpt' } },
      { ...base, run: { ...base.run, workItemId: 'another-item' } },
      { ...base, latestReport: { ...base.latestReport, runId: 'run_other' } },
      { ...base, latestReport: { ...base.latestReport, verificationCounts: { passed: -1, failed: 0, skipped: 0 } } },
      { workItem: base.workItem, latestReport: base.latestReport },
    ]
    for (const item of malformed) {
      respondWith({ ...factoryBoardFixture, items: [item] })
      await expect(getTeamAgentRunBoard('token', 'core')).rejects.toMatchObject({ status: 502 })
    }
    respondWith({ ...factoryBoardFixture, finishedRunsHasMore: 'yes' })
    await expect(getTeamAgentRunBoard('token', 'core')).rejects.toMatchObject({ status: 502 })
  })

  test('passes and reads the continuation of a board that reached a read bound', async () => {
    const urls = respondWith({ ...factoryBoardFixture, finishedRunsHasMore: true, continuation: 'next page' })
    expect(await getTeamAgentRunBoard('token', 'core', 'previous page')).toMatchObject({ continuation: 'next page' })
    expect(urls).toEqual(['/api/teams/core/agent-runs?continuation=previous%20page'])
    respondWith({ ...factoryBoardFixture, continuation: '' })
    await expect(getTeamAgentRunBoard('token', 'core')).rejects.toMatchObject({ status: 502 })
  })

  test('keeps the server status of a failed read', async () => {
    respondWith({ code: 'temporarily_unavailable', message: 'Agent Run records are inconsistent.' }, 503)
    await expect(getTeamAgentRunBoard('token', 'core')).rejects.toMatchObject({ status: 503, code: 'temporarily_unavailable' })
  })
})

describe('Factory board lanes', () => {
  test('places each fixture item in the lane the doc defines', () => {
    expect(Object.fromEntries(factoryBoardFixtureItems.map((item) => [item.workItem.id, classifyFactoryBoardItem(item, now)]))).toEqual({
      'auth-flow': 'processing',
      'release-notes': 'processing',
      'manual-start': 'no-run',
      'schema-change': 'decision',
      'review-wait': 'decision',
      'stalled-import': 'stalled',
      'flaky-test': 'failed',
      'docs-link': 'completed',
    })
  })

  test('moves tiles as time passes and drops items that belong to no lane', () => {
    const processing = fixtureItem('auth-flow')
    expect(classifyFactoryBoardItem(processing, new Date('2026-10-22T02:13:00.000Z'))).toBe('stalled')
    const completed = fixtureItem('docs-link')
    expect(classifyFactoryBoardItem(completed, new Date('2026-10-22T22:59:00.000Z'))).toBe('completed')
    expect(classifyFactoryBoardItem(completed, new Date('2026-10-22T23:01:00.000Z'))).toBeUndefined()
    // A paused run asks for a decision only while its Work Item is still started.
    const paused = fixtureItem('review-wait')
    expect(classifyFactoryBoardItem({ ...paused, workItem: { ...paused.workItem, statusCategory: 'completed' } }, now)).toBeUndefined()
    // A released run leaves a started Work Item without a run.
    const released = { ...paused, run: paused.run && { ...paused.run, outcome: 'released' as const } }
    expect(classifyFactoryBoardItem(released, now)).toBe('no-run')
    expect(classifyFactoryBoardItem({ workItem: { ...paused.workItem, statusCategory: 'unstarted' } }, now)).toBeUndefined()
    // A handoff of another run does not make the active run wait for a decision.
    const blocked = fixtureItem('schema-change')
    expect(classifyFactoryBoardItem({ ...blocked, latestReport: blocked.latestReport && { ...blocked.latestReport, runId: 'run_other' } }, now)).toBe('processing')
  })

  test('groups lanes in display order with leases expiring first', () => {
    const groups = groupFactoryBoardItems(factoryBoardFixtureItems, now)
    expect(groups.map((group) => group.lane)).toEqual(['processing', 'no-run', 'decision', 'stalled', 'failed', 'completed'])
    expect(groups[0]?.items.map((item) => item.workItem.id)).toEqual(['auth-flow', 'release-notes'])
  })

  test('lists runs that need a person: decisions, then stalled runs, then failures', () => {
    const attention = listFactoryBoardAttention([...factoryBoardFixtureItems].reverse(), now)
    expect(attention.map(({ item, lane }) => [item.workItem.id, lane])).toEqual([
      // The decision with the newer report comes first, as in its lane.
      ['schema-change', 'decision'],
      ['review-wait', 'decision'],
      ['stalled-import', 'stalled'],
      ['flaky-test', 'failed'],
    ])
    // A lease that expires later moves a processing run into the list.
    expect(listFactoryBoardAttention([fixtureItem('auth-flow')], new Date('2026-10-22T02:13:00.000Z')))
      .toEqual([{ item: fixtureItem('auth-flow'), lane: 'stalled' }])
    expect(listFactoryBoardAttention([fixtureItem('auth-flow'), fixtureItem('manual-start'), fixtureItem('docs-link')], now)).toEqual([])
  })

  test('shows a committed release on the loaded board without reading it again', () => {
    const active = fixtureItem('auth-flow')
    if (!active.run) throw new Error('The fixture item has a run.')
    const released: AgentRunView = { ...active.run, state: 'finished', outcome: 'released', finishedAt: '2026-10-22T01:45:00.000Z', finishedBy: 'sato@example.com', canRelease: false }
    const board = applyReleasedRunToBoard(factoryBoardFixture, released)
    const item = board?.items.find((candidate) => candidate.workItem.id === 'auth-flow')
    expect(item?.run).toEqual(released)
    expect(item && classifyFactoryBoardItem(item, now)).toBe('no-run')
    expect(board?.items.filter((candidate) => candidate.workItem.id !== 'auth-flow')).toEqual(factoryBoardFixture.items.filter((candidate) => candidate.workItem.id !== 'auth-flow'))
    expect(applyReleasedRunToBoard(factoryBoardFixture, { ...released, runId: 'run_other' })).toBe(factoryBoardFixture)
    expect(applyReleasedRunToBoard(undefined, released)).toBeUndefined()
  })

  test('keeps selected filter choices listed after a refresh removes their last item', () => {
    const remaining = factoryBoardFixtureItems.filter((item) => item.workItem.assigneeUserId !== 'tanaka@example.com')
    const selected = { runtime: 'kiro' as const, assigneeUserId: 'tanaka@example.com', projectId: 'gone-project' }
    const options = readFactoryBoardFilterOptions(remaining, selected)
    expect(options.assignees).toContainEqual({ userId: 'tanaka@example.com', label: 'tanaka@example.com' })
    expect(options.projectIds).toContain('gone-project')
    expect(options.runtimes).toContain('kiro')
    expect(readFactoryBoardFilterOptions([], { ...defaultFactoryBoardFilters, projectId: 'none' }).hasUnassignedProject).toBe(true)
  })

  test('tells assignees who share a name apart by their member ID', () => {
    const base = fixtureItem('auth-flow')
    const unnamed = { id: base.workItem.id, title: base.workItem.title, workflowStatusId: base.workItem.workflowStatusId, statusCategory: base.workItem.statusCategory }
    const items = [
      base,
      { ...base, workItem: { ...base.workItem, id: 'other', assigneeUserId: 'sato2@example.com', assigneeEmail: 'sato2@example.com' } },
      { ...base, workItem: { ...unnamed, id: 'unnamed', assigneeUserId: 'kato@example.com' } },
    ]
    expect(readFactoryBoardFilterOptions(items).assignees).toEqual([
      { userId: 'kato@example.com', label: 'kato@example.com' },
      { userId: 'sato@example.com', label: '佐藤 花子 (sato@example.com)' },
      { userId: 'sato2@example.com', label: '佐藤 花子 (sato2@example.com)' },
    ])
  })

  test('filters by runtime, assignee, and Project', () => {
    const options = readFactoryBoardFilterOptions(factoryBoardFixtureItems)
    expect(options).toEqual({
      runtimes: ['claude-code', 'codex', 'kiro'],
      assignees: [
        { userId: 'tanaka@example.com', label: 'tanaka@example.com' },
        { userId: 'sato@example.com', label: '佐藤 花子' },
      ],
      projectIds: ['refero'],
      hasUnassignedProject: true,
    })
    const ids = (filters: Partial<typeof defaultFactoryBoardFilters>) =>
      filterFactoryBoardItems(factoryBoardFixtureItems, { ...defaultFactoryBoardFilters, ...filters }).map((item) => item.workItem.id)
    expect(ids({ runtime: 'codex' })).toEqual(['release-notes', 'flaky-test'])
    expect(ids({ assigneeUserId: 'tanaka@example.com' })).toEqual(['release-notes', 'stalled-import'])
    expect(ids({ projectId: 'none' })).toEqual(['release-notes', 'stalled-import'])
    expect(ids({ projectId: 'refero', runtime: 'kiro' })).toEqual(['schema-change'])
  })

  test('combines continued pages and keeps the first entry of a Work Item', () => {
    const [first, second, third] = factoryBoardFixture.items
    if (!first || !second || !third) throw new Error('The fixture has three items.')
    const merged = mergeFactoryBoardPages([
      { ...factoryBoardFixture, items: [first, second], finishedRunsHasMore: true, continuation: 'page-2' },
      { ...factoryBoardFixture, generatedAt: '2030-01-01T00:00:00.000Z', items: [{ ...second, workItem: { ...second.workItem, title: 'Later read' } }, third] },
    ])
    expect(merged?.items.map((item) => item.workItem.id)).toEqual([first.workItem.id, second.workItem.id, third.workItem.id])
    expect(merged?.items[1]?.workItem.title).toBe(second.workItem.title)
    expect(merged?.generatedAt).toBe(factoryBoardFixture.generatedAt)
    // The last page tells what is still unread.
    expect(merged && isFactoryBoardIncomplete(merged)).toBe(false)
    expect(merged?.continuation).toBeUndefined()
    expect(mergeFactoryBoardPages([])).toBeUndefined()
  })

  test('reads lease time and whether the board is incomplete', () => {
    expect(readLeaseMinutesRemaining('2026-10-22T02:12:00.000Z', now)).toBe(12)
    expect(readLeaseMinutesRemaining('2026-10-22T01:40:00.000Z', now)).toBe(-20)
    expect(isFactoryBoardIncomplete(factoryBoardFixture)).toBe(false)
    expect(isFactoryBoardIncomplete({ ...factoryBoardFixture, startedWorkItemsHasMore: true })).toBe(true)
  })
})

describe('Factory board view', () => {
  const labels = createFactoryBoardLabels('en')
  /**
   * Renders the board with fixture data.
   *
   * @param overrides - Props that differ.
   * @returns Markup.
   */
  const render = (overrides: Partial<Parameters<typeof FactoryBoard>[0]> = {}) => renderToStaticMarkup(
    <FactoryBoard
      board={factoryBoardFixture}
      formatDateTime={(value) => value}
      getWorkItemHref={(item) => `/teams/core/issues?issueId=${item.workItem.id}`}
      isLoading={false}
      labels={labels}
      onNavigate={() => undefined}
      onRefresh={() => undefined}
      onSelect={() => undefined}
      projectNames={factoryBoardFixtureProjectNames}
      reports={{ isLoading: false }}
      {...overrides}
    />,
  )

  test('offers to load the rest only when the board can continue', () => {
    const incomplete = { ...factoryBoardFixture, startedWorkItemsHasMore: true, continuation: 'page-2' }
    expect(render({ board: incomplete, onLoadMore: () => undefined })).toContain(labels.loadMore)
    expect(render({ board: incomplete, onLoadMore: () => undefined, isLoadingMore: true })).toContain(labels.loadingMore)
    expect(render({ board: incomplete })).not.toContain('factory-board-load-more')
    expect(render({ board: { ...incomplete, continuation: undefined }, onLoadMore: () => undefined })).not.toContain('factory-board-load-more')
    expect(render({ board: incomplete, onLoadMore: () => undefined })).toContain(labels.incomplete)
  })

  test('uses the shared locale dictionaries for both locales', () => {
    expect(createFactoryBoardLabels('ja').lanes.decision).toBe(createTranslator('ja')('factoryBoard.lane.decision'))
    expect(labels.lanes.decision).toBe(createTranslator('en')('factoryBoard.lane.decision'))
  })

  test('puts the runs that need a person first, each with its lane written out', () => {
    const html = render()
    const attention = html.slice(html.indexOf('data-testid="factory-board-attention"'), html.indexOf(`aria-label="${labels.line.title}"`))
    expect([...attention.matchAll(/data-factory-board-item="([^"]+)"/gu)].map((match) => match[1]))
      .toEqual(['schema-change', 'review-wait', 'stalled-import', 'flaky-test'])
    expect(attention).toContain(`>${labels.lanes.decision}<`)
    expect(attention).toContain(`>${labels.lanes.stalled}<`)
    expect(attention).toContain(`>${labels.lanes.failed}<`)
    expect(attention).toContain('Lease expired 20 min ago')
    // Progress is never shown as a percentage.
    const text = [...html.matchAll(/>([^<]*)</gu)].map((match) => match[1]).join('')
    expect(text).not.toContain('%')
    expect(render({ board: { ...factoryBoardFixture, items: [fixtureItem('auth-flow')] } })).toContain(labels.attentionEmpty)
  })

  test('shows when the board was read, the refresh action, and the Run history link', () => {
    const html = render({ historyHref: '/teams/core/factory/history' })
    expect(html).toContain(`dateTime="${factoryBoardFixture.generatedAt}"`)
    expect(html).toContain(labels.lastUpdated.replace('{time}', factoryBoardFixture.generatedAt))
    expect(html).toContain(`>${labels.refresh}<`)
    expect(html).toContain('href="/teams/core/factory/history"')
    expect(render()).not.toContain(`>${labels.history}<`)
  })

  test('lists the tasks of a chosen station and offers release only for releasable active runs', () => {
    expect(render({ initialFocusedStation: 'verify' })).toContain('12 min left on lease')
    const html = render({ selectedWorkItemId: 'auth-flow', onRelease: async () => undefined })
    expect(html).toContain('>Release<')
    expect(html).toContain('Open Work Item')
    expect(render({ selectedWorkItemId: 'flaky-test', onRelease: async () => undefined })).not.toContain('>Release<')
  })

  test('marks a resumed run in the station panel and in the detail', () => {
    expect(render({ initialFocusedStation: 'build' })).toContain('data-factory-board-resumed')
    expect(render({ selectedWorkItemId: 'release-notes' })).toContain('>Resumed<')
    expect(render({ selectedWorkItemId: 'auth-flow' })).not.toContain('data-factory-board-resumed')
  })

  test('shows an error with retry instead of an empty board', () => {
    const html = render({ board: undefined, errorMessage: labels.loadError })
    expect(html).toContain('role="alert"')
    expect(html).toContain(labels.retry)
    expect(html).not.toContain(labels.empty)
    expect(render({ board: { ...factoryBoardFixture, items: [] } })).toContain(labels.empty)
  })
})
