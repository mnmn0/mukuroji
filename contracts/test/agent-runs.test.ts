import { describe, expect, test } from 'bun:test'
import { classifyAgentRunStopReason, type FactoryBoardReportSummary } from '../src/agent-runs'

/**
 * Creates the parts of a last report the stop reason reads.
 *
 * @param kind - Report kind.
 * @param failed - Number of failed verification commands.
 * @returns Report summary.
 */
function report(kind: FactoryBoardReportSummary['kind'], failed = 0): Pick<FactoryBoardReportSummary, 'kind' | 'verificationCounts'> {
  return { kind, verificationCounts: { passed: 2, failed, skipped: 0 } }
}

describe('classifyAgentRunStopReason', () => {
  test('gives no reason for a completed run, whatever its last report says', () => {
    expect(classifyAgentRunStopReason('completed')).toBeUndefined()
    expect(classifyAgentRunStopReason('completed', report('blocker'))).toBeUndefined()
  })

  test('names a release by a person and a takeover after an expired lease from the outcome alone', () => {
    expect(classifyAgentRunStopReason('released', report('verification', 1))).toBe('released')
    expect(classifyAgentRunStopReason('superseded')).toBe('stalled')
    expect(classifyAgentRunStopReason('superseded', report('blocker'))).toBe('stalled')
  })

  test('says a run waits on a person when it paused or its last report asked one', () => {
    expect(classifyAgentRunStopReason('paused')).toBe('waiting-on-person')
    expect(classifyAgentRunStopReason('paused', report('verification', 1))).toBe('waiting-on-person')
    expect(classifyAgentRunStopReason('failed', report('blocker'))).toBe('waiting-on-person')
    expect(classifyAgentRunStopReason('failed', report('handoff'))).toBe('waiting-on-person')
  })

  test('tells a failed verification, a run without reports, and everything else apart', () => {
    expect(classifyAgentRunStopReason('failed', report('verification', 1))).toBe('verification-failed')
    expect(classifyAgentRunStopReason('failed', report('verification'))).toBe('other')
    expect(classifyAgentRunStopReason('failed')).toBe('no-report')
    expect(classifyAgentRunStopReason('failed', report('progress'))).toBe('other')
    expect(classifyAgentRunStopReason('failed', report('artifact'))).toBe('other')
  })
})
