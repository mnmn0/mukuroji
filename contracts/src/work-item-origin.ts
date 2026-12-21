import type { TriageSourceKind } from './triage'

/**
 * Who wrote a Work Item's title and description.
 *
 * - `member`: a Workspace member wrote it.
 * - `external-request`: someone outside the Workspace asked for it, such as an anonymous Request Form
 *   or an email requester.
 * - `imported`: it was copied in from another system, such as a chat, an inbound webhook, or a coding
 *   agent's run report.
 */
export type WorkItemOriginKind = 'member' | 'external-request' | 'imported'

/**
 * Channel that carried external text in: a Triage channel, or `connector` for a linked resource such as
 * a GitHub issue whose title or description a sync copied in.
 */
export type WorkItemOriginChannel = TriageSourceKind | 'connector'

/** Mark that a person read a Work Item's externally written text and found it safe to hand to agents. */
export type WorkItemOriginReview = {
  /** Member key of the person who checked the text. */
  reviewedBy: string
  /** UTC ISO 8601 time of the check. */
  reviewedAt: string
}

/** Where a Work Item's text came from, and for text written outside the Workspace, whether a person checked it. */
export type WorkItemOrigin =
  | {
      /** A Workspace member wrote the text. */
      kind: 'member'
    }
  | {
      /** The text came from outside the Workspace. */
      kind: 'external-request' | 'imported'
      /** Channel that carried the text in. */
      channel: WorkItemOriginChannel
      /** Present once a person checked the text; absent while nobody has. */
      review?: WorkItemOriginReview
    }

/** Origin of text written outside the Workspace, the only kind a Work Item row stores. */
export type ExternalWorkItemOrigin = Exclude<WorkItemOrigin, {
  /** A Workspace member wrote the text, the kind a Work Item row never stores. */
  kind: 'member'
}>

/** Origin of every Work Item that a member wrote, also used when a stored Work Item has no origin. */
export const MEMBER_WORK_ITEM_ORIGIN: WorkItemOrigin = { kind: 'member' }

/**
 * Derives the origin of a Work Item created from a Triage entry.
 *
 * A Request Form submitted through a signed-in link and a manual handoff are written by members. An
 * anonymous form and an email come from external requesters. Chat, webhook, and Agent Run entries are
 * copies of another system's text.
 *
 * @param source - Channel of the Triage entry.
 * @param requesterIsGuest - Whether the entry's requester is outside the Workspace.
 * @returns The new Work Item's origin, without a review.
 */
export function deriveTriageWorkItemOrigin(source: TriageSourceKind, requesterIsGuest: boolean): WorkItemOrigin {
  switch (source) {
    case 'form':
      return requesterIsGuest ? { kind: 'external-request', channel: source } : MEMBER_WORK_ITEM_ORIGIN
    case 'manual-handoff':
      return MEMBER_WORK_ITEM_ORIGIN
    case 'email':
      return { kind: 'external-request', channel: source }
    case 'chat':
    case 'webhook':
    case 'agent-run':
      return { kind: 'imported', channel: source }
  }
}

/**
 * Derives the origin of a Work Item whose title or description a connector sync just changed. The text
 * is new, so any earlier check no longer applies; an existing external origin keeps its kind and channel.
 *
 * @param current - Origin before the sync; absent means a member wrote the text.
 * @returns The external origin without a review.
 */
export function deriveConnectorSyncWorkItemOrigin(current: WorkItemOrigin | undefined): WorkItemOrigin {
  if (current === undefined || current.kind === 'member') return { kind: 'imported', channel: 'connector' }
  return { kind: current.kind, channel: current.channel }
}

/**
 * Origin after a Public API caller or a service account rewrites a Work Item's title or description.
 * Such a writer cannot check text for a person, so an earlier check of external text lapses; text a
 * member wrote stays the member's.
 *
 * @param current - Origin before the update; absent means a member wrote the text.
 * @returns The origin without a review, or the current origin when it has no review to drop.
 */
export function deriveApiTextChangeWorkItemOrigin(current: WorkItemOrigin | undefined): WorkItemOrigin | undefined {
  if (current === undefined || current.kind === 'member') return current
  return { kind: current.kind, channel: current.channel }
}

/**
 * Tells whether a Work Item's text came from outside the Workspace and nobody has checked it yet.
 *
 * @param origin - Work Item origin; absent means a member wrote it.
 * @returns Whether a person still has to check the text before agents may start.
 */
export function isWorkItemOriginUnreviewed(origin: WorkItemOrigin | undefined): boolean {
  return origin !== undefined && origin.kind !== 'member' && origin.review === undefined
}
