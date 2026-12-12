import type { ProjectCharterState, ProjectLifecycleState } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import type { PrecedentSearchReader, PrecedentTeamEntry, PrecedentWorkItemRead } from './ports/precedent-search-reader'
import { searchPrecedents } from './search-precedents'

/** Calls a fake reader received. */
type FakeReaderCalls = {
  /** Projects whose read permission was checked, as `team/project`. */
  permissionChecks: string[]
  /** Project IDs passed to each Work Item read, by Team. */
  workItemReads: Map<string, string[]>
}

/** What the fake reader returns. */
type FakeReaderOptions = {
  /** Teams in the directory listing. */
  teams: PrecedentTeamEntry[]
  /** Projects the caller may read, as `team/project`. */
  readable: ReadonlySet<string>
  /** Current lifecycle states, as `team/project`; listed state when absent. */
  currentStates?: Readonly<Record<string, ProjectLifecycleState>>
  /** Work Item read result by Team; an empty map when absent. */
  workItems?: Readonly<Record<string, PrecedentWorkItemRead>>
}

/**
 * Builds a charter state for a Project.
 *
 * @param teamId - Team ID.
 * @param projectId - Project ID.
 * @param lifecycleState - Current lifecycle state.
 * @returns The charter state.
 */
function charterState(teamId: string, projectId: string, lifecycleState: ProjectLifecycleState): ProjectCharterState {
  return { teamId, projectId, lifecycleState, charter: { tags: [], repositoryUrls: [] }, revision: 1 }
}

/**
 * Creates a fake reader that records its calls.
 *
 * @param options - What the reader returns.
 * @returns The reader and its calls.
 */
function createFakeReader(options: FakeReaderOptions): { reader: PrecedentSearchReader; calls: FakeReaderCalls } {
  const calls: FakeReaderCalls = { permissionChecks: [], workItemReads: new Map() }
  const reader: PrecedentSearchReader = {
    /** Returns the configured Teams. */
    async listTeams() {
      return options.teams
    },
    /** Records the check and answers from the readable set. */
    async canReadProject(teamId, projectId) {
      calls.permissionChecks.push(`${teamId}/${projectId}`)
      return options.readable.has(`${teamId}/${projectId}`)
    },
    /** Returns each Project as closed unless a current state is configured. */
    async readProjectCharters(teamId, projectIds) {
      return new Map(projectIds.map((projectId) => [
        projectId,
        charterState(teamId, projectId, options.currentStates?.[`${teamId}/${projectId}`] ?? 'closed'),
      ]))
    },
    /** Returns no retrospectives. */
    async listRetrospectives() {
      return []
    },
    /** Records the read and returns the configured result. */
    async readWorkItems(teamId, projectIds) {
      calls.workItemReads.set(teamId, [...projectIds])
      return options.workItems?.[teamId] ?? { byProject: new Map() }
    },
  }
  return { reader, calls }
}

test('checks only closed Projects and compares only those the caller may read', async () => {
  const { reader, calls } = createFakeReader({
    teams: [{
      id: 'core',
      projects: [
        { id: 'open', name: 'Billing open', lifecycleState: 'active' },
        { id: 'hidden', name: 'Billing hidden', lifecycleState: 'closed' },
        { id: 'shown', name: 'Billing shown', lifecycleState: 'closed' },
      ],
    }],
    readable: new Set(['core/shown', 'core/open']),
  })
  const response = await searchPrecedents(reader, 'Billing')
  expect(calls.permissionChecks).toEqual(['core/hidden', 'core/shown'])
  expect(calls.workItemReads.get('core')).toEqual(['shown'])
  expect(response.precedents.map((precedent) => precedent.projectId)).toEqual(['shown'])
  expect(response.incomplete).toBeUndefined()
})

test('leaves out a Project reopened since the listing, and skips a Team with no readable Project', async () => {
  const { reader, calls } = createFakeReader({
    teams: [
      { id: 'core', projects: [{ id: 'reopened', name: 'Billing', lifecycleState: 'closed' }] },
      { id: 'other', projects: [{ id: 'secret', name: 'Billing', lifecycleState: 'closed' }] },
    ],
    readable: new Set(['core/reopened']),
    currentStates: { 'core/reopened': 'active' },
  })
  const response = await searchPrecedents(reader, 'Billing')
  expect(response.precedents).toEqual([])
  expect(calls.workItemReads.size).toBe(0)
})

test('marks the result incomplete when a Team was over the Work Item read limit', async () => {
  const { reader } = createFakeReader({
    teams: [{ id: 'core', projects: [{ id: 'big', name: 'Billing', lifecycleState: 'closed' }] }],
    readable: new Set(['core/big']),
    workItems: { core: {} },
  })
  const response = await searchPrecedents(reader, 'Billing')
  expect(response.precedents.map((precedent) => precedent.projectId)).toEqual(['big'])
  expect(response.incomplete).toBe(true)
})

test('reads nothing for a question without search terms', async () => {
  const { reader, calls } = createFakeReader({ teams: [], readable: new Set() })
  const response = await searchPrecedents(reader, '   ')
  expect(response.precedents).toEqual([])
  expect(calls.permissionChecks).toEqual([])
})

test('compares a Project by its names in the other languages too', async () => {
  const { reader } = createFakeReader({
    teams: [{ id: 'core', projects: [{ id: 'billing', name: '請求基盤', otherNames: ['Billing migration'], lifecycleState: 'closed' }] }],
    readable: new Set(['core/billing']),
  })
  const response = await searchPrecedents(reader, 'Billing')
  expect(response.precedents.map((precedent) => [precedent.projectId, precedent.name])).toEqual([['billing', '請求基盤']])
})
