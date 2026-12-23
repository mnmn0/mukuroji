import type { UpdateWorkItemAgentCostLimitRequest } from '@mukuroji/contracts'
import { useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  createWorkItemAgentCostLimitChange,
  createWorkItemAgentCostLimitRequest,
  readWorkItemAgentCostLimitConfirmation,
  readWorkItemAgentCostLimitDisplay,
  type WorkItemAgentCostLimitEditBase,
} from '../model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../model/workItemCostLimitInput'
import { keepsWorkItemAgentCostLimitDraft, useSaveWorkItemAgentCostLimit } from '../mutations/useSaveWorkItemAgentCostLimit'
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
  locale,
  teamId,
  workItemId,
}: WorkItemAgentCostLimitContainerProps) {
  const [draftState, setDraftState] = useState<WorkItemAgentCostLimitDraftState>()
  const query = useWorkItemAgentCostLimit(accessToken, teamId, workItemId)
  const saving = useSaveWorkItemAgentCostLimit({ accessToken, mutateLimit: query.mutate, teamId, workItemId })
  const state = query.data
  const display = state ? readWorkItemAgentCostLimitDisplay(state) : undefined
  const ownLimitMicroUsd = display && display.kind !== 'hidden' ? display.ownLimitMicroUsd : undefined
  const draft = draftState?.value ?? (ownLimitMicroUsd === undefined ? '' : formatWorkItemCostLimitInput(ownLimitMicroUsd))
  const base = draftState?.base ?? state
  const request = base && createWorkItemAgentCostLimitRequest(draft, base)
  const { unconfirmed } = saving
  const confirms = readWorkItemAgentCostLimitConfirmation(unconfirmed, request, ownLimitMicroUsd)

  /**
   * Saves a limit and, unless the save failed for a reason the manager can retry as typed, starts
   * the next edit from the state the server returned or reloaded. The amount cannot be edited while
   * the save is pending, so no newer edit is discarded here.
   *
   * @param change - The Work Item's own limit, or its removal, with what the edit started from.
   */
  const save = (change: UpdateWorkItemAgentCostLimitRequest) => {
    void saving.save(change).then((outcome) => {
      if (outcome && !keepsWorkItemAgentCostLimitDraft(outcome)) setDraftState(undefined)
    })
  }

  return (
    <WorkItemAgentCostLimitBlock
      canSave={request !== undefined && (request.limitMicroUsd !== ownLimitMicroUsd || confirms === 'limit')}
      confirms={confirms}
      display={display}
      draft={draft}
      feedback={saving.feedback}
      invalid={draft.trim() !== '' && request === undefined}
      isSaving={saving.isSaving}
      loadFailure={readWorkItemAgentCostLimitLoadFailure(query.error, saving.feedback?.kind === 'scope-archived')}
      locale={locale}
      onDraftChange={(value) => {
        if (!base) return
        // The archive keeps refusing whatever amount is typed, so its explanation stays until the next save.
        if (saving.feedback?.kind !== 'scope-archived') saving.clearFeedback()
        setDraftState({ base: { revision: base.revision, workItemGeneration: base.workItemGeneration }, value })
      }}
      onReset={() => {
        // A removal whose answer was lost is sent as it was, so the retry answers for that save even
        // after the periodic read moved the state an edit starts from.
        if (unconfirmed?.limitMicroUsd === null) save(unconfirmed)
        else if (base) save(createWorkItemAgentCostLimitChange(null, base))
      }}
      onRetry={() => {
        void query.mutate()
      }}
      onSave={() => {
        if (request) save(request)
      }}
    />
  )
}
