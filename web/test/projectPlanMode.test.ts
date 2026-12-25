import { describe, expect, test } from 'bun:test'
import { namesProjectPlanList, opensProjectPlanList, withProjectPlanListView } from '../src/projects/model/projectPlanMode'

describe('Project plan tab view in the URL', () => {
  test('tells a URL that names list mode from one that only opens a Work Item', () => {
    expect(namesProjectPlanList('?teamId=core-team&mode=list')).toBe(true)
    expect(namesProjectPlanList('?teamId=core-team&create=1')).toBe(false)
    expect(opensProjectPlanList('?teamId=core-team&create=1')).toBe(true)
    expect(opensProjectPlanList('?teamId=core-team')).toBe(false)
  })

  test('adds list mode and keeps the other parameters', () => {
    const search = withProjectPlanListView('?teamId=core-team&issueId=build')
    expect(search.startsWith('?')).toBe(true)
    const params = new URLSearchParams(search)
    expect(params.get('mode')).toBe('list')
    expect(params.get('teamId')).toBe('core-team')
    expect(params.get('issueId')).toBe('build')
    expect(namesProjectPlanList(search)).toBe(true)
  })
})
