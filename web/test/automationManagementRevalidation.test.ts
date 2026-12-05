import { describe, expect, test } from 'bun:test'
import { deadLetterAutomationExecutionFixture } from '../src/automation/fixtures'
import { isWorkItemConfigurationKey } from '../src/work-items/queries/useWorkItemConfigurations'
import {
  isAutomationManagementKey,
  mergeOlderAutomationExecutions,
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

describe('isWorkItemConfigurationKey', () => {
  test('matches every configuration query so a workflow template application refreshes the editor and Agent settings', () => {
    expect(isWorkItemConfigurationKey(['work-item-configuration-settings', 'token', 'workspace', ''])).toBe(true)
    expect(isWorkItemConfigurationKey(['work-item-configuration', 'token', 'team-a'])).toBe(true)
    expect(isWorkItemConfigurationKey(['agent-settings-work-item-configurations', 'token', 'team-a'])).toBe(true)
    expect(isWorkItemConfigurationKey(['automation-management', 'token'])).toBe(false)
  })
})

describe('mergeOlderAutomationExecutions', () => {
  const first = { ...deadLetterAutomationExecutionFixture, id: 'run-1' }
  const older = { ...deadLetterAutomationExecutionFixture, id: 'run-2' }

  test('shows older runs after the first page from the cache', () => {
    expect(mergeOlderAutomationExecutions([first], [older]).map((execution) => execution.id)).toEqual(['run-1', 'run-2'])
  })

  test('keeps the refreshed first-page version of a run that is on both lists', () => {
    const refreshed = { ...first }
    const merged = mergeOlderAutomationExecutions([refreshed], [first, older])
    expect(merged[0]).toBe(refreshed)
    expect(merged).toHaveLength(2)
  })
})
