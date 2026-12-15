import { useMemo, useState } from 'react'
import { TeamIssuesApiError } from '../../../issues/api/errors'
import {
  createBulkOperationHandlers,
  type BulkOperationHandlers,
  type BulkOperationTarget,
} from '../../../bulk-operations/mutations/createBulkOperationHandlers'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import type { PlanRow } from '../model/planRows'

/** Options of {@link usePlanBulkEdit}. */
export type PlanBulkEditOptions = {
  /** Bearer token of the current session; without it no change is sent. */
  accessToken: string | undefined
  /** Applies the enterprise-session policy to one request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Plan lines shown now; a bulk change may only target these. */
  rows: readonly PlanRow[]
  /** Reads the plan again after a change; settles once it is read. */
  refresh: () => Promise<void>
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
}

/**
 * Changes the selected plan lines together through the bulk operation API: the server previews
 * the change, and the same request is applied against the revisions the viewer saw. The plan is
 * read again after each apply, retry, or undo.
 *
 * @param options - Session, session policy, lines shown, and how to read the plan again.
 * @returns Preview, apply, retry, and undo handlers for the bulk toolbar.
 */
export function usePlanBulkEdit({
  accessToken,
  guardEnterpriseSession,
  rows,
  refresh,
  t,
}: PlanBulkEditOptions): BulkOperationHandlers {
  const [runner] = useState(() => createMutationRequestRunner())
  return useMemo(() => {
    const shown = new Set(rows.map((row) => `${row.workItem.teamId}\u0000${row.workItem.id}`))

    /**
     * Refuses a new request for a Work Item that is no longer on the plan; the server still checks
     * the viewer's rights on every target.
     *
     * @param items - Targets of the request.
     */
    const requireShown = (items: readonly BulkOperationTarget[]) => {
      if (items.every((item) => shown.has(`${item.teamId}\u0000${item.workItemId}`))) return
      throw new TeamIssuesApiError(403, t('taskViews.action.unavailable'), 'TeamTaskActionAccessDenied')
    }

    // Retrying or undoing an operation must work after its own change took its Work Items off the
    // plan, so only new previews and applies are held to the lines shown; the server authorizes all.
    const handlers = createBulkOperationHandlers({
      accessToken,
      guardRequest: guardEnterpriseSession,
      mutationRequestRunner: runner,
      requireWriteScopes: () => undefined,
      revalidate: refresh,
      t,
    })
    return {
      ...handlers,
      apply: (request, preview) => {
        requireShown(request.items)
        return handlers.apply(request, preview)
      },
      preview: (request) => {
        requireShown(request.items)
        return handlers.preview(request)
      },
    }
  }, [accessToken, guardEnterpriseSession, refresh, rows, runner, t])
}
