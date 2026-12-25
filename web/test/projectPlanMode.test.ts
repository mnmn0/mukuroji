import { describe, expect, test } from 'bun:test'
import {
  keepProjectPlanListView,
  namesProjectPlanList,
  opensProjectPlanList,
  showsProjectPlanList,
  withProjectPlanTeam,
} from '../src/projects/model/projectPlanMode'

/** Two Teams that both own `shared-launch`, and one that alone owns `refero`. */
const teams = [
  { id: 'core-team', projects: [{ id: 'refero' }, { id: 'shared-launch' }] },
  { id: 'design-team', projects: [{ id: 'shared-launch' }] },
]

describe('Project plan tab view in the URL', () => {
  test('tells a URL that names list mode from one that only opens a Work Item', () => {
    expect(namesProjectPlanList('?teamId=core-team&mode=list')).toBe(true)
    expect(namesProjectPlanList('?teamId=core-team&create=1')).toBe(false)
    expect(opensProjectPlanList('?teamId=core-team&create=1')).toBe(true)
    expect(opensProjectPlanList('?teamId=core-team')).toBe(false)
  })

  test('shows the list for a Project with several owners only while no owner is named', () => {
    expect(showsProjectPlanList({ pathname: '/projects/shared-launch/plan', search: '' }, teams)).toBe(true)
    expect(showsProjectPlanList({ pathname: '/projects/shared-launch/plan', search: '?teamId=design-team' }, teams)).toBe(false)
    expect(showsProjectPlanList({ pathname: '/projects/refero/plan', search: '' }, teams)).toBe(false)
    expect(showsProjectPlanList({ pathname: '/projects/refero/plan', search: '?create=1' }, teams)).toBe(true)
    expect(showsProjectPlanList({ pathname: '/projects/shared-launch/overview', search: '' }, teams)).toBe(false)
  })

  test('keeps list mode in the queries the list writes on a plan tab only', () => {
    const next = keepProjectPlanListView('/projects/refero/plan', new URLSearchParams('teamId=core-team&issueId=build'))
    expect(next.get('mode')).toBe('list')
    expect(next.get('teamId')).toBe('core-team')
    expect(next.get('issueId')).toBe('build')
    expect(keepProjectPlanListView('/teams/core-team/issues', new URLSearchParams('issueId=build')).has('mode')).toBe(false)
  })

  test('names the shown Team and keeps the other parameters', () => {
    const params = new URLSearchParams(withProjectPlanTeam('?layout=calendar', 'core-team'))
    expect(params.get('teamId')).toBe('core-team')
    expect(params.get('layout')).toBe('calendar')
  })
})
