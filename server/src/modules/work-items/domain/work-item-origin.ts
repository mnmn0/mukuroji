import type { ExternalWorkItemOrigin, WorkItemOriginChannel } from '@mukuroji/contracts'

const ORIGIN_CHANNELS: ReadonlySet<string> = new Set<WorkItemOriginChannel>([
  'form', 'chat', 'email', 'webhook', 'manual-handoff', 'agent-run', 'connector',
])

/** UTC ISO 8601 instant as `Date#toISOString` writes it. */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u

/**
 * Tells whether a stored origin is canonical. Only text from outside the Workspace is stored; a
 * member-written Work Item has no origin attribute.
 *
 * @param value - Candidate `origin` attribute of a Work Item row.
 * @returns Whether the value is an external origin with a known channel and an optional review.
 */
export function isStoredWorkItemOrigin(value: unknown): value is ExternalWorkItemOrigin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!('kind' in value) || (value.kind !== 'external-request' && value.kind !== 'imported')) return false
  if (!('channel' in value) || typeof value.channel !== 'string' || !ORIGIN_CHANNELS.has(value.channel)) return false
  if (Object.keys(value).some((key) => key !== 'kind' && key !== 'channel' && key !== 'review')) return false
  if (!('review' in value) || value.review === undefined) return true
  const review = value.review
  return typeof review === 'object' && review !== null &&
    'reviewedBy' in review && typeof review.reviewedBy === 'string' && review.reviewedBy !== '' &&
    'reviewedAt' in review && typeof review.reviewedAt === 'string' &&
    isUtcInstant(review.reviewedAt) &&
    Object.keys(review).length === 2
}

/**
 * Tells whether a value is a real UTC instant, rejecting dates such as February 30 that `Date.parse` would roll over.
 *
 * @param value - Stored timestamp.
 * @returns Whether the value is a UTC timestamp whose date and time exist on the calendar.
 */
function isUtcInstant(value: string): boolean {
  if (!UTC_INSTANT.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19)
}
