import type { ProjectMember } from '../api'

/** Days before the end of a guest's access when the members tab starts warning about it. */
export const GUEST_ACCESS_WARNING_DAYS = 14

/** How a member's Workspace access end looks on the members tab. */
export type ProjectMemberAccessEnd =
  | {
      /** Access ends later than the warning window. */
      kind: 'scheduled'
      /** End of access, ISO 8601. */
      expiresAt: string
    }
  | {
      /** Access ends within {@link GUEST_ACCESS_WARNING_DAYS} days. */
      kind: 'soon'
      /** End of access, ISO 8601. */
      expiresAt: string
    }
  | {
      /** Access has already ended. */
      kind: 'ended'
      /** End of access, ISO 8601. */
      expiresAt: string
    }

/**
 * Classifies when a member's Workspace access ends.
 *
 * @param member - Project member.
 * @param now - Current time.
 * @returns The access end, or `undefined` when access does not end or the date is unreadable.
 */
export function resolveProjectMemberAccessEnd(member: ProjectMember, now: Date): ProjectMemberAccessEnd | undefined {
  const expiresAt = member.accessExpiresAt
  if (expiresAt === undefined) return undefined
  const end = Date.parse(expiresAt)
  if (Number.isNaN(end)) return undefined
  if (end <= now.getTime()) return { kind: 'ended', expiresAt }
  return end - now.getTime() <= GUEST_ACCESS_WARNING_DAYS * 24 * 60 * 60 * 1000
    ? { kind: 'soon', expiresAt }
    : { kind: 'scheduled', expiresAt }
}

/**
 * Finds the next time a member's access end changes how it looks: the start of the warning window
 * or the end of access, whichever comes first after `now`.
 *
 * @param members - Project members.
 * @param now - Current time.
 * @returns The next change as epoch milliseconds, or `undefined` when nothing changes later.
 */
export function findNextProjectMemberAccessChange(members: readonly ProjectMember[], now: Date): number | undefined {
  let next: number | undefined
  for (const member of members) {
    if (member.accessExpiresAt === undefined) continue
    const end = Date.parse(member.accessExpiresAt)
    if (Number.isNaN(end)) continue
    for (const change of [end - GUEST_ACCESS_WARNING_DAYS * 24 * 60 * 60 * 1000, end]) {
      if (change > now.getTime() && (next === undefined || change < next)) next = change
    }
  }
  return next
}

/**
 * Turns the instant a member's access ends into a time on the last day they may work.
 *
 * Access ends at the start of the day after the last day, so the instant just before the end
 * belongs to the last day, as on the Workspace member list.
 *
 * @param expiresAt - End of access, ISO 8601.
 * @returns A time on the last usable day.
 */
export function resolveProjectMemberLastAccessDay(expiresAt: string): Date {
  return new Date(Date.parse(expiresAt) - 1)
}

/**
 * Finds the only manager of a Project, so the tab can ask for a second one before a handover is
 * needed. A Project with no manager or several managers has none.
 *
 * @param members - Project members.
 * @returns The sole manager, if exactly one member is a manager.
 */
export function findSoleProjectManager(members: readonly ProjectMember[]): ProjectMember | undefined {
  const managers = members.filter((member) => member.role === 'manager')
  return managers.length === 1 ? managers[0] : undefined
}

/** Timer functions that {@link waitUntilProjectMemberAccessChange} schedules with. */
export type ProjectMemberAccessTimers = {
  /** Current time as epoch milliseconds. */
  now: () => number
  /** Starts a timer and returns its handle. */
  setTimeout: (callback: () => void, delayMs: number) => number
  /** Stops a timer by its handle. */
  clearTimeout: (handle: number) => void
}

/** Longest delay `setTimeout` accepts; a later change is reached in several steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * Calls `onReached` once the given time has come, waiting in several steps when the time is
 * further away than one timer can wait.
 *
 * @param target - Time to wait for, as epoch milliseconds.
 * @param onReached - Called once when the time has come.
 * @param timers - Clock and timer functions.
 * @returns A function that stops waiting.
 */
export function waitUntilProjectMemberAccessChange(
  target: number,
  onReached: () => void,
  timers: ProjectMemberAccessTimers,
): () => void {
  let handle: number | undefined
  /** Waits up to one timer's limit and calls itself again until the target time is reached. */
  const schedule = () => {
    const remaining = target - timers.now()
    if (remaining <= 0) {
      handle = undefined
      onReached()
      return
    }
    handle = timers.setTimeout(schedule, Math.min(remaining, MAX_TIMER_DELAY_MS))
  }
  schedule()
  return () => {
    if (handle !== undefined) timers.clearTimeout(handle)
  }
}
