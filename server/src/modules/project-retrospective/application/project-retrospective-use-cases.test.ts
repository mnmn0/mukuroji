import { expect, test } from 'bun:test'
import type { ProjectRetrospectiveUnfinishedInput } from '@mukuroji/contracts'
import {
  saveProjectRetrospectiveUseCase,
  type ProjectRetrospectiveRecord,
  type ProjectRetrospectiveReferenceResolver,
  type ProjectRetrospectiveStore,
} from './project-retrospective-use-cases'

/**
 * Creates a store that keeps one retrospective in memory.
 *
 * @returns The store.
 */
function createStore(): ProjectRetrospectiveStore<unknown, undefined> {
  let stored: ProjectRetrospectiveRecord | null = null
  return {
    get: async () => stored?.retrospective ?? null,
    getRecord: async () => stored,
    listTeam: async () => (stored ? [stored.retrospective] : []),
    save: async (input) => {
      stored = { retrospective: input.next, saveReceipts: [...input.saveReceipts] }
      return input.next
    },
  }
}

/** Team and Project the tests save. */
const scope = { workspaceId: 'w', teamId: 't', projectId: 'p' }

/**
 * Builds the commit-time inputs with a resolver that records what it was asked.
 *
 * @param asked - Receives each resolver request.
 * @param titles - Work Item titles the resolver knows.
 * @param receipt - Key and receipt of the save; a new pair per call unless given.
 * @returns The mutation inputs.
 */
function createMutation(
  asked: Parameters<ProjectRetrospectiveReferenceResolver>[0][],
  titles: Record<string, string>,
  receipt: { saveKey: string; saveReceipt: string } = { saveKey: `key-${asked.length}`, saveReceipt: `receipt-${asked.length}` },
) {
  return {
    ...receipt,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization: [{}],
    auditContext: undefined,
    confirmer: { userId: 'u', displayName: 'U' },
    resolveReferences: async (request: Parameters<ProjectRetrospectiveReferenceResolver>[0]) => {
      asked.push(request)
      const workItemTitles = new Map(request.workItemIds.flatMap((id) => titles[id] ? [[id, titles[id]] as const] : []))
      return { evidenceLabels: new Map(), workItemTitles }
    },
  }
}

test('keeps a saved row as recorded once its Work Item left the Project, and resolves only new rows', async () => {
  const store = createStore()
  const asked: Parameters<ProjectRetrospectiveReferenceResolver>[0][] = []
  const moved: ProjectRetrospectiveUnfinishedInput = { workItemId: 'w1', disposition: 'moved', destinationProjectId: 'next' }
  await saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 0,
    retrospective: { summary: '', lessons: [], unfinishedWorkItems: [moved], confirmed: false },
  }, createMutation(asked, { w1: 'Manual' }))

  // w1 now belongs to `next`, so the resolver would refuse it; the unchanged row is not resolved again.
  const saved = await saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 1,
    retrospective: {
      summary: 'Done',
      lessons: [],
      unfinishedWorkItems: [moved, { workItemId: 'w2', disposition: 'left-open' }],
      confirmed: true,
    },
  }, createMutation(asked, { w2: 'Docs' }))

  expect(asked[1]).toEqual({ evidence: [], workItemIds: ['w2'], destinationProjectIds: [] })
  expect(saved.unfinishedWorkItems).toEqual([
    { ...moved, title: 'Manual' },
    { workItemId: 'w2', disposition: 'left-open', title: 'Docs' },
  ])

  // Changing the decision of a saved row checks it again.
  await expect(saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 2,
    retrospective: { summary: '', lessons: [], unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'cancelled' }], confirmed: false },
  }, createMutation(asked, {}))).rejects.toMatchObject({ status: 400 })
  expect(asked[2]?.workItemIds).toEqual(['w1'])
})

test('keeps saved evidence as recorded once its Work Item moved on, and resolves only new evidence', async () => {
  const store = createStore()
  const asked: Parameters<ProjectRetrospectiveReferenceResolver>[0][] = []
  /**
   * Builds a mutation whose resolver knows the given evidence labels.
   *
   * @param labels - Evidence labels by `kind:id`.
   * @returns The mutation inputs.
   */
  const withLabels = (labels: Record<string, string>) => ({
    ...createMutation(asked, {}),
    resolveReferences: async (request: Parameters<ProjectRetrospectiveReferenceResolver>[0]) => {
      asked.push(request)
      const evidenceLabels = new Map(request.evidence.flatMap((ref) => {
        const label = labels[`${ref.kind}:${ref.id}`]
        return label === undefined ? [] : [[`${ref.kind}:${ref.id}`, label] as const]
      }))
      return { evidenceLabels, workItemTitles: new Map<string, string>() }
    },
  })
  const cited = { kind: 'work-item' as const, id: 'w1' }
  await saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 0,
    retrospective: { summary: '', lessons: [{ kind: 'change', text: 'Split earlier', evidence: [cited] }], unfinishedWorkItems: [], confirmed: false },
  }, withLabels({ 'work-item:w1': 'Manual' }))

  // w1 moved to another Project, so the resolver no longer knows it; the saved citation stays.
  const added = { kind: 'decision' as const, id: 'd1' }
  const saved = await saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 1,
    retrospective: {
      summary: 'Done',
      lessons: [{ kind: 'change', text: 'Split earlier', evidence: [cited, added] }],
      unfinishedWorkItems: [],
      confirmed: true,
    },
  }, withLabels({ 'decision:d1': 'Ship weekly' }))
  expect(asked[1]?.evidence).toEqual([added])
  expect(saved.lessons[0]?.evidence).toEqual([{ ...cited, label: 'Manual' }, { ...added, label: 'Ship weekly' }])

  // New evidence the Project does not have is still refused.
  await expect(saveProjectRetrospectiveUseCase(store, scope, {
    expectedRevision: 2,
    retrospective: {
      summary: 'Done',
      lessons: [{ kind: 'change', text: 'Split earlier', evidence: [cited, { kind: 'work-item', id: 'elsewhere' }] }],
      unfinishedWorkItems: [],
      confirmed: true,
    },
  }, withLabels({}))).rejects.toMatchObject({ status: 400 })
})

test('answers a retry of an applied save with the stored retrospective, and refuses a reused key with other content', async () => {
  const store = createStore()
  const asked: Parameters<ProjectRetrospectiveReferenceResolver>[0][] = []
  const body = { expectedRevision: 0, retrospective: { summary: 'Done', lessons: [], unfinishedWorkItems: [], confirmed: false } }
  const first = { saveKey: 'k', saveReceipt: 'r' }
  const saved = await saveProjectRetrospectiveUseCase(store, scope, body, createMutation(asked, {}, first))
  // The response was lost; the same request comes again with the revision it was sent with.
  expect(await saveProjectRetrospectiveUseCase(store, scope, body, createMutation(asked, {}, first))).toEqual(saved)
  expect(asked).toHaveLength(1)
  await expect(saveProjectRetrospectiveUseCase(store, scope, body, createMutation(asked, {}, { saveKey: 'k', saveReceipt: 'other' })))
    .rejects.toMatchObject({ status: 409, code: 'ProjectRetrospectiveIdempotencyConflict' })
  await expect(saveProjectRetrospectiveUseCase(store, scope, body, createMutation(asked, {}, { saveKey: 'new', saveReceipt: 'r2' })))
    .rejects.toMatchObject({ status: 409, code: 'ProjectRetrospectiveConflict' })
})
