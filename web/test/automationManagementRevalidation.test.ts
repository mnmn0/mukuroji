import { describe, expect, test } from 'bun:test'
import { isAutomationManagementKey } from '../src/automation/queries/useAutomationManagement'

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
