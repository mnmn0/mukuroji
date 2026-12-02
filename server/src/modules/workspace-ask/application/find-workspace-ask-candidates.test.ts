import { expect, test } from 'bun:test'
import type { WorkspaceAskCandidate, WorkspaceSearchResult } from '@mukuroji/contracts'
import { findWorkspaceAskCandidates } from './find-workspace-ask-candidates'
import type { WorkspaceAskPorts } from './ports/workspace-ask-ports'

/**
 * Builds a Work Item candidate.
 *
 * @param workItemId - Work Item ID.
 * @param occurredAt - Last update.
 * @returns The candidate.
 */
function workItem(workItemId: string, occurredAt = '2026-11-01T00:00:00.000Z'): WorkspaceAskCandidate {
  return {
    source: { type: 'work-item', teamId: 'team-1', workItemId, expectedRevision: 1 },
    title: workItemId,
    href: `/teams/team-1/issues?issueId=${workItemId}`,
    occurredAt,
  }
}

/**
 * Builds a Slack candidate.
 *
 * @param ts - Message timestamp.
 * @param occurredAt - Posting time.
 * @returns The candidate.
 */
function slack(ts: string, occurredAt: string): WorkspaceAskCandidate {
  return {
    source: { type: 'slack-message', channelId: 'C012345678', ts, expectedRevision: 1 },
    title: '#dev',
    href: '/teams/team-1/overview',
    occurredAt,
  }
}

/**
 * Builds a GitHub item candidate.
 *
 * @param itemId - Pull request number.
 * @param occurredAt - Last update.
 * @returns The candidate.
 */
function github(itemId: string, occurredAt: string): WorkspaceAskCandidate {
  return {
    source: { type: 'github-activity', repositoryId: '1', itemType: 'issue', itemId, expectedRevision: 2 },
    title: `acme/app#${itemId}`,
    href: '/teams/team-1/overview',
    externalUrl: `https://github.com/acme/app/pull/${itemId}`,
    occurredAt,
  }
}

/**
 * Builds a search hit for a Work Item.
 *
 * @param workItemId - Work Item ID.
 * @returns The search result.
 */
function hit(workItemId: string): WorkspaceSearchResult {
  return {
    entityType: 'work-item',
    id: `team/team-1/issue/${workItemId}`,
    teamId: 'team-1',
    title: workItemId,
    url: '/x',
    updatedAt: '2026-11-01T00:00:00.000Z',
    highlights: [],
  }
}

/**
 * Builds ports whose search answers each term with fixed hits.
 *
 * @param overrides - Ports exercised by the test.
 * @returns Ports and the searched terms.
 */
function createPorts(overrides: Partial<WorkspaceAskPorts> = {}) {
  const searched: string[] = []
  const ports: WorkspaceAskPorts = {
    resolveWorkItemKey: async () => undefined,
    readWorkItem: async (_teamId, workItemId) => workItem(workItemId),
    listKeySlackMessages: async () => ({ candidates: [], incomplete: false }),
    async searchWorkspace(term) {
      searched.push(term)
      return {
        hits: term === 'ログイン画面'
          ? [{ identity: 'a', result: hit('wi-a') }, { identity: 'b', result: hit('wi-b') }]
          : [{ identity: 'b', result: hit('wi-b') }],
        incomplete: false,
      }
    },
    readSearchHit: async ({ result }) => workItem(result.title),
    searchSlack: async () => [],
    listWorkItemGitHubActivity: async () => ({ candidates: [], incomplete: false }),
    readWorkItemHistory: async () => ({ events: [], agentRuns: { count: 0 }, incomplete: false }),
    ...overrides,
  }
  return { ports, searched }
}

test('ranks sources by matched terms, then recency, and puts a named Work Item first', async () => {
  const { ports, searched } = createPorts({
    resolveWorkItemKey: async (key) => key === 'MK-1' ? { key: 'MK-1', teamId: 'team-1', workItemId: 'wi-key' } : undefined,
    listKeySlackMessages: async () => ({ candidates: [slack('1700000000.000100', '2026-11-02T00:00:00.000Z')], incomplete: false }),
    searchSlack: async () => [{ candidate: slack('1700000001.000100', '2026-11-28T00:00:00.000Z'), score: 1 }],
  })
  const result = await findWorkspaceAskCandidates('MK-1 のログイン画面 不具合', ports)
  expect(result.workItemKey).toBe('MK-1')
  expect(searched.length).toBeGreaterThan(1)
  expect(result.candidates.map((candidate) => candidate.title === '#dev'
    ? `slack:${candidate.source.type === 'slack-message' ? candidate.source.ts : ''}`
    : candidate.title)).toEqual([
    'wi-key',
    'slack:1700000000.000100',
    // wi-b matched every term; wi-a and the Slack match one each, the newer Slack message first.
    'wi-b',
    'slack:1700000001.000100',
    'wi-a',
  ])
})

