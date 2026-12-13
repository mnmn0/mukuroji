import type { GoogleCalendarMemberCondition } from '../../modules/capacity-planning'
import type { WorkspaceAccessClient } from '../../modules/workspace-access'

/**
 * Reads whether a member is active and keeps access until `until`, with the transaction condition
 * that keeps the member unchanged until a write commits.
 *
 * The condition is built first and the member read after it. The condition pins the member's
 * version, so an expiry set in between either changes that version, which fails the write, or shows
 * in this read; an expiry already stored is checked against `until`, since time passing is not a
 * write the condition sees.
 *
 * @param workspaceAccess - Workspace member store.
 * @param workspaceId - Workspace of the member.
 * @param memberKey - Member to check.
 * @param until - Epoch milliseconds the member's access must outlast.
 * @returns The condition, none where the store cannot build one, or `undefined` when the member is
 * not active or their access expires by `until`.
 */
export async function readGoogleCalendarMemberCondition(
  workspaceAccess: Pick<WorkspaceAccessClient, 'createActiveMemberConditionCheck' | 'getMember'>,
  workspaceId: string,
  memberKey: string,
  until: number,
): Promise<{ condition?: GoogleCalendarMemberCondition } | undefined> {
  const condition = workspaceAccess.createActiveMemberConditionCheck
    ? await workspaceAccess.createActiveMemberConditionCheck.call(workspaceAccess, workspaceId, memberKey)
    : undefined
  if (workspaceAccess.createActiveMemberConditionCheck && !condition) return undefined
  const member = await workspaceAccess.getMember(workspaceId, memberKey)
  if (member?.status !== 'active') return undefined
  if (member.accessExpiresAt !== undefined && !(Date.parse(member.accessExpiresAt) > until)) return undefined
  // A member store without transactions, such as in local runs, is checked by the read only.
  return condition ? { condition: { check: condition } } : {}
}
