/**
 * Resolves the signed-in member's key. The Workspace access snapshot needs `members.read`, so an
 * Enterprise role without it, such as a reviewer who only handles files, falls back to the
 * signed-in user's email: a member key is the normalized email, so their own approvals still
 * show the decision buttons.
 *
 * @param snapshotMemberKey - Member key from the Workspace access snapshot, when it could be read.
 * @param signedInEmail - Email of the signed-in user, when known.
 * @returns The member key, or undefined while neither is known.
 */
export function resolveCurrentMemberKey(
  snapshotMemberKey: string | undefined,
  signedInEmail: string | undefined,
): string | undefined {
  return snapshotMemberKey ?? (signedInEmail?.trim().toLowerCase() || undefined)
}
