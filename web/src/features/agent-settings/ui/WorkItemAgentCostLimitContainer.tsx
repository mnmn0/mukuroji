import type { WorkItemAgentCostLimitGeneration } from '@mukuroji/contracts'
import { useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  createWorkItemAgentCostLimitChange,
  createWorkItemAgentCostLimitRequest,
  isWorkItemAgentCostLimitOfDisplayed,
  readWorkItemAgentCostLimitDisplay,
  type WorkItemAgentCostLimitEditBase,
} from '../model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../model/workItemCostLimitInput'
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

/** The amount a manager typed, with what the edit started from. */
type WorkItemAgentCostLimitDraftState = {
  /**
   * Limit revision and Work Item creation the edit started from. They are kept through the periodic
   * reads, so the save is refused when either changed while the manager was typing.
   */
  base: WorkItemAgentCostLimitEditBase
  /** USD amount as typed. */
  value: string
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
  const [draftState, setDraftState] = useState<WorkItemAgentCostLimitDraftState>()
  const query = useWorkItemAgentCostLimit(accessToken, teamId, workItemId)
  const saving = useSaveWorkItemAgentCostLimit({ accessToken, refreshLimit: query.refresh, teamId, workItemId })
  const state = query.data
  const display = state ? readWorkItemAgentCostLimitDisplay(state) : undefined
  const ownLimitMicroUsd = display && display.kind !== 'hidden' ? display.ownLimitMicroUsd : undefined
  const draft = draftState?.value ?? (ownLimitMicroUsd === undefined ? '' : formatWorkItemCostLimitInput(ownLimitMicroUsd))
  const base = draftState?.base ?? state
  const request = base && createWorkItemAgentCostLimitRequest(draft, base)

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
      if (result && !result.pending && !keepsWorkItemAgentCostLimitDraft(result.feedback)) setDraftState(undefined)
    })
  }

  return (
    <WorkItemAgentCostLimitBlock
      canSave={request !== undefined && request.limitMicroUsd !== ownLimitMicroUsd}
      display={display}
      draft={draft}
      feedback={saving.feedback}
      invalid={draft.trim() !== '' && request === undefined}
      isSaving={saving.isSaving}
      loadFailure={readWorkItemAgentCostLimitLoadFailure(query.error, saving.feedback?.kind === 'scope-archived')}
      locale={locale}
      onConfirmPending={() => finish(saving.confirmPending())}
      onDiscardPending={() => {
        saving.discardPending()
        setDraftState(undefined)
      }}
      onDraftChange={(value) => {
        if (!base) return
        // The archive keeps refusing whatever amount is typed, so its explanation stays until the next save.
        if (saving.feedback?.kind !== 'scope-archived') saving.clearFeedback()
        setDraftState({ base: { revision: base.revision, workItemGeneration: base.workItemGeneration }, value })
      }}
      onReset={() => {
        if (base) finish(saving.save(createWorkItemAgentCostLimitChange(null, base)))
      }}
      onRetry={() => {
        void query.refresh()
      }}
      onSave={() => {
        if (request) finish(saving.save(request))
      }}
      pending={saving.pending}
      workItemReplaced={state !== undefined && !isWorkItemAgentCostLimitOfDisplayed(displayedWorkItem, state)}
    />
  )
}
