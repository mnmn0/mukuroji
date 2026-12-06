import { describe, expect, test } from 'bun:test'
import { parseOwnerStrategy } from '../src/triage/model/configurationDraft'

describe('triage owner strategy', () => {
  test('rejects malformed non-empty owner strategies instead of treating them as unowned', () => {
    expect(parseOwnerStrategy('fixed')).toBeUndefined()
    expect(parseOwnerStrategy('unowned')).toEqual({ type: 'unowned' })
    expect(parseOwnerStrategy('fixed:user@example.com')).toEqual({
      ownerUserId: 'user@example.com',
      type: 'fixed',
    })
  })
})
