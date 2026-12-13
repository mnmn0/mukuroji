import { useCallback, useRef } from 'react'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createTriageFormAttachmentAccess } from '../api/attachments'

/**
 * Issues short-lived download links for attachments of a form request shown on the Team intake
 * detail (ADR 0138), with a stable idempotency key per attachment.
 *
 * @param accessToken - Workspace access token, absent until signed in.
 * @param teamId - Team whose intake owns the entry.
 * @param entryId - Form-backed intake entry the attachment belongs to.
 * @returns A callback that resolves to the download URL of one attachment and rejects when it fails.
 */
export function useOpenTriageFormAttachment(
  accessToken: string | undefined,
  teamId: string | undefined,
  entryId: string | undefined,
) {
  const mutationRunner = useRef(createMutationRequestRunner()).current
  return useCallback(async (attachmentId: string) => {
    if (!accessToken || !teamId || !entryId) throw new Error('The form request is not available.')
    const access = await mutationRunner.run(
      `triage-form-attachment-access:${entryId}:${attachmentId}`,
      `${entryId}:${attachmentId}`,
      (context) => createTriageFormAttachmentAccess(teamId, entryId, attachmentId, accessToken, context),
    )
    return access.url
  }, [accessToken, entryId, mutationRunner, teamId])
}
