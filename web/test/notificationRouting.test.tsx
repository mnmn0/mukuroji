import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { notificationPreferencesControllerFixture, notificationPreferencesFixture } from '../src/notifications/fixtures'
import {
  isCategoryChannelOn,
  resolveNotificationMutes,
  setCategoryChannel,
  setNotificationMuted,
} from '../src/notifications/model/routing'
import { chunkNotificationIds } from '../src/notifications/model/selection'
import { NotificationSettingsPanel } from '../src/notifications/ui/NotificationSettingsPanel'

describe('notification routing model', () => {
  test('keeps only channels turned off and drops a category left with none', () => {
    const off = setCategoryChannel(undefined, 'info', 'slack', false)
    expect(off).toEqual({ info: { slack: false } })
    expect(isCategoryChannelOn(off, 'info', 'slack')).toBe(false)
    expect(isCategoryChannelOn(off, 'info', 'inApp')).toBe(true)
    expect(setCategoryChannel(off, 'info', 'slack', true)).toEqual({})
  })

  test('mutes and unmutes IDs as a sorted, unique list', () => {
    const mutes = resolveNotificationMutes(undefined)
    expect(mutes).toEqual({ projectKeys: [], teamIds: [], keepAction: true, keepDirect: true })
    const muted = setNotificationMuted(setNotificationMuted(mutes, 'projectKeys', 't#b', true), 'projectKeys', 't#a', true)
    expect(muted.projectKeys).toEqual(['t#a', 't#b'])
    expect(setNotificationMuted(muted, 'projectKeys', 't#b', false).projectKeys).toEqual(['t#a'])
    expect(mutes.projectKeys).toEqual([])
  })

  test('splits bulk IDs into server-sized chunks in order', () => {
    expect(chunkNotificationIds(['a', 'b', 'c', 'd', 'e'], 2)).toEqual([['a', 'b'], ['c', 'd'], ['e']])
    expect(chunkNotificationIds([], 50)).toEqual([])
  })
})

describe('notification routing settings', () => {
  test('shows category switches, disabling channels switched off, and lists Teams and Projects to mute', () => {
    const html = renderToStaticMarkup(<NotificationSettingsPanel
      controller={{
        ...notificationPreferencesControllerFixture,
        preferences: {
          ...notificationPreferencesFixture,
          channels: { inApp: true, email: false, push: false },
          categoryChannels: { info: { inApp: false } },
          mutes: { projectKeys: ['core#roadmap', 'other#roadmap', 'core#gone'], teamIds: [], keepAction: false, keepDirect: true },
        },
      }}
      locale="ja"
      muteTargets={[{ id: 'core', name: 'Core', projects: [{ id: 'roadmap', name: 'Roadmap' }] }]}
    />)
    const input = (testId: string) => {
      const match = html.match(new RegExp(`<input[^>]*data-testid="${testId}"[^>]*>`))?.[0]
      if (!match) throw new Error(`input not found: ${testId}`)
      return match
    }
    expect(input('notification-category-info-inApp')).not.toContain('checked')
    expect(input('notification-category-action-inApp')).toContain('checked')
    expect(input('notification-category-action-email')).toContain('disabled')
    expect(input('notification-mute-project-core-roadmap')).toContain('checked')
    expect(input('notification-mute-team-core')).not.toContain('checked')
    expect(input('notification-mutes-keepAction')).not.toContain('checked')
    expect(html).toContain('Core（Team 全体）')
    expect(html).toContain('core#gone のミュートを解除')
    // The same Project ID muted under another Team stays a separate mute.
    expect(html).toContain('other#roadmap のミュートを解除')
  })
})
