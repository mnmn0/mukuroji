import {
  PROJECT_DECISION_LOG_MAX_ENTRIES,
  PROJECT_DECISION_TEXT_MAX_LENGTH,
  PROJECT_DECISION_TITLE_MAX_LENGTH,
  PROJECT_PRECEDENT_MAX_LINK_READS,
  PROJECT_PRECEDENT_MAX_LINKS,
  PROJECT_PRECEDENT_MAX_UPDATES,
  PROJECT_PRECEDENT_MAX_WORK_ITEMS,
  PROJECT_RAID_LOG_MAX_ENTRIES,
  PROJECT_RAID_TEXT_MAX_LENGTH,
  PROJECT_RAID_TITLE_MAX_LENGTH,
  WORK_ITEM_TITLE_MAX_LENGTH,
  type ProjectPrecedentResponse,
} from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import type { ProcedureStumbleSource } from './build-project-procedure'
import type { PrecedentDecisionEntry, PrecedentProcedureWorkItem, ProjectPrecedentReader } from './ports/project-precedent-reader'
import { PROCEDURE_RESPONSE_BYTE_BUDGET, readProjectPrecedent, serializedProcedureBytes } from './read-project-precedent'

/** What a fake reader returns. */
type FakeReaderOptions = {
  /** Error `requireProject` throws, when the caller may not read the Project. */
  denied?: Error
  /** Readable Work Items in WBS order. */
  workItems?: PrecedentProcedureWorkItem[]
  /** Links each Work Item has. */
  linksPerWorkItem?: number
  /** Decisions in place of the default kept and withdrawn pair. */
  decisions?: PrecedentDecisionEntry[]
  /** Log entries in place of none. */
  stumbles?: ProcedureStumbleSource[]
}

/** Calls a fake reader received. */
type FakeReaderCalls = {
  /** Names of the reads made, in order. */
  reads: string[]
  /** Work Item IDs whose links were read. */
  linkReads: string[]
  /** Update limit asked for. */
  updateLimit?: number
}

/**
 * Builds a completed Work Item.
 *
 * @param id - Work Item ID.
 * @returns The Work Item.
 */
