import { describe, expect, test } from 'bun:test'
import type { AgentRunOutcome, AgentRunReport, AgentRunReportKind } from '@mukuroji/contracts'
import {
  calculateFactoryAnalytics,
  classifyAgentRunOutcomes,
  selectLatestVerifiedPullRequests,
  summarizePullRequestLeadTimes,
} from './domain/agent-run-analytics'
import { createActiveAgentRun, finishAgentRun, readStartAgentRunRequest, type StoredAgentRun } from './domain/agent-run'

const hourMs = 3_600_000
const end = Date.parse('2026-11-01T00:00:00.000Z')
const period = { from: end - 24 * hourMs, to: end }

/**
 * Creates a finished run of one Work Item.
 *
 * @param workItemId - Work Item ID.
 * @param startHoursAgo - Start time in hours before the period end.
 * @param finishHoursAgo - Finish time in hours before the period end.
 * @param outcome - Outcome.
 * @param reportCount - Number of saved reports.
 * @returns Finished run.
 */
function finishedRun(workItemId: string, startHoursAgo: number, finishHoursAgo: number, outcome: AgentRunOutcome, reportCount = 0): StoredAgentRun {
  const run = createActiveAgentRun({
    directoryId: 'workspace',
    teamId: 'team',
    workItemId,
    workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
    assigneeUserId: 'member',
    start: readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop' }),
    credentialId: 'key',
    startRevision: 2,
    leaseMinutes: 30,
    now: new Date(end - startHoursAgo * hourMs),
  })
  return { ...finishAgentRun(run, outcome, 'agent', new Date(end - finishHoursAgo * hourMs)), reportCount }
}

/**
 * Creates a report of a run.
 *
 * @param run - Run.
 * @param sequence - Position within the run.
 * @param kind - Report kind.
 * @param hoursAgo - Report time in hours before the period end.
 * @returns Report.
 */
function report(run: StoredAgentRun, sequence: number, kind: AgentRunReportKind, hoursAgo: number): AgentRunReport {
  return {
    schemaVersion: 1, runId: run.runId, teamId: 'team', workItemId: run.workItemId, sequence, kind,
    commentId: `cmt_${sequence}`, verifications: [], artifacts: [], createdAt: new Date(end - hoursAgo * hourMs).toISOString(),
  }
}

describe('calculateFactoryAnalytics', () => {
  test('returns empty rates and stations without runs', () => {
    expect(calculateFactoryAnalytics({ ...period, histories: [] })).toEqual({
      finishedRuns: 0,
      outcomes: { completed: 0, paused: 0, failed: 0, released: 0, superseded: 0 },
      successRate: null,
      reworkRuns: 0,
      reworkRate: null,
      interventions: 0,
      stageLeadTimes: [
        { stage: 'build', medianHours: null, sampleSize: 0 },
        { stage: 'verify', medianHours: null, sampleSize: 0 },
        { stage: 'artifact', medianHours: null, sampleSize: 0 },
        { stage: 'decision', medianHours: null, sampleSize: 0 },
      ],
      runtimes: [],
      historyHasMore: false,
    })
  })

  test('counts decisions from blocker reports and resumed pauses, and leaves an open pause out', () => {
    const blocked = finishedRun('task-1', 10, 4, 'completed', 2)
    const paused = finishedRun('task-2', 10, 9, 'paused')
    const waiting = finishedRun('task-3', 6, 5, 'paused')
    const result = calculateFactoryAnalytics({
      ...period,
      histories: [
        { runs: [blocked], runsComplete: true, reports: [report(blocked, 2, 'progress', 6), report(blocked, 1, 'blocker', 8)] },
        // The run after a pause can still be active; only its start matters.
        { runs: [paused, { ...finishedRun('task-2', 6, 1, 'completed'), state: 'active' }], runsComplete: true, reports: [] },
        { runs: [waiting], runsComplete: true, reports: [] },
      ],
    })
    // build: 2h + 2h for the blocked run, 1h for each paused run. decision: 2h blocked, 3h until the resume.
    expect(result.stageLeadTimes).toEqual([
      { stage: 'build', medianHours: 1, sampleSize: 3 },
      { stage: 'verify', medianHours: null, sampleSize: 0 },
      { stage: 'artifact', medianHours: null, sampleSize: 0 },
      { stage: 'decision', medianHours: 2.5, sampleSize: 2 },
    ])
    expect(result).toMatchObject({ finishedRuns: 3, successRate: 100, historyHasMore: false })
  })

  test('counts runs after a completion as rework and says when a run history was cut', () => {
    const done = finishedRun('task-1', 20, 19, 'completed')
    const again = finishedRun('task-1', 18, 17, 'superseded')
    const partial = finishedRun('task-2', 5, 4, 'failed', 2)
    const result = calculateFactoryAnalytics({
      ...period,
      histories: [
        { runs: [again, done], runsComplete: true, reports: [] },
        // The previous run and one report of this run were not read.
        { runs: [partial], runsComplete: false, reports: [report(partial, 2, 'verification', 4.5)] },
      ],
    })
    expect(result).toMatchObject({
      finishedRuns: 3,
      outcomes: { completed: 1, failed: 1, superseded: 1 },
      successRate: 33.3,
      reworkRuns: 1,
      reworkRate: 33.3,
      interventions: 1,
      historyHasMore: true,
    })
    expect(result.stageLeadTimes[0]).toEqual({ stage: 'build', medianHours: 1, sampleSize: 2 })
  })

  test('says when a cut run history may hold older runs that finished in the period', () => {
    const recent = finishedRun('task-1', 3, 2, 'completed')
    const older = finishedRun('task-1', 6, 5, 'completed')
    const result = calculateFactoryAnalytics({ ...period, histories: [{ runs: [recent, older], runsComplete: false, reports: [] }] })
    // The previous run of `recent` was read, but runs before `older` were not.
    expect(result).toMatchObject({ finishedRuns: 2, reworkRuns: 1, historyHasMore: true })
    const beforePeriod = finishedRun('task-1', 30, 29, 'completed')
    const complete = calculateFactoryAnalytics({ ...period, histories: [{ runs: [recent, beforePeriod], runsComplete: false, reports: [] }] })
    expect(complete).toMatchObject({ finishedRuns: 1, reworkRuns: 1, historyHasMore: false })
  })

  test('counts only runs that finished inside the period', () => {
    const before = finishedRun('task-1', 30, 25, 'completed')
    const after = finishedRun('task-2', 1, -1, 'completed')
    const result = calculateFactoryAnalytics({
      ...period,
      histories: [{ runs: [before], runsComplete: true, reports: [] }, { runs: [after], runsComplete: true, reports: [] }],
    })
    expect(result.finishedRuns).toBe(0)
  })
})

