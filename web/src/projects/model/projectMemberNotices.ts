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
