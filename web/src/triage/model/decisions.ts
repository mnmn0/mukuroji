import type {
  TriageEntry,
  TriageEntryCapabilities,
  TriageSourceKind,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'

/** One of the four receiving decisions offered for a request. */
export type TriageDecision = 'create' | 'link' | 'request-information' | 'decline'

/** Decisions in the order they appear on the receiving screen. */
export const TRIAGE_DECISIONS: readonly TriageDecision[] = [
  'create',
  'link',
  'request-information',
  'decline',
]

/** Label shown on each decision button. */
export const triageDecisionLabelKeys: Record<TriageDecision, MessageKey> = {
  create: 'triage.decision.create',
  link: 'triage.decision.link',
  'request-information': 'triage.decision.requestInformation',
  decline: 'triage.decision.decline',
}

/** Single-key shortcut that opens each decision form. */
export const triageDecisionShortcuts: Record<TriageDecision, string> = {
  create: 'A',
  link: 'E',
  'request-information': 'I',
  decline: 'X',
}

/**
 * Checks whether the server allows the current member to make a decision on an entry.
 *
 * @param decision - The decision to check.
 * @param capabilities - Server-computed operations for the entry.
 * @returns Whether the decision button may be offered.
 */
export function isTriageDecisionAvailable(
  decision: TriageDecision,
  capabilities: TriageEntryCapabilities,
): boolean {
  if (decision === 'create') return capabilities.canAcceptCreate
  if (decision === 'link') return capabilities.canAcceptLink
  if (decision === 'request-information') {
    return capabilities.canRequestInformation && capabilities.canReply
  }
  return capabilities.canDecline
}

/** What the requester will see after a decision, shown before the decision runs. */
export type TriageRequesterOutcome = {
  /** Sentence describing what the requester sees or receives. */
  readonly messageKey: MessageKey
  /** Additional caution, such as a reason that is never shared. */
  readonly noteKey?: MessageKey
}

/**
 * Describes what the requester sees after a decision. Only form requests have a status page and
 * notifications; the other sources have no requester-facing status.
 *
 * @param sourceKind - Source channel of the entry.
 * @param decision - The decision about to run.
 * @returns The requester-facing outcome sentences.
 */
export function resolveTriageRequesterOutcome(
  sourceKind: TriageSourceKind,
  decision: TriageDecision,
): TriageRequesterOutcome {
  const declineNote: Pick<TriageRequesterOutcome, 'noteKey'> = decision === 'decline'
    ? { noteKey: 'triage.outcome.reasonPrivate' }
    : {}
  if (sourceKind !== 'form') {
    return { messageKey: 'triage.outcome.noRequesterStatus', ...declineNote }
  }
  if (decision === 'request-information') {
    return { messageKey: 'triage.outcome.form.requestInformation' }
  }
  if (decision === 'decline') {
    return { messageKey: 'triage.outcome.form.decline', ...declineNote }
  }
  return { messageKey: 'triage.outcome.form.accepted' }
}

/** How close a request is to its promised deadline. */
export type TriageDeadlineTone = 'overdue' | 'soon' | 'later' | 'none' | 'snoozed' | 'decided'

/** Deadline presentation for one queue row. */
export type TriageDeadline = {
  /** Visual and semantic urgency. */
  readonly tone: TriageDeadlineTone
  /** Promised deadline, or the snooze end for a snoozed entry whose SLA is paused. */
  readonly dueAt?: string
  /** Whole hours to the deadline, negative when overdue. */
  readonly remainingHours?: number
}

/** Hours before the deadline at which a request counts as due soon. */
const DUE_SOON_HOURS = 24

/**
 * Derives the deadline shown on a queue row.
 *
 * @param entry - Queue entry.
 * @param now - Current time.
 * @returns Deadline tone and remaining time.
 */
export function resolveTriageDeadline(entry: TriageEntry, now: Date = new Date()): TriageDeadline {
  if (entry.state === 'accepted' || entry.state === 'duplicate' || entry.state === 'declined') {
    return { tone: 'decided' }
  }
  if (entry.state === 'snoozed' && !entry.sla?.breachedAt) {
    // A snoozed entry's SLA is paused until it resurfaces, so it is not counted as overdue.
    return entry.snoozedUntil ? { dueAt: entry.snoozedUntil, tone: 'snoozed' } : { tone: 'snoozed' }
  }
  if (!entry.sla) return { tone: 'none' }
  const dueAt = Date.parse(entry.sla.dueAt)
  if (!Number.isFinite(dueAt)) return { tone: 'none' }
  const remainingMilliseconds = dueAt - now.getTime()
  const remainingHours = remainingMilliseconds >= 0
    ? Math.floor(remainingMilliseconds / 3_600_000)
    : -Math.ceil(-remainingMilliseconds / 3_600_000)
  const tone: TriageDeadlineTone = remainingMilliseconds < 0 || entry.sla.breachedAt
    ? 'overdue'
    : remainingHours < DUE_SOON_HOURS ? 'soon' : 'later'
  return { dueAt: entry.sla.dueAt, remainingHours, tone }
}

/**
 * Chooses the Work Item type shown in the 起票 form.
 *
 * A type the operator picked wins. Otherwise the type the form routed the request to is used,
 * and the first active type is the fallback. Types that are no longer active are skipped.
 *
 * @param activeTypes - Active Work Item types of the Team, in display order.
 * @param selectedTypeId - Type the operator picked in the form, if any.
 * @param preferredTypeId - Type the request was routed to, if any.
 * @returns The type to preselect, or undefined when the Team has no active type.
 */
export function resolveTriageWorkItemType<T extends { readonly id: string }>(
  activeTypes: readonly T[],
  selectedTypeId?: string,
  preferredTypeId?: string,
): T | undefined {
  return activeTypes.find((type) => type.id === selectedTypeId) ??
    activeTypes.find((type) => type.id === preferredTypeId) ??
    activeTypes[0]
}
