import { describe, expect, test } from 'bun:test'
import { createPlanReturnPath, preservePlanReturnScope, writePlanReturnScope } from '../src/features/plan/model/planReturnScope'

describe('plan return scope', () => {
  test('a Project\'s tasks are found again from the Work Item page', () => {
    const query = new URLSearchParams()
    writePlanReturnScope(query, new URLSearchParams('scope=project&projectId=roadmap&view=v'))
    expect(createPlanReturnPath('/teams/core/tasks', query)).toBe('/teams/core/tasks?scope=project&projectId=roadmap')
    expect(preservePlanReturnScope('/teams/core/issues?issueId=a', query))
      .toBe('/teams/core/issues?issueId=a&tasksScope=project&tasksProjectId=roadmap')
  })

  test('my tasks come back as my tasks and the Team needs nothing written', () => {
    const mine = new URLSearchParams()
    writePlanReturnScope(mine, new URLSearchParams('scope=mine'))
    expect(createPlanReturnPath('/teams/core/tasks', mine)).toBe('/teams/core/tasks?scope=mine')

    const team = new URLSearchParams()
    writePlanReturnScope(team, new URLSearchParams('view=v'))
    expect(team.toString()).toBe('')
    expect(createPlanReturnPath('/teams/core/tasks', team)).toBe('/teams/core/tasks')
  })
})
