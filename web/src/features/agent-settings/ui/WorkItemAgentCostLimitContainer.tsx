import { useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import { createWorkItemAgentCostLimitRequest, readWorkItemAgentCostLimitDisplay } from '../model/workItemAgentCostLimit'
import { formatWorkItemCostLimitInput } from '../model/workItemCostLimitInput'
import { useSaveWorkItemAgentCostLimit } from '../mutations/useSaveWorkItemAgentCostLimit'
import { useWorkItemAgentCostLimit } from '../queries/useWorkItemAgentCostLimit'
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

/** The amount a manager typed, with the revision the edit started from. */
type WorkItemAgentCostLimitDraftState = {
  /** Revision the edit started from, sent as `expectedRevision`. */
  baseRevision: number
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
  const baseRevision = draftState?.baseRevision ?? state?.revision ?? 0
  const request = createWorkItemAgentCostLimitRequest(draft, baseRevision)

  /**
   * Saves a limit and, unless the save failed for a reason the manager can retry as typed, starts
   * the next edit from the state the server returned or reloaded. The amount cannot be edited while
   * the save is pending, so no newer edit is discarded here.
   *
   * @param limitMicroUsd - The Work Item's own limit, or `null` to follow the Team limit.
   */
  const save = (limitMicroUsd: number | null) => {
    void saving.save({ expectedRevision: baseRevision, limitMicroUsd }).then((outcome) => {
      // An archived Team or Project refuses the save against state a reload does not change, so the
      // amount stays as typed and saves once that Team or Project is restored, like any other retry.
      if (outcome && outcome.kind !== 'error' && outcome.kind !== 'invalid' && outcome.kind !== 'scope-archived') {
        setDraftState(undefined)
      }
    })
  }

  return (
    <WorkItemAgentCostLimitBlock
      canSave={request !== undefined && request.limitMicroUsd !== ownLimitMicroUsd}
      display={display}
      draft={draft}
      feedback={saving.feedback}
      hasLoadError={query.error !== undefined}
      invalid={draft.trim() !== '' && request === undefined}
      isSaving={saving.isSaving}
      locale={locale}
      onDraftChange={(value) => {
        saving.clearFeedback()
        setDraftState({ baseRevision, value })
      }}
      onReset={() => save(null)}
      onRetry={() => {
        void query.mutate()
      }}
      onSave={() => {
        if (request) save(request.limitMicroUsd)
      }}
    />
  )
}
