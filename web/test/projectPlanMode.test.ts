import { describe, expect, test } from 'bun:test'
import {
  createProjectPlanWorkItemTarget,
  opensProjectPlanWorkItem,
  withProjectPlanTeam,
} from '../src/projects/model/projectPlanMode'

describe('Project plan tab URL', () => {
  test('tells a URL that opens a Work Item or the create form from the plan', () => {
    expect(opensProjectPlanWorkItem('?teamId=core-team&issueId=build')).toBe(true)
    expect(opensProjectPlanWorkItem('?teamId=core-team&create=1')).toBe(true)
    expect(opensProjectPlanWorkItem('?teamId=core-team&layout=calendar')).toBe(false)
  })

  test('sends a Work Item, with its comment, and the create form to the owning Team', () => {
    expect(createProjectPlanWorkItemTarget('?teamId=core-team&issueId=build&commentId=c1&rootCommentId=r1', 'refero', 'core-team'))
      .toBe('/teams/core-team/issues?issueId=build&commentId=c1&rootCommentId=r1')
    expect(createProjectPlanWorkItemTarget('?teamId=core-team&issueId=build&contextItemId=ctx-1&mode=list', 'refero', 'core-team'))
      .toBe('/teams/core-team/issues?issueId=build&contextItemId=ctx-1')
    expect(createProjectPlanWorkItemTarget('?teamId=core-team&create=1', 'refero', 'core-team'))
      .toBe('/teams/core-team/issues?create=1&projectId=refero')
  })

  test('names the shown Team and keeps the other parameters', () => {
    const params = new URLSearchParams(withProjectPlanTeam('?layout=calendar', 'core-team'))
    expect(params.get('teamId')).toBe('core-team')
    expect(params.get('layout')).toBe('calendar')
  })
})
