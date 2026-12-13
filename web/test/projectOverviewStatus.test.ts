import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import type {
  ProjectOverviewRaid,
  ProjectOverviewSchedule,
  ProjectOverviewWorkItemSummary,
} from '../src/projects/model/projectOverview'
import {
  createProjectOverviewDraftPhrases,
  draftProjectOverviewUpdate,
  isProjectOverviewThresholdProblem,
  listProjectOverviewProblems,
  selectProjectOverviewActivity,
} from '../src/projects/model/projectOverviewStatus'
import { createTranslator } from '../src/shared/i18n/i18n'
import { referoTaskFixtures } from '../src/tasks/fixtures'

const workItems: ProjectOverviewWorkItemSummary = {
  totalCount: 10,
  openCount: 6,
  inProgressCount: 3,
  doneCount: 4,
  completionRate: 40,
  overdueCount: 2,
  highPriorityOpenCount: 1,
  blockedCount: 1,
}

const raid: ProjectOverviewRaid = {
  openRiskCount: 2,
  openIssueCount: 0,
  pendingDecisionCount: 1,
  overdueReviewCount: 0,
  attention: [
    { id: 'r1', kind: 'risk', title: 'Vendor delay', severity: 'high', isReviewOverdue: false },
    { id: 'r2', kind: 'risk', title: 'Key person leave', severity: 'medium', isReviewOverdue: false },
  ],
  hiddenAttentionCount: 0,
  severeOpenCount: 1,
  recentDecisions: [
    { id: 'c1', kind: 'change-request', title: 'Move launch', severity: 'low', isReviewOverdue: false, decidedAt: '2026-12-01T00:00:00.000Z' },
  ],
}

const schedule: ProjectOverviewSchedule = {
  items: [
    { id: 'm0', type: 'milestone', title: 'Kickoff', status: 'completed', health: 'on-track', progress: 100, forecastEndDate: '2026-11-01', baselineEndDate: '2026-11-01', delayDays: 0 },
    { id: 'm1', type: 'milestone', title: 'Beta', status: 'active', health: 'at-risk', progress: 60, forecastEndDate: '2026-12-20', baselineEndDate: '2026-12-15', delayDays: 5 },
  ],
  hiddenCount: 0,
  delayedCount: 1,
}

describe('listProjectOverviewProblems', () => {
  test('puts crossed thresholds first and links every problem to the tab that resolves it', () => {
    const problems = listProjectOverviewProblems({
      maxDelayDays: 3,
      budgetPercent: 95,
      updateState: 'overdue',
      workItems,
      raid,
      agentRuns: {
        laneCounts: { processing: 1, 'no-run': 0, decision: 0, stalled: 1, failed: 2, completed: 0 },
        totalCount: 4,
        isIncomplete: false,
      },
    })

    expect(problems.map((problem) => [problem.kind, problem.tab])).toEqual([
      ['delay', 'plan'],
      ['budget', 'budget'],
      ['update', 'overview'],
      ['overdue', 'plan'],
      ['blocked', 'plan'],
      ['risk', 'records'],
      ['decision', 'records'],
      ['agent', 'factory'],
    ])
    expect(problems.filter(isProjectOverviewThresholdProblem).map((problem) => problem.kind)).toEqual(['delay', 'budget', 'update'])
    expect(problems.find((problem) => problem.kind === 'risk')).toMatchObject({ count: 1, severity: 'high' })
  })

  test('finds nothing below the thresholds and without trouble', () => {
    expect(listProjectOverviewProblems({
      maxDelayDays: 2,
      budgetPercent: 89,
      updateState: 'current',
      workItems: { ...workItems, overdueCount: 0, blockedCount: 0 },
    })).toEqual([])
  })

  test('counts every severe open risk, not only those within the display limit', () => {
    const problems = listProjectOverviewProblems({ raid: { ...raid, severeOpenCount: 5, hiddenAttentionCount: 3 } })

    expect(problems.find((problem) => problem.kind === 'risk')).toMatchObject({ count: 5, severity: 'high' })
  })

  test('does not count a Project with no update yet, like the Project list', () => {
    expect(listProjectOverviewProblems({ updateState: 'missing' })).toEqual([])
  })
})

describe('selectProjectOverviewActivity', () => {
  test('lists in-progress Work Items of the Team, most recently changed first, within the limit', () => {
    const started: CanonicalWorkItem[] = [0, 1, 2].map((index) => ({
      ...referoTaskFixtures[0],
      id: `started-${index}`,
      statusCategory: 'started',
      updatedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    }))
    const otherTeam: CanonicalWorkItem = { ...started[2], id: 'other-team', teamId: 'design-team' }
    const done: CanonicalWorkItem = { ...started[2], id: 'done', statusCategory: 'completed' }

    const activity = selectProjectOverviewActivity([...started, otherTeam, done], started[0].teamId, 2)

    expect(activity.items.map((item) => item.id)).toEqual(['started-2', 'started-1'])
    expect(activity.hiddenCount).toBe(1)
  })
})

describe('draftProjectOverviewUpdate', () => {
  const phrases = createProjectOverviewDraftPhrases(createTranslator('en'))

  test('drafts every field from the records and proposes health and risk', () => {
    const problems = listProjectOverviewProblems({ maxDelayDays: 5, workItems, raid })
    const draft = draftProjectOverviewUpdate({ phrases, problems, raid, schedule, workItems })

    expect(draft).toMatchObject({
      health: 'off-track',
      risk: 'high',
      summary: [
        '4 of 10 Work Items are done (40%).',
        'In progress: 3.',
        'Up to 5 days behind the baseline.',
        'Work Items past their due date: 2.',
      ].join('\n'),
      riskSummary: '- Vendor delay\n- Key person leave',
      decisionSummary: 'Change requests awaiting a decision: 1.\n- Move launch',
      helpNeeded: 'Help is needed to unblock the waiting Work Items (1).',
      nextAction: 'Working toward Beta (forecast 2026-12-20).',
    })
  })

  test('reports on track with no risk when nothing is wrong', () => {
    const draft = draftProjectOverviewUpdate({ phrases, problems: [], workItems: { ...workItems, overdueCount: 0, blockedCount: 0 } })

    expect(draft).toMatchObject({
      health: 'on-track',
      risk: 'none',
      riskSummary: 'No open risks or issues.',
      decisionSummary: 'No decisions this time.',
      helpNeeded: '',
      nextAction: '',
    })
  })

  test('keeps an overdue update from turning the health to at risk on its own', () => {
    const problems = listProjectOverviewProblems({ updateState: 'stale' })
    expect(draftProjectOverviewUpdate({ phrases, problems }).health).toBe('on-track')
  })

  test('proposes unknown health instead of on track when a source was read only in part', () => {
    expect(draftProjectOverviewUpdate({ phrases, problems: [], isIncomplete: true }).health).toBe('unknown')
    const problems = listProjectOverviewProblems({ workItems })
    expect(draftProjectOverviewUpdate({ phrases, problems, isIncomplete: true }).health).toBe('at-risk')
  })
})
