import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectMember } from '../src/projects/api'
import {
  findNextProjectMemberAccessChange,
  findSoleProjectManager,
  resolveProjectMemberAccessEnd,
  resolveProjectMemberLastAccessDay,
  waitUntilProjectMemberAccessChange,
} from '../src/projects/model/projectMemberNotices'
import { ProjectPermissionsPanel } from '../src/projects/ui/ProjectPermissionsPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

const now = new Date('2026-12-03T00:00:00.000Z')

/**
 * Builds a Project member for the tests.
 *
 * @param overrides - Fields that differ from an active member.
 * @returns The member.
 */
function member(overrides: Partial<ProjectMember> & Pick<ProjectMember, 'id'>): ProjectMember {
  return {
    email: overrides.id,
    role: 'member',
    updatedAt: '2026-11-01T00:00:00.000Z',
    workspaceStatus: 'active',
    ...overrides,
  }
}

describe('Project member notices', () => {
  test('finds the only manager and nobody when there are none or several', () => {
    const sole = member({ id: 'sato@example.com', role: 'manager' })
    expect(findSoleProjectManager([sole, member({ id: 'suzuki@example.com' })])).toBe(sole)
    expect(findSoleProjectManager([member({ id: 'suzuki@example.com' })])).toBeUndefined()
    expect(findSoleProjectManager([sole, member({ id: 'tanaka@example.com', role: 'manager' })])).toBeUndefined()
  })

  test('warns two weeks before access ends', () => {
    expect(resolveProjectMemberAccessEnd(member({ id: 'a' }), now)).toBeUndefined()
    expect(resolveProjectMemberAccessEnd(member({ id: 'a', accessExpiresAt: '2026-12-31T00:00:00.000Z' }), now)?.kind).toBe('scheduled')
    expect(resolveProjectMemberAccessEnd(member({ id: 'a', accessExpiresAt: '2026-12-17T00:00:00.000Z' }), now)?.kind).toBe('soon')
    expect(resolveProjectMemberAccessEnd(member({ id: 'a', accessExpiresAt: '2026-12-01T00:00:00.000Z' }), now)?.kind).toBe('ended')
    expect(resolveProjectMemberAccessEnd(member({ id: 'a', accessExpiresAt: 'soon' }), now)).toBeUndefined()
  })

  test('shows the sole manager warning and the guest access end on the members tab', () => {
    const html = renderToStaticMarkup(
      <ProjectPermissionsPanel
        canManageMembers={false}
        isSystemAdmin={false}
        locale="ja"
        members={[
          member({ id: 'sato@example.com', name: '佐藤 花子', role: 'manager' }),
          member({ id: 'partner@example.net', role: 'viewer', workspaceRole: 'guest', accessExpiresAt: '2026-12-10T00:00:00.000Z' }),
        ]}
        now={now}
        projectId="refero"
        projectName="Refero"
        t={createTranslator('ja')}
        userQuery=""
        users={[]}
      />,
    )
    expect(html).toContain('マネージャーは 佐藤 花子 の 1 人だけです。')
    expect(html).toContain('ゲスト')
    expect(html).toContain('まで利用可')
  })

  test('finds when an access badge changes next: the warning start, then the end', () => {
    expect(findNextProjectMemberAccessChange([member({ id: 'a' })], now)).toBeUndefined()
    // Ends in 20 days: the warning starts in 6 days.
    expect(findNextProjectMemberAccessChange([
      member({ id: 'a', accessExpiresAt: '2026-12-23T00:00:00.000Z' }),
      member({ id: 'b', accessExpiresAt: '2026-12-01T00:00:00.000Z' }),
    ], now)).toBe(Date.parse('2026-12-09T00:00:00.000Z'))
    // Already warning: the next change is the end itself.
    expect(findNextProjectMemberAccessChange([member({ id: 'a', accessExpiresAt: '2026-12-10T00:00:00.000Z' })], now))
      .toBe(Date.parse('2026-12-10T00:00:00.000Z'))
  })

  test('waits for a change further away than one timer in several steps, then reports it once', () => {
    let clock = 0
    const pending = new Map<number, { at: number; callback: () => void }>()
    let nextHandle = 1
    let reached = 0
    const maxDelay = 2_147_483_647
    // The warning starts 26 days ahead, longer than one timer can wait (about 24.8 days).
    const target = 26 * 24 * 60 * 60 * 1000
    waitUntilProjectMemberAccessChange(target, () => { reached += 1 }, {
      now: () => clock,
      setTimeout: (callback, delayMs) => {
        expect(delayMs).toBeLessThanOrEqual(maxDelay)
        const handle = nextHandle++
        pending.set(handle, { at: clock + delayMs, callback })
        return handle
      },
      clearTimeout: (handle) => { pending.delete(handle) },
    })
    let steps = 0
    while (pending.size > 0) {
      const [handle, timer] = [...pending.entries()][0]
      pending.delete(handle)
      clock = timer.at
      timer.callback()
      steps += 1
    }
    expect(steps).toBe(2)
    expect(clock).toBe(target)
    expect(reached).toBe(1)
  })

  test('moves a badge from scheduled to the warning, then to ended, as the clock waits for each change', () => {
    const start = Date.parse('2026-12-03T00:00:00.000Z')
    // Access ends 40 days ahead: the warning starts in 26 days, longer than one timer can wait.
    const members = [member({ id: 'guest', accessExpiresAt: '2027-01-12T00:00:00.000Z' })]
    let clock = start
    const pending: { at: number; callback: () => void }[] = []
    const timers = {
      now: () => clock,
      setTimeout: (callback: () => void, delayMs: number) => {
        pending.push({ at: clock + delayMs, callback })
        return pending.length
      },
      clearTimeout: () => {},
    }
    /** Badge kinds seen at each render. */
    const kinds: string[] = []
    /** Mirrors the panel: records the badge kind, then waits for the next change. */
    const render = () => {
      const nowDate = new Date(clock)
      kinds.push(resolveProjectMemberAccessEnd(members[0], nowDate)?.kind ?? 'none')
      const next = findNextProjectMemberAccessChange(members, nowDate)
      if (next !== undefined) waitUntilProjectMemberAccessChange(next, render, timers)
    }
    render()
    while (pending.length > 0) {
      const timer = pending.shift()
      if (!timer) break
      clock = timer.at
      timer.callback()
    }
    expect(kinds).toEqual(['scheduled', 'soon', 'ended'])
    expect(clock).toBe(Date.parse('2027-01-12T00:00:00.000Z'))
  })

  test('stops waiting when cancelled', () => {
    const cleared: number[] = []
    const stop = waitUntilProjectMemberAccessChange(1_000, () => { throw new Error('should not be reached') }, {
      now: () => 0,
      setTimeout: () => 7,
      clearTimeout: (handle) => { cleared.push(handle) },
    })
    stop()
    expect(cleared).toEqual([7])
  })

  test('shows the last usable day, not the day access ends', () => {
    const end = new Date(2026, 11, 11)
    const lastDay = resolveProjectMemberLastAccessDay(end.toISOString())
    expect([lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate()]).toEqual([2026, 11, 10])
    const html = renderToStaticMarkup(
      <ProjectPermissionsPanel
        locale="ja"
        members={[member({ id: 'partner@example.net', workspaceRole: 'guest', accessExpiresAt: end.toISOString() })]}
        now={new Date(2026, 11, 1)}
        projectId="refero"
        projectName="Refero"
        t={createTranslator('ja')}
        userQuery=""
        users={[]}
      />,
    )
    expect(html).toContain(`${new Date(2026, 11, 10).toLocaleDateString('ja')} まで利用可`)
  })

  test('shows a deactivated member as stopped, never as usable until a date', () => {
    const html = renderToStaticMarkup(
      <ProjectPermissionsPanel
        locale="ja"
        members={[member({ id: 'partner@example.net', workspaceStatus: 'deactivated', accessExpiresAt: '2026-12-31T00:00:00.000Z' })]}
        now={now}
        projectId="refero"
        projectName="Refero"
        t={createTranslator('ja')}
        userQuery=""
        users={[]}
      />,
    )
    expect(html).toContain('利用停止')
    expect(html).not.toContain('まで利用可')
  })

  test('keeps the members and offers a reload when reloading them failed', () => {
    const html = renderToStaticMarkup(
      <ProjectPermissionsPanel
        locale="ja"
        members={[member({ id: 'sato@example.com', name: '佐藤 花子' })]}
        now={now}
        projectId="refero"
        projectName="Refero"
        reloadErrorMessage="メンバーの最新の状態を読み込めませんでした。"
        t={createTranslator('ja')}
        userQuery=""
        users={[]}
        onRetryLoad={() => undefined}
      />,
    )
    expect(html).toContain('permissions-reload-error')
    expect(html).toContain('再読み込み')
    expect(html).toContain('佐藤 花子')
  })
})
