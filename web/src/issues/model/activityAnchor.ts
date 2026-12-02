/**
 * Creates a stable focus anchor for one activity event.
 *
 * @param eventId - Stable audit event identifier.
 * @returns DOM-safe activity anchor ID.
 */
export function createActivityAnchorId(eventId: string): string {
  return `activity-${encodeURIComponent(eventId)}`
}
