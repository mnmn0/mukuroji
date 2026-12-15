import { expect, test } from 'bun:test'
import {
  documentWorkItemSourceElementKey,
  readDocumentWorkItemSource,
} from './work-item-conversion'

test('reads a checklist item or note source from its known fields only', () => {
  expect(readDocumentWorkItemSource({
    kind: 'checklist-item', documentId: 'minutes', blockId: 'actions', itemId: 'item-1', extra: true,
  })).toEqual({ kind: 'checklist-item', documentId: 'minutes', blockId: 'actions', itemId: 'item-1' })
  expect(readDocumentWorkItemSource({ kind: 'whiteboard-note', documentId: 'board', objectId: 'note-1' }))
    .toEqual({ kind: 'whiteboard-note', documentId: 'board', objectId: 'note-1' })
  for (const invalid of [
    undefined,
    'minutes',
    { kind: 'checklist-item', documentId: 'minutes', blockId: 'actions' },
    { kind: 'whiteboard-note', documentId: '', objectId: 'note-1' },
    { kind: 'block', documentId: 'minutes', blockId: 'actions', itemId: 'item-1' },
  ]) {
    expect(() => readDocumentWorkItemSource(invalid)).toThrow(expect.objectContaining({
      status: 400,
      code: 'InvalidDocumentWorkItemSource',
    }))
  }
})

test('gives elements whose IDs contain the separator different keys', () => {
  const key = (blockId: string, itemId: string) =>
    documentWorkItemSourceElementKey({ kind: 'checklist-item', documentId: 'minutes', blockId, itemId })
  expect(key('a', 'b:c')).not.toBe(key('a:b', 'c'))
  expect(documentWorkItemSourceElementKey({ kind: 'whiteboard-note', documentId: 'board', objectId: 'n' }))
    .toBe('object:n')
})
