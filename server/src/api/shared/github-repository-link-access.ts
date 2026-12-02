import { canReadSlackChannelTarget } from './slack-channel-target-access'
import type { WorkspacePrincipal } from './project-access'

/**
 * Reports whether the caller is at least a viewer of a GitHub repository link's Team, and of its
 * Project when the link names one (ADR 0128). Enterprise roles are evaluated at the link's own
 * Team or Project, the same way as a Slack channel's target.
 *
 * @param principal - Caller.
 * @param link - Current repository link.
 * @param link.teamId - Linked Team.
 * @param link.projectId - Linked Project, if any.
 * @returns Whether the caller may read the repository's ingested activity.
 */
export async function canReadGitHubRepositoryLink(
  principal: WorkspacePrincipal,
  link: { teamId: string, projectId?: string },
): Promise<boolean> {
  return await canReadSlackChannelTarget(principal, link.projectId === undefined
    ? { kind: 'team', teamId: link.teamId }
    : { kind: 'project', teamId: link.teamId, projectId: link.projectId })
}
