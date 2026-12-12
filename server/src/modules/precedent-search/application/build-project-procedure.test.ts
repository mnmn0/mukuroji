import { describe, expect, test } from 'bun:test'
import {
  buildProjectProcedure,
  type ProcedureSources,
  type ProcedureWorkItemSource,
} from './build-project-procedure'

/**
 * Builds a Work Item source with defaults.
 *
 * @param id - Work Item ID.
 * @param parentId - Parent ID, or `null` at the top.
 * @param overrides - Fields to change.
 * @returns The Work Item source.
 */
function workItem(
  id: string,
  parentId: string | null,
  overrides: Partial<ProcedureWorkItemSource> = {},
): ProcedureWorkItemSource {
  return {
    id,
    title: `Title ${id}`,
    parentId,
    wbsNumber: id,
    statusCategory: 'completed',
    assigneeKey: 'owner@example.com',
    contributorKeys: [],
    hasAcceptanceCriteria: false,
    ...overrides,
  }
}

/**
 * Builds procedure sources with empty records.
 *
 * @param overrides - Records to set.
 * @returns The sources.
 */
function sources(overrides: Partial<ProcedureSources>): ProcedureSources {
  return {
    teamId: 'core',
    projectId: 'billing',
    workItems: [],
    decisions: [],
    stumbles: [],
    updates: [],
    links: new Map(),
    members: new Map(),
    ...overrides,
  }
}

