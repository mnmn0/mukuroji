import { expect, test } from 'bun:test'
import type { DocumentWorkItemSource } from '@mukuroji/contracts'
import {
  documentWorkItemSourceDigest,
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

test('gives elements whose IDs contain the separator different keys of one length', () => {
  /**
   * Builds the key of a checklist item in the `minutes` Document.
   *
   * @param blockId - Checklist block ID.
   * @param itemId - Checklist item ID.
   * @returns The element key.
   */
  const key = (blockId: string, itemId: string) =>
    documentWorkItemSourceDigest({ kind: 'checklist-item', documentId: 'minutes', blockId, itemId })
  expect(key('a', 'b:c')).not.toBe(key('a:b', 'c'))
  expect(documentWorkItemSourceDigest({ kind: 'whiteboard-note', documentId: 'minutes', objectId: 'a' }))
    .not.toBe(key('a', 'a'))
  // IDs at the 500-character limit, in multi-byte characters, still give a short sort key.
  expect(key('あ'.repeat(500), '🙂'.repeat(250))).toHaveLength(key('a', 'b').length)
})

test('accepts IDs up to the Document ID limit of 500 characters', () => {
  const source: DocumentWorkItemSource = {
    kind: 'checklist-item',
    documentId: 'minutes',
    blockId: 'b'.repeat(500),
    itemId: 'i',
  }
  expect(readDocumentWorkItemSource(source)).toEqual(source)
  expect(() => readDocumentWorkItemSource({ ...source, blockId: 'b'.repeat(501) }))
    .toThrow(expect.objectContaining({ code: 'InvalidDocumentWorkItemSource' }))
})