test('drops sources the caller cannot read and duplicates', async () => {
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-b' }),
    readSearchHit: async ({ result }) => result.title === 'wi-a' ? undefined : workItem(result.title),
  })
  const result = await findWorkspaceAskCandidates('MK-1 ログイン', ports)
  expect(result.candidates.map((candidate) => candidate.title)).toEqual(['wi-b'])
})

test('a hidden Work Item key brings no key sources', async () => {
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-x' }),
    readWorkItem: async () => undefined,
    listKeySlackMessages: async () => { throw new Error('Slack must not be read for a hidden Work Item.') },
    searchWorkspace: async () => ({ hits: [], incomplete: false }),
  })
  const result = await findWorkspaceAskCandidates('MK-1', ports)
  expect(result).toEqual({ schemaVersion: 1, terms: [], candidates: [] })
})

test('breaks a tie on matched terms by recency across every search hit', async () => {
  /** Builds ten search hits named with the prefix. */
  const hits = (prefix: string) => Array.from({ length: 10 }, (_, index) => ({
    identity: `${prefix}-${index}`,
    result: hit(`${prefix}-${index}`),
  }))
  const { ports } = createPorts({
    searchWorkspace: async (term) => ({ hits: term === 'alpha' ? hits('old') : hits('new'), incomplete: false }),
    // Within each group, a lower index is more recent.
    readSearchHit: async ({ result }) => {
      const index = Number(result.title.split('-')[1])
      const second = String(59 - index).padStart(2, '0')
      return workItem(
        result.title,
        result.title.startsWith('new') ? `2026-11-28T00:00:${second}.000Z` : `2026-10-01T00:00:${second}.000Z`,
      )
    },
  })
  const result = await findWorkspaceAskCandidates('alpha beta', ports)
  expect(result.terms).toEqual(expect.arrayContaining(['alpha', 'beta']))
  expect(result.candidates).toHaveLength(12)
  expect(result.candidates.slice(0, 10).map((candidate) => candidate.title))
    .toEqual(Array.from({ length: 10 }, (_, index) => `new-${index}`))
})

test('says the search stopped early when a term search hit its read limit', async () => {
  const { ports } = createPorts({
    searchWorkspace: async (term) => ({ hits: [], incomplete: term === 'beta' }),
  })
  const stopped = await findWorkspaceAskCandidates('alpha beta', ports)
  expect(stopped.incomplete).toBe(true)
  const finished = await findWorkspaceAskCandidates('alpha', ports)
  expect(finished).not.toHaveProperty('incomplete')
})

test('scores Slack on the same terms that Workspace search used', async () => {
  let slackTerms: readonly string[] = []
  const { ports, searched } = createPorts({
    async searchSlack(terms) {
      slackTerms = terms
      return []
    },
  })
  await findWorkspaceAskCandidates('ログイン 画面 不具合 リリース 手順 確認', ports)
  expect(searched.length).toBe(4)
  expect(slackTerms).toEqual(searched)
})

test('brings the GitHub items of a named key after its Slack messages, best matched first', async () => {
  const asked: string[] = []
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-key' }),
    searchWorkspace: async () => ({ hits: [], incomplete: false }),
    async listWorkItemGitHubActivity(_teamId, workItemId) {
      asked.push(workItemId)
      return {
        candidates: [
          { candidate: github('11', '2026-11-30T00:00:00.000Z'), text: 'Fix login MK-1' },
          // Half-width katakana matches the term once both are normalized.
          { candidate: github('12', '2026-11-01T00:00:00.000Z'), text: 'MK-1 ﾃﾞﾌﾟﾛｲ手順' },
          { candidate: github('13', '2026-11-29T00:00:00.000Z'), text: 'MK-1' },
          { candidate: github('14', '2026-11-28T00:00:00.000Z'), text: 'MK-1' },
          { candidate: github('15', '2026-11-27T00:00:00.000Z'), text: 'MK-1' },
        ],
        incomplete: true,
      }
    },
  })
  const result = await findWorkspaceAskCandidates('MK-1 のデプロイ', ports)
  expect(asked).toEqual(['wi-key'])
  expect(result.candidates.map((candidate) => candidate.title)).toEqual([
    'wi-key',
    'acme/app#12',
    'acme/app#11',
    'acme/app#13',
    'acme/app#14',
  ])
  expect(result.incomplete).toBe(true)
})

