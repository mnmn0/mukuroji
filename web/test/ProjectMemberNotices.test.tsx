import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProjectMember } from '../src/projects/api'
import { findSoleProjectManager, resolveProjectMemberAccessEnd } from '../src/projects/model/projectMemberNotices'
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
})
