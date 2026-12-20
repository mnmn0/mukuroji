/**
 * Identity of one creation of a Work Item under its reusable ID, which the AI cost limit calls the Work
 * Item's generation (ADR 0149). A Work Item ID is derived from a caller's idempotency key or a Triage
 * Entry, and a delete removes the canonical row outright, so the same ID can be taken again by a Work
 * Item that has none of its predecessor's runs. Every row of the cost limit names the generation it
 * belongs to, and only the rows and runs of the Work Item's own generation count for it.
 *
 * The generation is the pair of the creation time and the Work Item key, because neither alone names a
 * creation on its own: two creates of one ID can carry the same `createdAt`, stamped in the same
 * millisecond, while a Work Item created before keys existed carries no key. The key is allocated from
 * the Team's monotonic counter inside the create transaction and is never reused, so two creates that
 * share an instant still differ by it, and the creation time tells apart the key-less Work Items that
 * predate keys. Both are immutable for the life of a Work Item: a key is written only by the create,
 * and changing a Team's key prefix leaves the keys already allocated alone.
 */
export type WorkItemGeneration = {
  /** UTC ISO 8601 `createdAt` of the Work Item. */
  createdAt: string
  /**
   * Immutable Workspace-unique key such as `ABC-123`, absent on a Work Item created before keys
   * existed. Every create allocates one, so only such a Work Item has none.
   */
  key?: string
}

/**
 * Tells whether two reads name the same creation of a Work Item (ADR 0149). Both halves must match: the
 * key tells apart two creates of one instant, and the creation time tells apart two key-less Work Items.
 *
 * @param left - One generation.
 * @param right - The other.
 * @returns True when they name the same creation.
 */
export function isSameWorkItemGeneration(left: WorkItemGeneration, right: WorkItemGeneration): boolean {
  return left.createdAt === right.createdAt && left.key === right.key
}
