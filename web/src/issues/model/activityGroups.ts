import type { TeamIssueActivityEvent } from '../api'

/**
 * One user-visible activity entry that remains outside a collapsed system group.
 */
export type IssueActivityEntry = {
  /** Stable entry discriminator. */
  kind: 'event'
  /** Activity event rendered by the entry. */
  event: TeamIssueActivityEvent
}

/**
 * Consecutive system changes collapsed into one disclosure row.
 */
export type IssueSystemActivityGroup = {
  /** Stable group discriminator. */
  kind: 'system-group'
  /** Stable ID derived from the first event in the group. */
  id: string
  /** Consecutive system events represented by the group. */
  events: TeamIssueActivityEvent[]
}

/**
 * One renderable activity ledger item.
 */
export type IssueActivityGroup = IssueActivityEntry | IssueSystemActivityGroup

/**
 * Determines whether an activity event is a mechanical Work Item change.
 *
 * @param event - Candidate activity event.
 * @returns Whether the event should be eligible for consecutive grouping.
 */
export function isSystemActivityEvent(event: TeamIssueActivityEvent): boolean {
  const actor = event.actorUserId.toLowerCase()
  const metadata = event.metadata
  const explicitlySystem =
    metadata?.actorKind === 'system' || metadata?.systemChange === true

  return (
    explicitlySystem ||
    actor === 'system' ||
    actor.startsWith('system:')
  )
}
