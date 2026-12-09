import {
  PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  type ProjectAgentPolicy,
  type UpdateProjectAgentPolicyRequest,
} from '@mukuroji/contracts'

/**
 * Returns the policy a Project uses before one was saved: every runtime is allowed.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns Policy at revision 0 with an empty allowlist.
 */
export function createDefaultProjectAgentPolicy(teamId: string, projectId: string): ProjectAgentPolicy {
  return {
    schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
    teamId,
    projectId,
    revision: 0,
    allowedRuntimes: [],
  }
}

/**
 * Builds the policy a save commits.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @param update - Validated save with its runtimes already in contract order.
 * @param actorMemberKey - Editor.
 * @param now - Save time.
 * @returns Policy at the next revision.
 */
export function createSavedProjectAgentPolicy(
  teamId: string,
  projectId: string,
  update: UpdateProjectAgentPolicyRequest,
  actorMemberKey: string,
  now: Date,
): ProjectAgentPolicy {
  return {
    schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
    teamId,
    projectId,
    revision: update.expectedRevision + 1,
    allowedRuntimes: [...update.allowedRuntimes],
    updatedAt: now.toISOString(),
    updatedBy: actorMemberKey,
  }
}

/**
 * Tells whether a committed policy save carried the same values as a retry, so the retry replays
 * that save instead of failing its revision check.
 *
 * @param saved - Policy the earlier save committed.
 * @param update - Retried update.
 * @returns Whether the retry replays that save.
 */
export function isSameProjectAgentPolicySave(
  saved: ProjectAgentPolicy,
  update: UpdateProjectAgentPolicyRequest,
): boolean {
  return saved.revision === update.expectedRevision + 1 &&
    saved.allowedRuntimes.length === update.allowedRuntimes.length &&
    saved.allowedRuntimes.every((runtime, index) => runtime === update.allowedRuntimes[index])
}