describe('buildProjectProcedure', () => {
  test('uses the children of a single top as steps, in order of their actual start', () => {
    const result = buildProjectProcedure(sources({
      workItems: [
        workItem('root', null),
        workItem('design', 'root'),
        workItem('design-a', 'design', { actualStartDate: '2026-05-10', actualEndDate: '2026-05-20', hasAcceptanceCriteria: true }),
        workItem('plan', 'root', { actualStartDate: '2026-05-01', actualEndDate: '2026-05-05' }),
        workItem('later', 'root'),
      ],
      links: new Map([['design-a', [{ url: 'https://github.com/acme/app/pull/1', title: 'PR 1' }]]]),
    }))
    expect(result.steps.map((step) => step.workItemId)).toEqual(['plan', 'design', 'later'])
    const [plan, design] = result.steps
    expect(plan?.done.map((done) => done.workItemId)).toEqual(['plan'])
    expect(design).toMatchObject({
      actualStartDate: '2026-05-10',
      actualEndDate: '2026-05-20',
      href: '/projects/billing/plan?teamId=core&issueId=design',
      deliverables: [{ url: 'https://github.com/acme/app/pull/1', title: 'PR 1', workItemId: 'design-a' }],
    })
    expect(design?.done).toEqual([expect.objectContaining({ workItemId: 'design-a', agentReady: true })])
    expect(plan?.done[0]?.agentReady).toBeUndefined()
  })

  test('does not mark an unfinished or canceled Work Item as ready to hand to an agent', () => {
    const pullRequest = [{ url: 'https://github.com/acme/app/pull/2' }]
    const result = buildProjectProcedure(sources({
      workItems: [
        workItem('started', null, { statusCategory: 'started', hasAcceptanceCriteria: true }),
        workItem('canceled', null, { statusCategory: 'canceled', hasAcceptanceCriteria: true }),
      ],
      links: new Map([['started', pullRequest], ['canceled', pullRequest]]),
    }))
    expect(result.steps.flatMap((step) => step.done.map((done) => done.agentReady))).toEqual([undefined, undefined])
  })

  test('marks a finished Work Item with an http pull request link as ready to hand to an agent', () => {
    const result = buildProjectProcedure(sources({
      workItems: [workItem('done', null, { hasAcceptanceCriteria: true })],
      links: new Map([['done', [{ url: 'http://github.com/acme/app/pull/2' }]]]),
    }))
    expect(result.steps[0]?.done[0]?.agentReady).toBe(true)
  })

  test('keeps the links of a single top outside every step', () => {
    const result = buildProjectProcedure(sources({
      workItems: [workItem('root', null), workItem('plan', 'root')],
      links: new Map([['root', [{ url: 'https://example.com/spec', title: 'Spec' }]]]),
    }))
    expect(result.steps.map((step) => step.workItemId)).toEqual(['plan'])
    expect(result.steps[0]?.deliverables).toEqual([])
    expect(result.unplaced.deliverables).toEqual([{ url: 'https://example.com/spec', title: 'Spec', workItemId: 'root' }])
  })

  test('reads a step by parent links, so a Work Item whose parent was not read stays its own step', () => {
    const result = buildProjectProcedure(sources({
      workItems: [
        workItem('design', null),
        workItem('orphan', null),
        workItem('design-b', 'design'),
      ],
    }))
    expect(result.steps.map((step) => [step.workItemId, step.done.map((done) => done.workItemId)])).toEqual([
      ['design', ['design-b']],
      ['orphan', ['orphan']],
    ])
  })

  test('places records by the Work Items they name, then by date, and keeps the rest unplaced', () => {
    const result = buildProjectProcedure(sources({
      workItems: [
        workItem('plan', null, { actualStartDate: '2026-05-01', actualEndDate: '2026-05-05' }),
        workItem('build', null, { actualStartDate: '2026-05-06', actualEndDate: '2026-05-30' }),
      ],
      decisions: [
        { id: 'd1', title: 'Named', decidedAt: '2026-05-20T00:00:00.000Z', relatedWorkItemIds: ['plan'], deciderKeys: [] },
        { id: 'd2', title: 'By date', decidedAt: '2026-05-10T09:00:00.000Z', relatedWorkItemIds: [], deciderKeys: [] },
        { id: 'd3', title: 'Outside', decidedAt: '2026-07-01T00:00:00.000Z', relatedWorkItemIds: [], deciderKeys: [] },
      ],
      stumbles: [
        { id: 'r1', kind: 'issue', title: 'Vendor late', createdAt: '2026-05-03T00:00:00.000Z', relatedWorkItemIds: [] },
      ],
      updates: [
        { id: 'u1', createdAt: '2026-05-07T00:00:00.000Z', health: 'at-risk', summary: 'Slipping' },
        { id: 'u2', createdAt: '2026-04-01T00:00:00.000Z', health: 'on-track', summary: 'Kickoff' },
      ],
    }))
    const [plan, build] = result.steps
    expect(plan?.decisions.map((decision) => decision.id)).toEqual(['d1'])
    expect(plan?.stumbles.map((stumble) => stumble.id)).toEqual(['r1'])
    expect(build?.decisions.map((decision) => decision.id)).toEqual(['d2'])
    expect(build?.updates.map((update) => update.id)).toEqual(['u1'])
    expect(result.unplaced.decisions.map((decision) => decision.id)).toEqual(['d3'])
    expect(result.unplaced.updates.map((update) => update.id)).toEqual(['u2'])
  })

  test('lists members still in the Workspace first, with the Work Items they worked on', () => {
    const result = buildProjectProcedure(sources({
      workItems: [
        workItem('a', null, { assigneeKey: 'Gone@example.com', assigneeName: 'Gone', contributorKeys: ['here@example.com'] }),
        workItem('b', null, { assigneeKey: 'gone@example.com' }),
      ],
      decisions: [
        { id: 'd1', title: 'Decided', decidedAt: '2026-05-01T00:00:00.000Z', relatedWorkItemIds: [], deciderKeys: ['lead@example.com'] },
      ],
      members: new Map([
        ['here@example.com', { name: 'Here', active: true }],
        ['gone@example.com', { active: false }],
      ]),
    }))
    expect(result.members).toEqual([
      { memberKey: 'here@example.com', name: 'Here', active: true, workItemCount: 1 },
      { memberKey: 'gone@example.com', name: 'Gone', active: false, workItemCount: 2 },
      { memberKey: 'lead@example.com', active: false, workItemCount: 0 },
    ])
  })
})
