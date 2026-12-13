import { describe, expect, test } from 'bun:test'
import { parseCreateProjectFromPrecedentRequest } from '../src/project-precedent'

describe('parseCreateProjectFromPrecedentRequest', () => {
  test('trims the name and description and drops repeated steps', () => {
    expect(parseCreateProjectFromPrecedentRequest({
      name: '  Billing again ',
      startDate: '2027-01-04',
      stepWorkItemIds: ['a', 'b', 'a'],
      description: ' Lessons ',
    })).toEqual({ name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: ['a', 'b'], description: 'Lessons' })
  })

  test('refuses a blank name, an impossible date, or no steps', () => {
    expect(() => parseCreateProjectFromPrecedentRequest({ name: ' ', startDate: '2027-01-04', stepWorkItemIds: ['a'] })).toThrow(TypeError)
    expect(() => parseCreateProjectFromPrecedentRequest({ name: 'A', startDate: '2027-02-30', stepWorkItemIds: ['a'] })).toThrow(TypeError)
    expect(() => parseCreateProjectFromPrecedentRequest({ name: 'A', startDate: '2027-01-04', stepWorkItemIds: [] })).toThrow(TypeError)
  })
})
