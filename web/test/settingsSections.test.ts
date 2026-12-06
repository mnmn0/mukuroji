import { describe, expect, test } from 'bun:test'
import {
  settingsPanelAnchorId,
  settingsPanelPath,
  settingsSectionAnchorId,
} from '../src/workspace/model/settingsSections'

describe('settingsPanelPath', () => {
  test('links a panel on the one settings page by its fragment', () => {
    expect(settingsPanelPath('members')).toBe('/settings#settings-members')
    expect(settingsPanelAnchorId('profile')).toBe('settings-profile')
  })

  test('gives group headings IDs that cannot collide with panel IDs', () => {
    expect(settingsSectionAnchorId('team')).toBe('settings-group-team')
  })
})
