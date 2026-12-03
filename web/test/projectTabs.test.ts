import { describe, expect, test } from 'bun:test'
import type { ProjectDirectoryTeam } from '../src/projects/api'
import { resolveProjectTabsTarget } from '../src/projects/model/projectTabs'

const teams: ProjectDirectoryTeam[] = [
  { id: 'core', name: 'Core', projects: [{ id: 'refero', name: 'Refero' }, { id: 'shared', name: 'Shared (Core)' }] },
  { id: 'design', name: 'Design', projects: [{ id: 'shared', name: 'Shared (Design)' }] },
]

describe('resolveProjectTabsTarget', () => {
  test('uses the Team the query names', () => {
    expect(resolveProjectTabsTarget(teams, 'shared', 'design')?.project.name).toBe('Shared (Design)')
  })

  test('falls back to the only Team that lists the Project when the query names none', () => {
    expect(resolveProjectTabsTarget(teams, 'refero', undefined)?.team.id).toBe('core')
  })

  test('resolves nothing for a Project several Teams list, or a Team that does not list it', () => {
    expect(resolveProjectTabsTarget(teams, 'shared', undefined)).toBeUndefined()
    expect(resolveProjectTabsTarget(teams, 'refero', 'design')).toBeUndefined()
  })
})
