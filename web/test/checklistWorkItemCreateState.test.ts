import { describe, expect, test } from 'bun:test'
import { discardSessionDrafts } from '../src/auth/sessionDrafts'
import {
  ChecklistWorkItemCreateRunningError,
  createKeepingUncertainInput,
  currentChecklistWorkItemSession,
  forgetUnlinkedWorkItem,
  isCurrentChecklistWorkItemSession,
  joinOrStartChecklistWorkItemCreate,
  rememberUnlinkedWorkItem,
  uncertainCreates,
  unlinkedKey,
  unlinkedWorkItems,
} from '../src/documents/mutations/checklistWorkItemCreateState'
import type { ChecklistItemSource, ChecklistWorkItemInput } from '../src/documents/model/checklistWorkItems'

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

describe('creates of Document elements still running', () => {
  const source: ChecklistItemSource = { kind: 'checklist-item', documentId: 'notes', blockId: 'todo', itemId: 'item-1' }
  const input: ChecklistWorkItemInput = {
    teamId: 'core-team',
    projectId: 'refero',
    title: '宿題',
    assigneeUserId: 'sato@example.com',
  }

  test('keep their values from the start, refuse other values, and are joined with the same values', async () => {
    const key = unlinkedKey('token', source)
    let finish: (workItemId: string) => void = () => {}
    const created = new Promise<string>((resolve) => {
      finish = resolve
    })
    let creates = 0
    const started = joinOrStartChecklistWorkItemCreate(key, input, () =>
      createKeepingUncertainInput('token', source, input, () => {
        creates += 1
        return created
      }))
    // Shown locked on either screen while the create still checks the element.
    expect(uncertainCreates.get(key)).toEqual(input)

    const changed = joinOrStartChecklistWorkItemCreate(key, { ...input, title: '直した宿題' }, () => Promise.resolve('other'))
    await expect(changed).rejects.toBeInstanceOf(ChecklistWorkItemCreateRunningError)
    const joined = joinOrStartChecklistWorkItemCreate(key, { ...input }, () => Promise.resolve('other'))

    finish('team/core-team/issue/A')
    expect(await started).toBe('team/core-team/issue/A')
    expect(await joined).toBe('team/core-team/issue/A')
    expect(creates).toBe(1)
    expect(uncertainCreates.has(key)).toBe(false)
  })

  test('tell an attempt that began before a sign-out to stop', () => {
    const before = currentChecklistWorkItemSession()
    expect(isCurrentChecklistWorkItemSession(before)).toBe(true)
    discardSessionDrafts()
    expect(isCurrentChecklistWorkItemSession(before)).toBe(false)
  })
})
