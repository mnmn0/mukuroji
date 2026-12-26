import { describe, expect, test } from 'bun:test'
import type { PlanningEntity } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { factoryBoardFixture } from '../src/features/factory-board/fixtures'
import { planningSnapshotFixture } from '../src/planning/fixtures'
import { projectDirectoryFixtures, projectRaidLogFixtures } from '../src/projects/fixtures'
import {
  estimatePublishedProgressPercent,
  findProjectOverviewUpdateTarget,
  selectProjectOverviewSchedule,
  summarizeProjectOverviewAgentRuns,
  summarizeProjectOverviewRaid,
  summarizeProjectOverviewWorkItems,
} from '../src/projects/model/projectOverview'
import { createProjectOverviewDraftPhrases, selectProjectOverviewActivity } from '../src/projects/model/projectOverviewStatus'
import { createPlanningLabels } from '../src/planning/ui/labels'
import { resolveWorkflowStatusCategory } from '../src/work-items/model/workItemDisplay'
import { ProjectCharterSection } from '../src/projects/ui/ProjectCharterSection'
import { ProjectOverviewView, type ProjectOverviewViewProps } from '../src/projects/ui/ProjectOverviewView'
import { createTranslator } from '../src/shared/i18n/i18n'
import { referoTaskFixtures } from '../src/tasks/fixtures'

const referenceDate = new Date('2026-06-10T00:00:00.000Z')
const coreTeam = projectDirectoryFixtures[0]
const referoProject = coreTeam.projects[0]

/**
 * Builds one Planning entity with schedule defaults.
 *
 * @param overrides - Fields that differ from the defaults.
 * @returns A Planning entity.
 */
function createEntity(overrides: Partial<PlanningEntity> & Pick<PlanningEntity, 'id'>): PlanningEntity {
  return {
    type: 'milestone',
    title: overrides.id,
    teamId: 'core-team',
    projectId: 'refero',
    ownerMemberKey: 'owner@example.com',
    status: 'active',
    health: 'on-track',
    rollupHealth: 'on-track',
    risk: 'none',
    progressMode: 'automatic',
    progress: 0,
    linkedWorkItemCount: 0,
    baseline: { startDate: '2026-07-01', endDate: '2026-07-31' },
    forecast: { startDate: '2026-07-01', endDate: '2026-07-31' },
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  }
}

/**
 * Renders the overview with English labels inside a router.
 *
 * @param props - Props that differ from a fully loaded overview.
 * @returns Static markup.
 */
function renderOverview(props: Partial<ProjectOverviewViewProps> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ProjectOverviewView
        activity={selectProjectOverviewActivity(referoTaskFixtures, 'core-team')}
        agentRuns={summarizeProjectOverviewAgentRuns(factoryBoardFixture, 'refero')}
        draftPhrases={createProjectOverviewDraftPhrases(createTranslator('en'))}
        isPlanningError={false}
        isPlanningLoading={false}
        isWorkItemsLoading={false}
        locale="en"
        project={referoProject}
        raid={summarizeProjectOverviewRaid(projectRaidLogFixtures, '2026-06-10')}
        schedule={selectProjectOverviewSchedule(planningSnapshotFixture.entities, 'core-team', 'refero')}
        t={createTranslator('en')}
        team={coreTeam}
        updateComposer={{ labels: createPlanningLabels('en'), onPublish: async () => undefined }}
        workItemSummary={summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', referenceDate)}
        {...props}
      />
    </MemoryRouter>,
  )
}

