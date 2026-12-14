import type {
  CanonicalWorkItem,
  WorkItemScheduleChangePreview,
  WorkItemScheduleOperation,
} from '@mukuroji/contracts'
import { useCallback, useRef } from 'react'
import { confirmTeamIssueSchedule, previewTeamIssueSchedule } from '../../../issues/api/workItems'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'

/** Options of {@link usePlanScheduleChange}. */
export type PlanScheduleChangeOptions = {
  /** Bearer token of the current session; without it no change is sent. */
  accessToken: string | undefined
  /** Applies the enterprise-session policy to one request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Reads the plan again after a confirmed change or a stale preview. */
  refresh: () => void
}

/** Preview and confirmation of one bar change on the plan. */
export type PlanScheduleChange = {
  /** Asks the server what one schedule operation would change, without changing anything. */
  preview: (workItem: CanonicalWorkItem, operation: WorkItemScheduleOperation) => Promise<WorkItemScheduleChangePreview>
  /** Applies a previewed operation, then reads the plan again. */
  confirm: (
    workItem: CanonicalWorkItem,
    operation: WorkItemScheduleOperation,
    preview: WorkItemScheduleChangePreview,
  ) => Promise<void>
}

/**
 * Moves or resizes one Work Item's schedule from the plan: the server previews the change and
 * every dependent Work Item it pushes, and the same change is confirmed against the revisions
 * the preview read.
 *
 * @param options - Session, session policy, and how to read the plan again.
 * @returns Preview and confirmation callbacks.
 */
export function usePlanScheduleChange({
  accessToken,
  guardEnterpriseSession,
  refresh,
}: PlanScheduleChangeOptions): PlanScheduleChange {
  const runner = useRef(createMutationRequestRunner()).current

  const preview = useCallback(async (workItem: CanonicalWorkItem, operation: WorkItemScheduleOperation) => {
    if (!accessToken) throw new Error('No session')
    try {
      return await guardEnterpriseSession(previewTeamIssueSchedule(
        workItem.teamId,
        workItem.id,
        accessToken,
        { expectedRevision: workItem.revision, operation },
      ))
    } catch (error) {
      // A stale revision means the plan shows an old line, so it is read again.
      refresh()
      throw error
    }
  }, [accessToken, guardEnterpriseSession, refresh])

  const confirm = useCallback(async (
    workItem: CanonicalWorkItem,
    operation: WorkItemScheduleOperation,
    changePreview: WorkItemScheduleChangePreview,
  ) => {
    if (!accessToken) throw new Error('No session')
    const { planningRevision, relationGraphRevision } = changePreview
    if (planningRevision === undefined || relationGraphRevision === undefined) {
      throw new Error('The preview did not name the revisions it read')
    }
    try {
      await guardEnterpriseSession(runner.run(
        `plan:schedule:confirm:${workItem.teamId}:${workItem.id}`,
        JSON.stringify([
          changePreview.expectedRevision,
          changePreview.evaluatedRevisions,
          changePreview.impacts,
          planningRevision,
          relationGraphRevision,
          operation,
        ]),
        (context) => confirmTeamIssueSchedule(
          workItem.teamId,
          workItem.id,
          accessToken,
          {
            confirmed: true,
            expectedEvaluatedRevisions: changePreview.evaluatedRevisions,
            expectedImpacts: changePreview.impacts,
            expectedPlanningRevision: planningRevision,
            expectedRelationGraphRevision: relationGraphRevision,
            expectedRevision: changePreview.expectedRevision,
            operation,
          },
          context,
        ),
      ))
    } finally {
      refresh()
    }
  }, [accessToken, guardEnterpriseSession, refresh, runner])

  return { preview, confirm }
}
