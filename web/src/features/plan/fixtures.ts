import type { CanonicalWorkItem, ProjectRaidEntry, TeamWorkItemHierarchyNode } from '@mukuroji/contracts'
import { teamIssueFixtures } from '../../issues/fixtures'
import { createDefaultDateRangeTaskSchedule, createDefaultDueDateTaskSchedule } from '../../tasks/model/taskSchedule'
import { createPlanProjectKey, createPlanRows, type PlanRow } from './model/planRows'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')

/**
 * Creates a Work Item of Team `core-team` in Project `refero`.
 *
 * @param overrides - Fields that differ from the shared fixture.
 * @returns The Work Item.
 */
function createPlanWorkItem(overrides: Partial<CanonicalWorkItem>): CanonicalWorkItem {
  return { ...baseWorkItem, teamId: 'core-team', assignedProjectId: 'refero', statusCategory: 'started', ...overrides }
}

/** Work Items of the plan stories: a phase with two children and a deadline-only task. */
export const planWorkItemFixtures: CanonicalWorkItem[] = [
  createPlanWorkItem({ id: 'design', key: 'CORE-1', title: '画面の設計', assigneeName: '佐藤', schedule: createDefaultDateRangeTaskSchedule('2026-07-13', '2026-07-24') }),
  createPlanWorkItem({ id: 'build', key: 'CORE-2', title: '一覧の実装', assigneeName: '鈴木', schedule: createDefaultDateRangeTaskSchedule('2026-07-20', '2026-07-31') }),
  createPlanWorkItem({ id: 'review', key: 'CORE-3', title: 'レビュー', assigneeName: '佐藤', schedule: createDefaultDueDateTaskSchedule('2026-08-05') }),
  createPlanWorkItem({ id: 'release', key: 'CORE-4', title: 'リリース判定', assigneeName: '田中', schedule: createDefaultDueDateTaskSchedule('2026-08-12') }),
]

/** WBS of the plan stories. */
export const planHierarchyFixture: TeamWorkItemHierarchyNode[] = [
  { workItemId: 'design', parentWorkItemId: null, depth: 0, wbsNumber: '1', hierarchyRank: 'a', childWorkItemIds: ['build', 'review'] },
  { workItemId: 'build', parentWorkItemId: 'design', depth: 1, wbsNumber: '1.1', hierarchyRank: 'a', childWorkItemIds: [] },
  { workItemId: 'review', parentWorkItemId: 'design', depth: 1, wbsNumber: '1.2', hierarchyRank: 'b', childWorkItemIds: [] },
  { workItemId: 'release', parentWorkItemId: null, depth: 0, wbsNumber: '2', hierarchyRank: 'b', childWorkItemIds: [] },
]

/** Open change request that asks to move the implementation. */
export const planChangeRequestFixture: ProjectRaidEntry = {
  id: 'cr-1',
  kind: 'change-request',
  title: '実装の開始を遅らせる',
  impact: 3,
  status: 'open',
  revision: 1,
  createdAt: '2026-07-15T00:00:00.000Z',
  updatedAt: '2026-07-15T00:00:00.000Z',
  relatedWorkItemIds: ['build'],
  scheduleChanges: [{ workItemId: 'build', operation: { type: 'move', targetDate: '2026-07-27' } }],
}

/** Plan lines of the stories, with a baseline on the implementation. */
export const planRowFixtures: PlanRow[] = createPlanRows({
  workItems: planWorkItemFixtures,
  hierarchyByTeam: new Map([['core-team', planHierarchyFixture]]),
  keepsHierarchy: true,
  baselineFor: (workItem) => workItem.id === 'build'
    ? { workItemId: 'build', startDate: '2026-07-20', endDate: '2026-07-28' }
    : undefined,
  raidEntriesByProject: new Map([[createPlanProjectKey('core-team', 'refero'), [planChangeRequestFixture]]]),
})
