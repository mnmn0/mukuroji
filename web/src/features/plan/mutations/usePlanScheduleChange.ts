import type {
  CanonicalWorkItem,
  WorkItemScheduleChangePreview,
  WorkItemScheduleOperation,
} from '@mukuroji/contracts'
import { useCallback, useRef } from 'react'
import { TeamIssuesApiError } from '../../../issues/api/errors'
import { confirmTeamIssueSchedule, previewTeamIssueSchedule } from '../../../issues/api/workItems'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'

/** Options of {@link usePlanScheduleChange}. */
export type PlanScheduleChangeOptions = {
  /** Bearer token of the current session; without it no change is sent. */
  accessToken: string | undefined
  /** Applies the enterprise-session policy to one request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Reads the plan again after a confirmed change or a stale preview; settles once it is read. */
  refresh: () => Promise<void>
}

/** Preview and confirmation of one bar change on the plan. */
export type PlanScheduleChange = {
  /** Asks the server what one schedule operation would change, without changing anything. */
  preview: (workItem: CanonicalWorkItem, operation: WorkItemScheduleOperation) => Promise<WorkItemScheduleChangePreview>
  /**
   * Applies a previewed operation, then reads the plan again and settles once it is read, so the
   * lines are never edited again from their old dates. Rejects with
   * {@link PlanSchedulePreviewStaleError} when the Work Items changed after the preview.
   */
  confirm: (
    workItem: CanonicalWorkItem,
    operation: WorkItemScheduleOperation,
    preview: WorkItemScheduleChangePreview,
  ) => Promise<void>
}

/** Server codes that mean the preview no longer matches the Work Items, so confirming it again cannot succeed. */
const stalePreviewCodes: ReadonlySet<string> = new Set([
  'WorkItemRevisionConflict',
  'WorkItemSchedulePreviewStale',
  'PlanningRevisionConflict',
  'PlanningWorkItemChanged',
  'WorkItemRelationGraphConflict',
  'WorkItemAuthorizationChanged',
  'WorkItemScheduleDependencyConflict',
  'WorkItemScheduleCascadeConflict',
])

/** A confirmation the server refused because the Work Items changed after the preview. */
export class PlanSchedulePreviewStaleError extends Error {
  /** Server error code that made the preview stale. */
  readonly code: string

  /**
   * Wraps the server's refusal.
   *
   * @param code - Server error code.
   * @param options - The original error, as the cause.
   */
  constructor(code: string, options: ErrorOptions) {
    super('The schedule preview is stale', options)
    this.name = 'PlanSchedulePreviewStaleError'
    this.code = code
  }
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
      void refresh()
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
    } catch (error) {
      // The same preview would be refused again, so the change has to start over.
      if (error instanceof TeamIssuesApiError && error.code && stalePreviewCodes.has(error.code)) {
        throw new PlanSchedulePreviewStaleError(error.code, { cause: error })
      }
      throw error
    } finally {
      await refresh().catch(() => undefined)
    }
  }, [accessToken, guardEnterpriseSession, refresh, runner])

  return { preview, confirm }
}