test('compares the GitHub items of the best-matched Work Items with the terms', async () => {
  const asked: string[] = []
  const { ports } = createPorts({
    async listWorkItemGitHubActivity(_teamId, workItemId) {
      asked.push(workItemId)
      return {
        candidates: workItemId === 'wi-b'
          ? [
              { candidate: github('21', '2026-11-30T00:00:00.000Z'), text: 'Unrelated change' },
              { candidate: github('22', '2026-11-20T00:00:00.000Z'), text: 'ログイン画面の不具合を直す' },
            ]
          : [{ candidate: github('31', '2026-11-30T00:00:00.000Z'), text: 'ログイン画面を作り直す' }],
        incomplete: false,
      }
    },
  })
  const result = await findWorkspaceAskCandidates('ログイン画面 不具合', ports)
  // wi-b matched both terms, so it is followed first; wi-a matched one.
  expect(asked).toEqual(['wi-b', 'wi-a'])
  // An item that contains no term is left out.
  expect(result.candidates.map((candidate) => candidate.title)).toEqual([
    'acme/app#22',
    'wi-b',
    'acme/app#31',
    'wi-a',
  ])
  expect(result.incomplete).toBeUndefined()
})

test('builds a named Work Item timeline oldest first from its history and the key mentions', async () => {
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-key' }),
    searchWorkspace: async () => ({ hits: [], incomplete: false }),
    listKeySlackMessages: async (_key, limit) => {
      expect(limit).toBe(10)
      return { candidates: [slack('1700000000.000100', '2026-11-03T00:00:00.000Z')], incomplete: false }
    },
    listWorkItemGitHubActivity: async () => ({
      candidates: [{ candidate: github('11', '2026-11-05T00:00:00.000Z'), text: 'MK-1' }],
      incomplete: false,
    }),
    readWorkItemHistory: async () => ({
      events: [
        { at: '2026-11-06T00:00:00.000Z', kind: 'agent-run', title: 'Claude Code', href: '/teams/team-1/issues?issueId=wi-key' },
        { at: '2026-11-01T00:00:00.000Z', kind: 'work-item-created', title: 'MK-1 Login', href: '/teams/team-1/issues?issueId=wi-key' },
      ],
      effort: { recordedMinutes: 90, entryCount: 2, since: '2026-11-01T00:00:00.000Z' },
      agentRuns: { count: 1, estimatedCostUsd: 0.42 },
      incomplete: false,
    }),
  })
  const result = await findWorkspaceAskCandidates('MK-1', ports)
  expect(result.timeline).toEqual({
    events: [
      { at: '2026-11-01T00:00:00.000Z', kind: 'work-item-created', title: 'MK-1 Login', href: '/teams/team-1/issues?issueId=wi-key' },
      { at: '2026-11-03T00:00:00.000Z', kind: 'slack-message', title: '#dev', href: '/teams/team-1/overview' },
      {
        at: '2026-11-05T00:00:00.000Z',
        kind: 'github-activity',
        title: 'acme/app#11',
        href: '/teams/team-1/overview',
        externalUrl: 'https://github.com/acme/app/pull/11',
      },
      { at: '2026-11-06T00:00:00.000Z', kind: 'agent-run', title: 'Claude Code', href: '/teams/team-1/issues?issueId=wi-key' },
    ],
    effort: { recordedMinutes: 90, entryCount: 2, since: '2026-11-01T00:00:00.000Z' },
    agentRuns: { count: 1, estimatedCostUsd: 0.42 },
  })
})

test('keeps the newest timeline events and says the timeline was cut', async () => {
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-key' }),
    searchWorkspace: async () => ({ hits: [], incomplete: false }),
    readWorkItemHistory: async () => ({
      events: Array.from({ length: 35 }, (_, index) => ({
        at: `2026-11-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        kind: 'agent-run' as const,
        title: `run-${index}`,
        href: '/x',
      })),
      agentRuns: { count: 35 },
      incomplete: false,
    }),
  })
  const result = await findWorkspaceAskCandidates('MK-1', ports)
  expect(result.timeline?.events).toHaveLength(30)
  expect(result.timeline?.events[0]?.title).toBe('run-5')
  expect(result.timeline?.incomplete).toBe(true)
})

test('says the timeline was cut when more Slack messages mention the key than were read', async () => {
  const { ports } = createPorts({
    resolveWorkItemKey: async () => ({ key: 'MK-1', teamId: 'team-1', workItemId: 'wi-key' }),
    searchWorkspace: async () => ({ hits: [], incomplete: false }),
    listKeySlackMessages: async () => ({ candidates: [slack('1700000000.000100', '2026-11-03T00:00:00.000Z')], incomplete: true }),
    readWorkItemHistory: async () => ({
      events: [],
      agentRuns: { count: 0 },
      incomplete: false,
    }),
  })
  const result = await findWorkspaceAskCandidates('MK-1', ports)
  expect(result.timeline?.events).toHaveLength(1)
  expect(result.timeline?.incomplete).toBe(true)
})

test('a question without a readable key has no timeline', async () => {
  const { ports } = createPorts({
    readWorkItemHistory: async () => { throw new Error('No history is read without a key.') },
  })
  const result = await findWorkspaceAskCandidates('ログイン画面', ports)
  expect(result.timeline).toBeUndefined()
})
