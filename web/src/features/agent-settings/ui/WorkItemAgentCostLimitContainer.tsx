import type { WorkItemAgentCostLimitGeneration } from '@mukuroji/contracts'
import { useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  createWorkItemAgentCostLimitChange,
  isWorkItemAgentCostLimitOfGeneration,
  readWorkItemAgentCostLimitDisplay,
  readWorkItemAgentCostLimitEdit,
  type WorkItemAgentCostLimitDraft,
} from '../model/workItemAgentCostLimit'
import {
  keepsWorkItemAgentCostLimitDraft,
  useSaveWorkItemAgentCostLimit,
  type WorkItemAgentCostLimitSaveResult,
} from '../mutations/useSaveWorkItemAgentCostLimit'
import {
  readWorkItemAgentCostLimitLoadFailure,
  useWorkItemAgentCostLimit,
} from '../queries/useWorkItemAgentCostLimit'
import { WorkItemAgentCostLimitBlock } from './WorkItemAgentCostLimitBlock'

/** Inputs of the Work Item AI cost limit block connected to the Web API. */
export type WorkItemAgentCostLimitContainerProps = {
  /** Session access token. */
  accessToken: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Creation time and key of the Work Item whose detail is on display; the limit is edited only for that one. */
  displayedWorkItem: WorkItemAgentCostLimitGeneration
  /** Display locale. */
  locale: Locale
}

/**
 * Connects the Work Item AI cost limit block to its query and save.
 *
 * @param props - Authentication, Work Item, and locale.
 * @returns The connected block.
 */
export function WorkItemAgentCostLimitContainer({
  accessToken,
  displayedWorkItem,
  locale,
  teamId,
  workItemId,
}: WorkItemAgentCostLimitContainerProps) {
  const [draft, setDraft] = useState<WorkItemAgentCostLimitDraft>()
  // Amount in the input when the latest save started; read only while that save is in flight.
  const [heldValue, setHeldValue] = useState('')
  const query = useWorkItemAgentCostLimit(accessToken, teamId, workItemId)
  const saving = useSaveWorkItemAgentCostLimit({ accessToken, refreshLimit: query.refresh, teamId, workItemId })
  const state = query.data
  const { base, canSave, draftDiscarded, request, value } = readWorkItemAgentCostLimitEdit(
    draft, state, saving.isSaving ? heldValue : undefined,
  )

  /**
   * Waits for a save and, unless it stays pending or failed for a reason the manager can retry as typed,
   * drops the typed amount so the next edit starts from the state on display. The amount cannot be edited
   * while the save is in flight, so no newer edit is discarded here. After a conflict, or a save that was
   * followed by another one or went to a deleted Work Item, the display was read again by then. After any
   * other outcome that read may still be running: an edit begun before it lands carries the older revision,
   * and the server refuses its save.
   *
   * @param saved - What the save leaves, or that of the pending save sent again.
   */
  const finish = (saved: Promise<WorkItemAgentCostLimitSaveResult | undefined>) => {
    void saved.then((result) => {
      if (result && !result.pending && !keepsWorkItemAgentCostLimitDraft(result.feedback)) setDraft(undefined)
    })
  }

  return (
    <WorkItemAgentCostLimitBlock
      canSave={canSave}
      display={state && readWorkItemAgentCostLimitDisplay(state)}
      draft={value}
      draftDiscarded={draftDiscarded}
      feedback={saving.feedback}
      invalid={value.trim() !== '' && request === undefined}
      isSaving={saving.isSaving}
      loadFailure={readWorkItemAgentCostLimitLoadFailure(query.error, saving.feedback?.kind === 'scope-archived')}
      locale={locale}
      onConfirmPending={() => finish(saving.confirmPending())}
      onDiscardPending={() => {
        saving.discardPending()
        setDraft(undefined)
      }}
      onDraftChange={(typed) => {
        if (!base) return
        // The archive keeps refusing whatever amount is typed, so its explanation stays until the next save.
        if (saving.feedback?.kind !== 'scope-archived') saving.clearFeedback()
        setDraft({ base: { revision: base.revision, workItemGeneration: base.workItemGeneration }, value: typed })
      }}
      onReset={() => {
        if (!base) return
        // The manager was already told of a dropped amount, so it must not be reported again after this save.
        if (draftDiscarded) setDraft(undefined)
        setHeldValue(value)
        finish(saving.save(createWorkItemAgentCostLimitChange(null, base)))
      }}
      onRetry={() => {
        // The query shows a failure of its own.
        query.refresh().catch(() => undefined)
      }}
      onSave={() => {
        if (!request) return
        setHeldValue(value)
        finish(saving.save(request))
      }}
      pending={saving.pending}
      workItemReplaced={state !== undefined && !isWorkItemAgentCostLimitOfGeneration(displayedWorkItem, state)}
    />
  )
}
