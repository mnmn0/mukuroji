import { describe, expect, test } from 'bun:test'
import { discardSessionDrafts } from '../src/auth/sessionDrafts'
import {
  currentChecklistWorkItemSession,
  forgetUnlinkedWorkItem,
  rememberUnlinkedWorkItem,
  unlinkedWorkItems,
} from '../src/documents/mutations/checklistWorkItemCreateState'

describe('unlinked Work Items of Document elements', () => {
  test('an attempt that began before a sign-out does not change the next session', () => {
    const before = currentChecklistWorkItemSession()
    discardSessionDrafts()
    const after = currentChecklistWorkItemSession()
    expect(rememberUnlinkedWorkItem('item', 'team/core/issue/B', after)).toBe(true)

    // The earlier session's create settles late: it neither replaces nor forgets the newer one.
    expect(rememberUnlinkedWorkItem('item', 'team/core/issue/A', before)).toBe(false)
    expect(forgetUnlinkedWorkItem('item', before)).toBe(false)
    expect(unlinkedWorkItems.get('item')).toBe('team/core/issue/B')

    expect(forgetUnlinkedWorkItem('item', after)).toBe(true)
    expect(unlinkedWorkItems.has('item')).toBe(false)
  })
})
