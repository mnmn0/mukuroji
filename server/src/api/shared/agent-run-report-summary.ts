import { FACTORY_BOARD_REPORT_EXCERPT_MAX_LENGTH, type FactoryBoardReportSummary } from '@mukuroji/contracts'
import { createAgentRunReportCommentBody, toAgentRunReport, type StoredAgentRun, type StoredAgentRunReport } from '../../modules/agent-runs'
import { createWorkItemCollaborationEntityKey } from '../../modules/collaboration'
import { workItemDependencies } from './app-dependencies'

/**
 * Removes the agent label the server put in front of a report message and shortens the rest.
 *
 * @param body - Current comment body.
 * @param agentName - Agent name of the run.
 * @returns Excerpt, or undefined when nothing remains.
 */
function toReportExcerpt(body: string, agentName: string): string | undefined {
  const label = createAgentRunReportCommentBody(agentName, '')
  const message = (body.startsWith(label) ? body.slice(label.length) : body).trim()
  if (message === '') return undefined
  return [...message].slice(0, FACTORY_BOARD_REPORT_EXCERPT_MAX_LENGTH).join('')
}

/**
 * Summarizes one report of a run with the start of its comment, for the Factory board and the Run
 * history. The comment is read at request time, so an edited or deleted comment never shows its
 * earlier text.
 *
 * @param run - Run the report belongs to.
 * @param stored - Stored report of the run.
 * @returns Report summary; it has no excerpt when the comment was deleted or holds only the label.
 */
export async function summarizeAgentRunReport(
  run: Pick<StoredAgentRun, 'directoryId' | 'teamId' | 'workItemId' | 'agentName'>,
  stored: StoredAgentRunReport,
): Promise<FactoryBoardReportSummary> {
  const report = toAgentRunReport(stored)
  const comment = await workItemDependencies.collaboration.getCommentSnapshot({
    entityKey: createWorkItemCollaborationEntityKey(run.directoryId, run.teamId, run.workItemId),
    commentId: report.commentId,
  })
  const excerpt = comment && comment.deletedAt === undefined ? toReportExcerpt(comment.bodyMarkdown, run.agentName) : undefined
  const verificationCounts = { passed: 0, failed: 0, skipped: 0 }
  for (const verification of report.verifications) verificationCounts[verification.status] += 1
  return {
    runId: report.runId,
    sequence: report.sequence,
    kind: report.kind,
    createdAt: report.createdAt,
    ...(excerpt === undefined ? {} : { excerpt }),
    verificationCounts,
    artifactCount: report.artifacts.length,
    ...(report.changedFileCount === undefined ? {} : { changedFileCount: report.changedFileCount }),
  }
}
