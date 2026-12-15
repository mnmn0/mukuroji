/**
 * Document checklist item a Work Item is created from.
 */
export type ChecklistItemWorkItemSource = {
  /** Discriminates checklist items from Whiteboard notes. */
  kind: 'checklist-item'
  /** Document that contains the item. */
  documentId: string
  /** Checklist block that contains the item. */
  blockId: string
  /** Checklist item ID inside the block. */
  itemId: string
}

/**
 * Whiteboard sticky note a Work Item is created from.
 */
export type WhiteboardNoteWorkItemSource = {
  /** Discriminates Whiteboard notes from checklist items. */
  kind: 'whiteboard-note'
  /** Whiteboard Document that contains the note. */
  documentId: string
  /** Note object ID inside the Whiteboard. */
  objectId: string
}

/**
 * Document element a Work Item is created from. The server converts each element at most once
 * (ADR 0151), so a second create for the same element returns the Work Item made first.
 */
export type DocumentWorkItemSource =
  | ChecklistItemWorkItemSource
  | WhiteboardNoteWorkItemSource