describe('Project overview model', () => {
  test('counts progress and attention over the Project Work Items', () => {
    const summary = summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', referenceDate)

    expect(summary.totalCount).toBe(referoTaskFixtures.length)
    expect(summary.openCount + summary.doneCount).toBeLessThanOrEqual(summary.totalCount)
    expect(summary.overdueCount).toBeLessThanOrEqual(summary.openCount)
    expect(summary.completionRate).toBe(
      Math.round((summary.doneCount / summary.totalCount) * 100),
    )
    expect(summarizeProjectOverviewWorkItems([], 'core-team', referenceDate).completionRate).toBe(0)
  })

  test('counts only the Work Items of the overview Team when Teams share a Project ID', () => {
    const otherTeamWorkItems = referoTaskFixtures.map((workItem) => ({ ...workItem, teamId: 'design-team' }))
    const summary = summarizeProjectOverviewWorkItems(
      [...referoTaskFixtures, ...otherTeamWorkItems],
      'core-team',
      referenceDate,
    )

    expect(summary).toEqual(summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', referenceDate))
    expect(summarizeProjectOverviewWorkItems(otherTeamWorkItems, 'core-team', referenceDate).totalCount).toBe(0)
  })

  test('keeps only live schedule entities of the Team-qualified Project, nearest end first', () => {
    const schedule = selectProjectOverviewSchedule([
      createEntity({ id: 'late', forecast: { startDate: '2026-07-01', endDate: '2026-08-05' } }),
      createEntity({ id: 'early', type: 'phase', forecast: { startDate: '2026-07-01', endDate: '2026-07-29' } }),
      createEntity({ id: 'other-team', teamId: 'design-team' }),
      createEntity({ id: 'other-project', projectId: 'brand-refresh' }),
      createEntity({ id: 'archived', archivedAt: '2026-06-02T00:00:00.000Z' }),
      createEntity({ id: 'goal', type: 'goal' }),
    ], 'core-team', 'refero')

    expect(schedule.items.map((item) => item.id)).toEqual(['early', 'late'])
    expect(schedule.items.map((item) => item.delayDays)).toEqual([-2, 5])
    expect(schedule.delayedCount).toBe(1)
    expect(schedule.hiddenCount).toBe(0)
  })

  test('reports schedule rows left out by the limit', () => {
    const schedule = selectProjectOverviewSchedule([
      createEntity({ id: 'a', forecast: { startDate: '2026-07-01', endDate: '2026-08-01' } }),
      createEntity({ id: 'b', forecast: { startDate: '2026-07-01', endDate: '2026-08-02' } }),
      createEntity({ id: 'c', forecast: { startDate: '2026-07-01', endDate: '2026-08-03' } }),
    ], 'core-team', 'refero', 2)

    expect(schedule.items.map((item) => item.id)).toEqual(['a', 'b'])
    expect(schedule.hiddenCount).toBe(1)
    expect(schedule.delayedCount).toBe(3)
  })

  test('counts progress the way a published update records it', () => {
    const summary = summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', referenceDate)
    const base = { ...summary, totalCount: 3, openCount: 1, inProgressCount: 1, doneCount: 1 }

    // One done (100) and one started (50) of two counted; the third, canceled, is left out.
    expect(estimatePublishedProgressPercent(base)).toBe(75)
    expect(estimatePublishedProgressPercent({ ...base, openCount: 1, doneCount: 0, totalCount: 1 })).toBe(50)
    expect(estimatePublishedProgressPercent({ ...base, openCount: 0, doneCount: 0, inProgressCount: 0 })).toBe(0)
  })

  test('finds the update target only for the same Team and Project', () => {
    expect(findProjectOverviewUpdateTarget(planningSnapshotFixture.updateTargets, 'core-team', 'refero'))
      .toBe(planningSnapshotFixture.updateTargets.find((target) =>
        target.target.type === 'project' &&
        target.target.teamId === 'core-team' &&
        target.target.projectId === 'refero'
      ))
    expect(findProjectOverviewUpdateTarget(planningSnapshotFixture.updateTargets, 'missing-team', 'refero'))
      .toBeUndefined()
  })
})

describe('Project overview Agent Run lanes', () => {
  test('counts only the Project Work Items in each Factory board lane at the board read time', () => {
    const summary = summarizeProjectOverviewAgentRuns(factoryBoardFixture, 'refero')

    // release-notes and stalled-import belong to no Project, so they are left out.
    expect(summary.laneCounts).toEqual({
      processing: 1,
      'no-run': 1,
      decision: 2,
      stalled: 0,
      failed: 1,
      completed: 1,
    })
    expect(summary.totalCount).toBe(6)
    expect(summary.isIncomplete).toBe(false)
  })

  test('evaluates lanes at generatedAt so an aged completion leaves the counts', () => {
    const later = { ...factoryBoardFixture, generatedAt: '2026-10-23T23:00:00.000Z' }

    expect(summarizeProjectOverviewAgentRuns(later, 'refero').laneCounts.completed).toBe(0)
  })

  test('marks the counts incomplete when the board stopped at any read bound', () => {
    for (const flag of ['activeRunsHasMore', 'finishedRunsHasMore', 'startedWorkItemsHasMore'] as const) {
      const bounded = { ...factoryBoardFixture, [flag]: true }
      expect(summarizeProjectOverviewAgentRuns(bounded, 'refero').isIncomplete).toBe(true)
    }
  })

  test('counts nothing for a Project without board items', () => {
    const summary = summarizeProjectOverviewAgentRuns(factoryBoardFixture, 'brand-refresh')

    expect(summary.totalCount).toBe(0)
    expect(Object.values(summary.laneCounts).every((count) => count === 0)).toBe(true)
  })
})

describe('Project overview blocked count', () => {
  const openItems = referoTaskFixtures.filter((workItem) => {
    const category = resolveWorkflowStatusCategory(workItem)
    return category !== 'completed' && category !== 'canceled'
  })
  const doneItem = referoTaskFixtures.find((workItem) => resolveWorkflowStatusCategory(workItem) === 'completed')

  test('counts an open Work Item whose blocker is readable and still open', () => {
    expect(openItems.length).toBeGreaterThanOrEqual(2)
    expect(doneItem).toBeDefined()
    const [blocked, blocker] = openItems
    const workItems = referoTaskFixtures.map((workItem) =>
      workItem.id === blocked.id ? { ...workItem, relationIds: [`blockedBy:${blocker.id}`] } : workItem
    )

    expect(summarizeProjectOverviewWorkItems(workItems, 'core-team', referenceDate).blockedCount).toBe(1)
  })

  test('leaves out completed and unreadable blockers', () => {
    const [blocked, other] = openItems
    const workItems = referoTaskFixtures.map((workItem) => {
      if (workItem.id === blocked.id) return { ...workItem, relationIds: [`blockedBy:${doneItem?.id}`] }
      if (workItem.id === other.id) return { ...workItem, relationIds: ['blockedBy:hidden-work-item', 'blocks:x'] }
      return workItem
    })

    expect(summarizeProjectOverviewWorkItems(workItems, 'core-team', referenceDate).blockedCount).toBe(0)
  })

  test('resolves a blocker outside the Project from the Planning snapshot of the same Team', () => {
    const [blocked] = openItems
    const workItems = referoTaskFixtures.map((workItem) =>
      workItem.id === blocked.id ? { ...workItem, relationIds: ['blockedBy:outside'] } : workItem
    )
    const planningItem = { ...planningSnapshotFixture.workItems[0], id: 'outside', statusCategory: 'started' as const }

    expect(summarizeProjectOverviewWorkItems(
      workItems, 'core-team', referenceDate, [{ ...planningItem, teamId: 'core-team' }],
    ).blockedCount).toBe(1)
    // Without the Planning snapshot, such as after a denied read, the outside blocker is not counted.
    expect(summarizeProjectOverviewWorkItems(workItems, 'core-team', referenceDate).blockedCount).toBe(0)
    expect(summarizeProjectOverviewWorkItems(
      workItems, 'core-team', referenceDate, [{ ...planningItem, teamId: 'design-team' }],
    ).blockedCount).toBe(0)
    expect(summarizeProjectOverviewWorkItems(
      workItems, 'core-team', referenceDate, [{ ...planningItem, statusCategory: 'completed', teamId: 'core-team' }],
    ).blockedCount).toBe(0)
  })
})

describe('Project overview log', () => {
  test('counts open entries and lists the most severe open risks and issues first', () => {
    const raid = summarizeProjectOverviewRaid(projectRaidLogFixtures, '2026-06-10')

    expect(raid.openRiskCount).toBe(2)
    expect(raid.openIssueCount).toBe(1)
    expect(raid.pendingDecisionCount).toBe(1)
    expect(raid.overdueReviewCount).toBe(1)
    expect(raid.attention.map((item) => item.id)).toEqual(['risk-vendor', 'issue-staging', 'risk-capacity'])
    expect(raid.attention[0]).toMatchObject({ isReviewOverdue: true, severity: 'critical' })
    expect(raid.hiddenAttentionCount).toBe(0)
  })

  test('lists closed change requests as decisions, latest first, and leaves out other closed entries', () => {
    const later = {
      ...projectRaidLogFixtures[4],
      id: 'cr-later',
      closedAt: '2026-06-08T00:00:00.000Z',
    }
    const raid = summarizeProjectOverviewRaid([...projectRaidLogFixtures, later], '2026-06-10')

    expect(raid.recentDecisions.map((item) => item.id)).toEqual(['cr-later', 'cr-report'])
    expect(raid.recentDecisions[0]).toMatchObject({
      decidedAt: '2026-06-08T00:00:00.000Z',
      response: '次フェーズで対応することで合意。',
    })
  })

  test('bounds both lists by the limit and reports the open entries left out', () => {
    const raid = summarizeProjectOverviewRaid(projectRaidLogFixtures, '2026-06-10', 1)

    expect(raid.attention).toHaveLength(1)
    expect(raid.hiddenAttentionCount).toBe(2)
    expect(raid.recentDecisions).toHaveLength(1)
    const vendorRisk = projectRaidLogFixtures.find((entry) => entry.id === 'risk-vendor')
    if (!vendorRisk) throw new Error('fixture risk-vendor is missing')
    const moreSevere = summarizeProjectOverviewRaid([...projectRaidLogFixtures, { ...vendorRisk, id: 'risk-extra' }], '2026-06-10', 1)
    expect(moreSevere.attention).toHaveLength(1)
    expect(moreSevere.severeOpenCount).toBe(raid.severeOpenCount + 1)
  })
})

describe('ProjectOverviewView', () => {
  test('shows the state, the problems, the activity, and the drafted update', () => {
    const html = renderOverview({ maxDelayDays: 4, budgetPercent: 91 })

    expect(html).toContain('data-testid="project-overview-state"')
    expect(html).toContain('data-testid="project-overview-progress"')
    expect(html).toContain('data-testid="project-overview-schedule"')
    expect(html).toContain('data-testid="project-overview-problem-delay"')
    expect(html).toContain('data-testid="project-overview-problem-budget"')
    expect(html).toContain('href="/projects/refero/budget?teamId=core-team"')
    expect(html).toContain('data-testid="project-overview-activity"')
    expect(html).toContain('data-testid="project-overview-agent-lane-decision"')
    expect(html).toContain('href="/teams/core-team/factory"')
    expect(html).toContain('data-testid="project-overview-draft"')
    expect(html).toContain('href="/planning/portfolio?targetType=project&amp;teamId=core-team&amp;projectId=refero"')
    expect(html).toContain('Up to 4 days behind the baseline.')
    expect(html).not.toContain('data-testid="project-overview-members"')
    expect(html).not.toContain('data-testid="project-overview-documents"')
  })

  test('opens an in-progress Work Item on the plan tab', () => {
    const activity = selectProjectOverviewActivity(referoTaskFixtures, 'core-team')
    const html = renderOverview({ activity })

    expect(activity.items.length).toBeGreaterThan(0)
    expect(html).toContain(`href="/projects/refero/plan?teamId=core-team&amp;issueId=${encodeURIComponent(activity.items[0]?.id ?? '')}&amp;mode=list"`)
  })

  test('shows the budget only when the reader may see it', () => {
    expect(renderOverview({ budgetPercent: 40 })).toContain('data-testid="project-overview-state-budget"')
    expect(renderOverview({ budgetPercent: undefined })).not.toContain('data-testid="project-overview-state-budget"')
  })

  test('says beside the budget when costs in other currencies are left out', () => {
    const mixed = renderOverview({ budgetPercent: 40, budgetHasOtherCurrencyCost: true })
    const single = renderOverview({ budgetPercent: 40 })

    expect(mixed).toContain('Costs in other currencies are not included')
    expect(single).not.toContain('Costs in other currencies are not included')
  })

  test('hides the Agent Run lanes and the Factory board link without Software factory', () => {
    const html = renderOverview({ showAgentRuns: false })

    expect(html).not.toContain('data-testid="project-overview-agent-runs"')
    expect(html).not.toContain('href="/teams/core-team/factory"')
  })

  test('names each failed read under the problems and offers a retry, but not for a list over the read limit', () => {
    const retryProps = {
      onRetryAgentRuns: () => undefined,
      onRetryPlanning: () => undefined,
      onRetryRaid: () => undefined,
      onRetryWorkItems: () => undefined,
    }
    const countRetries = (html: string) => html.split('>Reload</button>').length - 1
    const failed = renderOverview({
      ...retryProps,
      agentRuns: undefined,
      agentRunsError: 'load',
      isPlanningError: true,
      raid: undefined,
      raidError: 'load',
      schedule: undefined,
      workItemSummary: undefined,
      workItemsError: 'load',
    })
    const overLimit = renderOverview({ ...retryProps, activity: undefined, workItemSummary: undefined, workItemsError: 'limit' })

    expect(failed).toContain('Could not load the plan and updates')
    expect(failed).toContain('Could not load Work Items, so late and blocked work is unchecked.')
    expect(failed).toContain('Could not load the records')
    expect(failed).toContain('Could not load agent runs')
    expect(failed).not.toContain('Nothing stands out right now.')
    expect(countRetries(failed)).toBeGreaterThanOrEqual(4)
    expect(overLimit).toContain('more work items than the read limit')
    expect(countRetries(overLimit)).toBe(0)
  })

  test('does not report no delay when the portfolio with the delay and budget failed', () => {
    const html = renderOverview({
      budgetPercent: undefined,
      isPortfolioError: true,
      maxDelayDays: undefined,
      onRetryPortfolio: () => undefined,
    })

    expect(html).toContain('Could not load the delay and budget, so they are unchecked.')
    expect(html).toMatch(/data-testid="project-overview-state-delay".*Could not load</)
    expect(html).not.toContain('Nothing stands out right now.')
  })

  test('says which sources were not checked when reading them again would not help', () => {
    const html = renderOverview({
      agentRuns: undefined,
      agentRunsError: 'denied',
      raid: undefined,
      raidError: 'denied',
      workItemSummary: undefined,
      workItemsError: 'limit',
    })

    expect(html).toContain('Your role cannot view the records')
    expect(html).toContain('Your role cannot view agent runs')
    expect(html).toContain('more Work Items than one read covers, so late and blocked work is unchecked')
    expect(html).not.toContain('Nothing stands out right now.')
  })

  test('leaves the delay unchecked when the portfolio left the Project out', () => {
    const html = renderOverview({ budgetPercent: undefined, isPortfolioUnchecked: true, maxDelayDays: undefined })

    expect(html).toMatch(/data-testid="project-overview-state-delay".*Not checked</)
    expect(html).toContain('the delay and budget were not checked')
    expect(html).not.toContain('Nothing stands out right now.')
    expect(html).toContain('Open the progress report and write the update there.')
    expect(html).not.toContain('Reload it in the problems above')
  })

  test('does not call a Project without a baseline on schedule', () => {
    const html = renderOverview({ hasScheduleBaseline: false, maxDelayDays: undefined })

    expect(html).toMatch(/data-testid="project-overview-state-delay".*No baseline to compare with</)
    expect(html).not.toMatch(/data-testid="project-overview-state-delay".*On schedule</)
  })

  test('names Agent Runs past the read limit among the problems', () => {
    const html = renderOverview({
      agentRuns: summarizeProjectOverviewAgentRuns({ ...factoryBoardFixture, activeRunsHasMore: true }, 'refero'),
    })

    expect(html).toContain('There are more Agent Runs than can be read at once')
  })

  test('links a stale update to the draft on the same page', () => {
    const html = renderOverview({
      updateTarget: findProjectOverviewUpdateTarget(planningSnapshotFixture.updateTargets, 'core-team', 'refero'),
    })

    expect(html).toContain('id="project-overview-draft"')
    expect(html).toMatch(/href="#project-overview-draft"[^>]*data-testid="project-overview-problem-update"|data-testid="project-overview-problem-update"[^>]*href="#project-overview-draft"/)
  })

  test('shows the Agent Run read state in its own place', () => {
    const denied = renderOverview({ agentRuns: undefined, agentRunsError: 'denied', onRetryAgentRuns: () => undefined })
    const bounded = renderOverview({
      agentRuns: summarizeProjectOverviewAgentRuns({ ...factoryBoardFixture, activeRunsHasMore: true }, 'refero'),
    })

    expect(denied).toContain('Your Team role cannot view agent runs.')
    expect(denied).not.toContain('>Reload</button>')
    expect(bounded).toContain('reached its read limit')
  })

  test('waits for the Planning snapshot before drafting the update', () => {
    const html = renderOverview({ updateComposer: undefined })

    expect(html).toContain('data-testid="project-overview-draft"')
    expect(html).not.toContain('Drafted from Work Items')
  })

  test('writes no draft when a source of the draft failed, instead of asserting nothing is wrong', () => {
    const failedRaid = renderOverview({ raid: undefined, raidError: 'load', onRetryRaid: () => undefined })
    const failedPortfolio = renderOverview({ isPortfolioError: true })

    for (const html of [failedRaid, failedPortfolio]) {
      expect(html).toContain('so no draft was written')
      expect(html).not.toContain('Drafted from Work Items')
    }
  })

  test('takes the next action from the whole schedule, not the displayed rows', () => {
    const html = renderOverview({
      updateComposer: {
        labels: createPlanningLabels('en'),
        onPublish: async () => undefined,
        draftSchedule: {
          items: [
            { id: 'late', type: 'milestone', title: 'Launch after six done rows', status: 'active', health: 'on-track', progress: 0, forecastEndDate: '2026-12-20', baselineEndDate: '2026-12-20', delayDays: 0 },
          ],
          hiddenCount: 0,
          delayedCount: 0,
        },
      },
    })

    expect(html).toContain('Launch after six done rows')
  })

  test('tells the reader to set up the update schedule when the Project has none', () => {
    const html = renderOverview({ updateComposer: { labels: createPlanningLabels('en'), hasCadence: false } })

    expect(html).toContain('has no update schedule')
  })

  test('offers to read the role again when whether the reader may publish is unknown', () => {
    const html = renderOverview({
      updateComposer: { labels: createPlanningLabels('en'), permissionError: { onRetry: () => undefined } },
    })

    expect(html).toContain('Could not load your role on this Project')
    expect(html).toContain('>Reload</button>')
  })

  test('says why the last publish failed above the composer', () => {
    const html = renderOverview({
      updateComposer: { labels: createPlanningLabels('en'), onPublish: async () => undefined, errorMessage: 'Someone else changed the plan.' },
    })

    expect(html).toContain('data-testid="project-overview-draft-error"')
    expect(html).toContain('Someone else changed the plan.')
  })

  test('leaves the counts of a failed Work Item read out of the problems', () => {
    const summary = { ...summarizeProjectOverviewWorkItems(referoTaskFixtures, 'core-team', referenceDate), blockedCount: 2 }

    expect(renderOverview({ workItemSummary: summary })).toContain('2 waiting on other Work Items')
    expect(renderOverview({ workItemSummary: summary, workItemsError: 'load' }))
      .not.toContain('2 waiting on other Work Items')
  })

  test('asks for the owning Team when the route does not name a readable one', () => {
    const html = renderOverview({ team: undefined, project: undefined })

    expect(html).toContain('data-testid="project-overview-missing"')
    expect(html).not.toContain('data-testid="project-overview-state"')
  })
})

describe('ProjectCharterSection', () => {
  test('says why the owner and sponsor cannot be chosen when the members failed to load', () => {
    /**
     * Renders the section without reading the charter, with the given members retry.
     *
     * @param onRetryMembers - Reads the members again; absent while they are in.
     * @returns Static markup of the section.
     */
    const render = (onRetryMembers?: () => void) => renderToStaticMarkup(
      <MemoryRouter>
        <ProjectCharterSection
          canDecideProposal={false}
          canEdit
          canMutate
          enabled={false}
          members={[]}
          onRetryMembers={onRetryMembers}
          projectId="refero"
          t={createTranslator('en')}
          teamId="core-team"
        />
      </MemoryRouter>,
    )

    expect(render(() => undefined)).toContain('Could not load the Workspace members')
    expect(render()).not.toContain('Could not load the Workspace members')
  })
})
