import { createHash } from 'node:crypto'
import type { DocumentDetail, DocumentWorkItemSource } from '@mukuroji/contracts'
import { DocumentError } from '../errors'

/**
 * Reads an untrusted `documentSource` value from a Work Item create body.
 *
 * @param value - Value the client sent.
 * @returns The source, built from its known fields only.
 * @throws DocumentError when the value is not a checklist item or Whiteboard note.
 */
export function readDocumentWorkItemSource(value: unknown): DocumentWorkItemSource {
  if (typeof value === 'object' && value !== null) {
    const kind: unknown = Reflect.get(value, 'kind')
    const documentId: unknown = Reflect.get(value, 'documentId')
    if (kind === 'checklist-item') {
      const blockId: unknown = Reflect.get(value, 'blockId')
      const itemId: unknown = Reflect.get(value, 'itemId')
      if (isIdentifier(documentId) && isIdentifier(blockId) && isIdentifier(itemId)) {
        return { kind, documentId, blockId, itemId }
      }
    }
    if (kind === 'whiteboard-note') {
      const objectId: unknown = Reflect.get(value, 'objectId')
      if (isIdentifier(documentId) && isIdentifier(objectId)) {
        return { kind, documentId, objectId }
      }
    }
  }
  throw new DocumentError(
    400,
    'InvalidDocumentWorkItemSource',
    'documentSource must name a checklist item or a Whiteboard note.',
  )
}

/**
 * Tells whether a value can be used as a Document, block, item, or object ID.
 *
 * @param value - Value to check.
 * @returns Whether it is a non-empty string of at most 500 characters, the Document ID limit.
 */
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 500
}

/**
 * Builds a fixed-length key naming the element and its Document. The IDs are hashed as a JSON
 * array, so IDs containing a separator cannot collide and IDs of any allowed length still fit a
 * DynamoDB sort key.
 *
 * @param source - Checklist item or Whiteboard note.
 * @returns Base64url SHA-256 digest unique to the element.
 */
export function documentWorkItemSourceDigest(source: DocumentWorkItemSource): string {
  const parts = source.kind === 'checklist-item'
    ? [source.kind, source.documentId, source.blockId, source.itemId]
    : [source.kind, source.documentId, source.objectId]
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

/**
 * Tells whether a Document still holds the element a Work Item would be made from.
 *
 * @param document - Document as stored now.
 * @param source - Checklist item or Whiteboard note.
 * @returns Whether the element exists, as a note for a Whiteboard note.
 */
export function hasDocumentWorkItemSource(
  document: DocumentDetail,
  source: DocumentWorkItemSource,
): boolean {
  if (source.kind === 'whiteboard-note') {
    return document.kind === 'whiteboard' &&
      document.whiteboard.objects.some((object) => object.id === source.objectId && object.type === 'note')
  }
  return (document.kind === 'page' || document.kind === 'template') &&
    document.blocks.some((block) =>
      block.id === source.blockId &&
      block.type === 'checklist' &&
      block.items.some((item) => item.id === source.itemId))
}
