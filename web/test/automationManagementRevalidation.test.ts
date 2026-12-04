import { describe, expect, test } from 'bun:test'
import { deadLetterAutomationExecutionFixture } from '../src/automation/fixtures'
import {
  appendOwnedAutomationExecutions,
  isAutomationManagementKey,
  type TeamAwareAutomationManagementData,
} from '../src/automation/queries/useAutomationManagement'

describe('isAutomationManagementKey', () => {
  test('matches the Workspace and Team views so one change refreshes both', () => {
    expect(isAutomationManagementKey(['automation-management', 'token', true, 'team-a', ''])).toBe(true)
    expect(isAutomationManagementKey(['automation-management', 'token', false, 'team-a', 'team-a'])).toBe(true)
  })

  test('leaves other caches alone', () => {
    expect(isAutomationManagementKey(['workspace-access', 'token'])).toBe(false)
    expect(isAutomationManagementKey('automation-management')).toBe(false)
  })
})

describe('appendOwnedAutomationExecutions', () => {
  const first = { ...deadLetterAutomationExecutionFixture, id: 'run-1' }
  const older = { ...deadLetterAutomationExecutionFixture, id: 'run-2' }

  /**
   * Builds Team management data whose definitions are named by `label`.
   *
   * @param label - Marker stored as the only workflow target, to tell snapshots apart.
   * @param cursor - Continuation cursor of the history.
   * @returns Management data with one loaded run.
   */
  function data(label: string, cursor: string | undefined): TeamAwareAutomationManagementData {
    return {
      rules: [],
      webhooks: [],
      templates: [],
      recurringWork: [],
      executions: [first],
      workflowTargets: [],
      statusOptions: [{ id: label, label }],
      customFieldOptions: [],
      ...(cursor ? { executionsNextCursor: cursor } : {}),
    }
  }

  test('adds older runs to the current cache value and keeps definitions refreshed meanwhile', () => {
    const appended = appendOwnedAutomationExecutions(
      data('refreshed', 'cursor-1'),
      'cursor-1',
      { executions: [first, older], nextCursor: 'cursor-2' },
    )
    expect(appended.executions.map((execution) => execution.id)).toEqual(['run-1', 'run-2'])
    expect(appended.executionsNextCursor).toBe('cursor-2')
    expect(appended.statusOptions).toEqual([{ id: 'refreshed', label: 'refreshed' }])
  })

  test('drops the page when the history was reloaded while it was loading', () => {
    const current = data('reloaded', 'cursor-new')
    expect(appendOwnedAutomationExecutions(current, 'cursor-1', { executions: [older] })).toBe(current)
  })
})
