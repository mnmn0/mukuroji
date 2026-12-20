import { describe, expect, test } from 'bun:test'
import { shouldKeepHeldCurrentUser } from '../src/auth/queries/useCurrentUser'

describe('shouldKeepHeldCurrentUser', () => {
  test('keeps the last user while a refreshed token of the same account is read', () => {
    expect(shouldKeepHeldCurrentUser({ data: undefined, error: undefined, heldSubject: 'sub-1', subject: 'sub-1' })).toBe(true)
  })

  test('drops it for another account, an error, a token without a subject, or once data arrives', () => {
    expect(shouldKeepHeldCurrentUser({ data: undefined, error: undefined, heldSubject: 'sub-1', subject: 'sub-2' })).toBe(false)
    expect(shouldKeepHeldCurrentUser({ data: undefined, error: new Error('401'), heldSubject: 'sub-1', subject: 'sub-1' })).toBe(false)
    expect(shouldKeepHeldCurrentUser({ data: undefined, error: undefined, heldSubject: undefined, subject: undefined })).toBe(false)
    expect(shouldKeepHeldCurrentUser({ data: { username: 'u' }, error: undefined, heldSubject: 'sub-1', subject: 'sub-1' })).toBe(false)
  })
})
