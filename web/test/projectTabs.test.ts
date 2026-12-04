import { describe, expect, test } from 'bun:test'
import type { ProjectDirectoryTeam } from '../src/projects/api'
import { matchPath } from 'react-router'
import { findProjectTab, resolveProjectTabsTarget } from '../src/projects/model/projectTabs'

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
    expect(resolveProjectTabsTarget(teams, 'refero', '')?.team.id).toBe('core')
    expect(resolveProjectTabsTarget(teams, 'shared', '')).toBeUndefined()
  })

  test('resolves nothing for a Project several Teams list, or a Team that does not list it', () => {
    expect(resolveProjectTabsTarget(teams, 'shared', undefined)).toBeUndefined()
    expect(resolveProjectTabsTarget(teams, 'refero', 'design')).toBeUndefined()
  })
})

describe('findProjectTab', () => {
  test('finds the tab of a matched Project route, with or without a trailing slash', () => {
    for (const pathname of ['/projects/refero/plan', '/projects/refero/plan/']) {
      expect(findProjectTab(matchPath('/projects/:projectId/:tab', pathname)?.params.tab)?.slug).toBe('plan')
    }
    expect(findProjectTab('issues')).toBeUndefined()
    expect(findProjectTab(undefined)).toBeUndefined()
  })
})