function workItem(id: string): PrecedentProcedureWorkItem {
  return {
    id,
    title: `Task ${id}`,
    parentId: null,
    wbsNumber: id,
    statusCategory: 'completed',
    assigneeKey: 'ana',
    contributorKeys: [],
    hasAcceptanceCriteria: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

/**
 * Creates a fake reader that records its calls.
 *
 * @param options - What the reader returns.
 * @returns The reader and its calls.
 */
function createFakeReader(options: FakeReaderOptions = {}): { reader: ProjectPrecedentReader; calls: FakeReaderCalls } {
  const calls: FakeReaderCalls = { reads: [], linkReads: [] }
  const reader: ProjectPrecedentReader = {
    /** Throws the configured denial or returns a closed Project. */
    async requireProject() {
      calls.reads.push('project')
      if (options.denied) throw options.denied
      return { name: 'Billing redesign', lifecycleState: 'closed' }
    },
    /** Returns a charter with a purpose and a tag. */
    async readCharter() {
      calls.reads.push('charter')
      return {
        teamId: 'core',
        projectId: 'billing',
        lifecycleState: 'closed',
        charter: { purpose: 'Move billing', tags: ['billing'], repositoryUrls: [] },
        revision: 1,
      }
    },
    /** Returns a confirmed retrospective with one lesson. */
    async readRetrospective() {
      calls.reads.push('retrospective')
      return {
        teamId: 'core',
        projectId: 'billing',
        status: 'confirmed',
        summary: 'Done',
        lessons: [{ kind: 'keep', text: 'Fix tokens first', evidence: [] }],
        unfinishedWorkItems: [],
        revision: 1,
        updatedAt: '2026-02-01T00:00:00.000Z',
      }
    },
    /** Returns the configured decisions, or one kept and one withdrawn decision. */
    async listDecisions() {
      calls.reads.push('decisions')
      if (options.decisions) return options.decisions
      return [
        { id: 'kept', title: 'Use tokens', decidedAt: '2026-01-02', relatedWorkItemIds: [], deciderKeys: [], withdrawn: false },
        { id: 'withdrawn', title: 'Skip QA', decidedAt: '2026-01-03', relatedWorkItemIds: [], deciderKeys: [], withdrawn: true },
      ]
    },
    /** Returns the configured log entries, or none. */
    async listStumbles() {
      calls.reads.push('stumbles')
      return options.stumbles ?? []
    },
    /** Records the limit and returns no updates. */
    async readUpdates(limit) {
      calls.reads.push('updates')
      calls.updateLimit = limit
      return { value: [], incomplete: false }
    },
    /** Returns the configured Work Items. */
    async readWorkItems() {
      calls.reads.push('work-items')
      return { value: options.workItems ?? [workItem('1')], incomplete: false }
    },
    /** Records which Work Items' links were read. */
    async readLinks(workItems) {
      calls.linkReads.push(...workItems.map((item) => item.id))
      const count = options.linksPerWorkItem ?? 0
      return new Map(workItems.map((item) => [
        item.id,
        Array.from({ length: count }, (_, index) => ({ url: `https://example.com/${item.id}/${index}` })),
      ]))
    },
    /** Returns one active member. */
    async readMembers() {
      calls.reads.push('members')
      return new Map([['ana', { name: 'Ana', active: true }]])
    },
  }
  return { reader, calls }
}

test('rebuilds the procedure without withdrawn decisions', async () => {
  const { reader, calls } = createFakeReader()
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  expect(calls.reads[0]).toBe('project')
  expect(calls.updateLimit).toBe(PROJECT_PRECEDENT_MAX_UPDATES)
  expect(response).toMatchObject({
    teamId: 'core',
    projectId: 'billing',
    name: 'Billing redesign',
    purpose: 'Move billing',
    tags: ['billing'],
    closed: true,
    retrospective: 'confirmed',
    summary: 'Done',
    lessons: [{ kind: 'keep', text: 'Fix tokens first' }],
  })
  const decisionIds = [
    ...response.steps.flatMap((step) => step.decisions.map((decision) => decision.id)),
    ...response.unplaced.decisions.map((decision) => decision.id),
  ]
  expect(decisionIds).toEqual(['kept'])
  expect(response.incomplete).toBeUndefined()
})

test('reads nothing else when the caller may not read the Project', async () => {
  const denied = new Error('not found')
  const { reader, calls } = createFakeReader({ denied })
  await expect(readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })).rejects.toBe(denied)
  expect(calls.reads).toEqual(['project'])
  expect(calls.linkReads).toEqual([])
})

test('reads links of the first Work Items only and marks the procedure incomplete past the limit', async () => {
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_LINK_READS + 1 }, (_, index) => workItem(String(index)))
  const { reader, calls } = createFakeReader({ workItems })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  expect(calls.linkReads).toHaveLength(PROJECT_PRECEDENT_MAX_LINK_READS)
  expect(response.incomplete).toBe(true)
})

test('places only the first Work Items in WBS order and marks the procedure incomplete past the limit', async () => {
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_WORK_ITEMS + 1 }, (_, index) => workItem(String(index)))
  const { reader } = createFakeReader({ workItems })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  const placed = response.steps.flatMap((step) => step.done.map((done) => done.workItemId))
  expect(placed).toHaveLength(PROJECT_PRECEDENT_MAX_WORK_ITEMS)
  expect(placed).not.toContain(String(PROJECT_PRECEDENT_MAX_WORK_ITEMS))
  expect(response.incomplete).toBe(true)
})

test('shows at most the link limit across the Project and marks the procedure incomplete past it', async () => {
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_LINK_READS }, (_, index) => workItem(String(index)))
  const linksPerWorkItem = Math.ceil(PROJECT_PRECEDENT_MAX_LINKS / PROJECT_PRECEDENT_MAX_LINK_READS) + 1
  const { reader } = createFakeReader({ workItems, linksPerWorkItem })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  const shown = response.steps.flatMap((step) => step.deliverables).length + response.unplaced.deliverables.length
  expect(shown).toBe(PROJECT_PRECEDENT_MAX_LINKS)
  expect(response.incomplete).toBe(true)
})