describe('pull request lead times', () => {
  test('takes the median of each interval that ends in the period', () => {
    const at = (hoursAgo: number) => new Date(end - hoursAgo * hourMs).toISOString()
    const lead = summarizePullRequestLeadTimes([
      { state: 'merged', draft: false, headSha: 'a', checks: 'success', review: 'approved', createdAt: at(20), firstReviewedAt: at(18), approvedAt: at(10), mergedAt: at(9) },
      { state: 'merged', draft: false, headSha: 'b', checks: 'success', review: 'approved', createdAt: at(30), firstReviewedAt: at(22), approvedAt: at(21), mergedAt: at(1) },
      // Reviewed before the period and still open: only its review wait is outside, so nothing counts.
      { state: 'open', draft: false, headSha: 'c', checks: 'pending', review: 'none', createdAt: at(50), firstReviewedAt: at(40) },
    ], period.from, period.to)
    expect(lead).toEqual([
      { interval: 'review-wait', medianHours: 5, sampleSize: 2 },
      { interval: 'review', medianHours: 4.5, sampleSize: 2 },
      { interval: 'merge-wait', medianHours: 10.5, sampleSize: 2 },
      { interval: 'total', medianHours: 20, sampleSize: 2 },
    ])
  })

  test('keeps the state checked last when several Work Items name one pull request', () => {
    const base = { url: 'https://github.com/acme/app/pull/7', provider: 'github' as const, repository: 'acme/app', number: 7, verification: 'verified' as const }
    const open = { state: 'open' as const, draft: false, headSha: 'a', checks: 'pending' as const, review: 'none' as const }
    const merged = { ...open, state: 'merged' as const, mergedAt: '2026-01-02T00:00:00.000Z' }
    const picked = selectLatestVerifiedPullRequests([
      { ...base, pullRequest: merged, checkedAt: '2026-01-03T00:00:00.000Z' },
      { ...base, pullRequest: open, checkedAt: '2026-01-01T00:00:00.000Z' },
      { ...base, verification: 'unverified', checkedAt: '2026-01-04T00:00:00.000Z' },
    ])
    expect(picked).toEqual([merged])
  })

    test('reports null medians without pull requests', () => {
    expect(summarizePullRequestLeadTimes([], period.from, period.to).every((entry) => entry.medianHours === null && entry.sampleSize === 0)).toBe(true)
  })
})

describe('classifyAgentRunOutcomes', () => {
  test('marks rework after a failed or completed run and autonomy for completed runs that asked no one', () => {
    const failed = finishedRun('task-1', 20, 19, 'failed')
    const retried = finishedRun('task-1', 18, 17, 'completed', 1)
    const reopened = finishedRun('task-1', 16, 15, 'completed', 2)
    const resumed = { ...finishedRun('task-1', 14, 13, 'completed'), resumedFromRunId: reopened.runId }
    const released = finishedRun('task-1', 12, 11, 'released')
    const result = classifyAgentRunOutcomes({
      runs: [released, resumed, reopened, retried, failed],
      runsComplete: true,
      reports: [report(retried, 1, 'progress', 17.5), report(reopened, 1, 'progress', 15.8), report(reopened, 2, 'handoff', 15.5)],
    })
    expect(Object.fromEntries(result)).toEqual({
      [failed.runId]: { rework: false, autonomous: false },
      [retried.runId]: { rework: true, autonomous: true },
      // A handoff asked a person to take over.
      [reopened.runId]: { rework: true, autonomous: false },
      // A resume continues work a person handed back.
      [resumed.runId]: { rework: true, autonomous: false },
      [released.runId]: { rework: true, autonomous: false },
    })
  })

  test('leaves rework of the oldest run read and autonomy of a run with unread reports unknown', () => {
    const run = finishedRun('task-1', 10, 9, 'completed', 3)
    const result = classifyAgentRunOutcomes({ runs: [run], runsComplete: false, reports: [report(run, 3, 'progress', 9.5)] })
    expect(result.get(run.runId)).toEqual({})
  })

  test('skips active runs', () => {
    const active: StoredAgentRun = { ...finishedRun('task-1', 10, 9, 'completed'), state: 'active' }
    expect(classifyAgentRunOutcomes({ runs: [active], runsComplete: true, reports: [] }).size).toBe(0)
  })
})