test('leaves Work Items out until the serialized procedure fits the byte budget', async () => {
  const longTitle = '請'.repeat(2_000)
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_WORK_ITEMS }, (_, index) => ({
    ...workItem(String(index)),
    title: longTitle,
  }))
  const { reader } = createFakeReader({ workItems })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  expect(serializedProcedureBytes(response)).toBeLessThanOrEqual(PROCEDURE_RESPONSE_BYTE_BUDGET)
  const placed = response.steps.flatMap((step) => step.done.map((done) => done.workItemId))
  expect(placed.length).toBeGreaterThan(0)
  expect(placed.length).toBeLessThan(PROJECT_PRECEDENT_MAX_WORK_ITEMS)
  expect(placed[0]).toBe('0')
  expect(response.incomplete).toBe(true)
})

test('counts quotes and backslashes as the Lambda response escapes them again', async () => {
  const quotedTitle = '"\\'.repeat(1_000)
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_WORK_ITEMS }, (_, index) => ({
    ...workItem(String(index)),
    title: quotedTitle,
  }))
  const { reader } = createFakeReader({ workItems })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  const escapedBody = JSON.stringify(JSON.stringify(response))
  expect(new TextEncoder().encode(escapedBody).byteLength).toBeLessThanOrEqual(PROCEDURE_RESPONSE_BYTE_BUDGET)
  expect(response.steps.flatMap((step) => step.done).length).toBeGreaterThan(0)
  expect(response.incomplete).toBe(true)
})

test('fits titles within their limits together with long decisions and log entries', async () => {
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_WORK_ITEMS }, (_, index) => ({
    ...workItem(String(index)),
    title: '🧾'.repeat(WORK_ITEM_TITLE_MAX_LENGTH),
  }))
  const decisions = Array.from({ length: PROJECT_DECISION_LOG_MAX_ENTRIES }, (_, index) => ({
    id: `decision-${index}`,
    title: '決'.repeat(PROJECT_DECISION_TITLE_MAX_LENGTH),
    rationale: '理'.repeat(PROJECT_DECISION_TEXT_MAX_LENGTH),
    decidedAt: '2026-01-02',
    relatedWorkItemIds: [String(index)],
    deciderKeys: [],
    withdrawn: false,
  }))
  const stumbles: ProcedureStumbleSource[] = Array.from({ length: PROJECT_RAID_LOG_MAX_ENTRIES }, (_, index) => ({
    id: `stumble-${index}`,
    kind: 'issue',
    title: '課'.repeat(PROJECT_RAID_TITLE_MAX_LENGTH),
    response: '対'.repeat(PROJECT_RAID_TEXT_MAX_LENGTH),
    createdAt: '2026-01-03T00:00:00.000Z',
    relatedWorkItemIds: [String(index)],
  }))
  const { reader } = createFakeReader({ workItems, decisions, stumbles })
  const response = await readProjectPrecedent(reader, { teamId: 'core', projectId: 'billing' })
  const escapedBody = JSON.stringify(JSON.stringify(response))
  expect(new TextEncoder().encode(escapedBody).byteLength).toBeLessThanOrEqual(PROCEDURE_RESPONSE_BYTE_BUDGET)
  const shownDecisions = response.steps.flatMap((step) => step.decisions).length + response.unplaced.decisions.length
  const shownStumbles = response.steps.flatMap((step) => step.stumbles).length + response.unplaced.stumbles.length
  expect(shownDecisions + shownStumbles).toBeGreaterThan(0)
  const placed = response.steps.flatMap((step) => step.done).length
  expect(placed).toBeGreaterThan(0)
  expect(placed).toBeLessThan(PROJECT_PRECEDENT_MAX_WORK_ITEMS)
  expect(response.incomplete).toBe(true)
})

test('keeps every placed Work Item when the procedure is not sent as a response', async () => {
  const workItems = Array.from({ length: PROJECT_PRECEDENT_MAX_WORK_ITEMS }, (_, index) => ({
    ...workItem(String(index)),
    title: '"\\'.repeat(1_000),
  }))
  const { reader } = createFakeReader({ workItems })
  const target = { teamId: 'core', projectId: 'billing' }
  /** Counts the Work Items a procedure placed under its steps. */
  const placed = (response: ProjectPrecedentResponse) => response.steps.flatMap((step) => step.done).length
  const trimmed = await readProjectPrecedent(reader, target)
  const whole = await readProjectPrecedent(reader, target, { fitResponse: false })
  expect(placed(whole)).toBeGreaterThan(placed(trimmed))
})
