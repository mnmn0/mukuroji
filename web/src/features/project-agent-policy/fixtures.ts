import {
  AGENT_RUN_SCHEMA_VERSION,
  PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  type AgentRunHistoryEntry,
  type ProjectAgentPolicyResponse,
} from '@mukuroji/contracts'

/** Saved policy of the Storybook Project, editable by the viewer. */
export const projectAgentPolicyFixture: ProjectAgentPolicyResponse = {
  schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  teamId: 'team-platform',
  projectId: 'project-api',
  revision: 3,
  allowedRuntimes: ['claude-code', 'codex'],
  updatedAt: '2026-11-30T09:00:00.000Z',
  updatedBy: 'pm@example.com',
  canEdit: true,
}

/** Default policy of a Project that never saved one. */
export const projectAgentPolicyDefaultFixture: ProjectAgentPolicyResponse = {
  schemaVersion: PROJECT_AGENT_POLICY_SCHEMA_VERSION,
  teamId: 'team-platform',
  projectId: 'project-console',
  revision: 0,
  allowedRuntimes: [],
  canEdit: true,
}

/**
 * Builds one finished run of the Storybook Project.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One Run history entry.
 */
function createRun(overrides: Partial<AgentRunHistoryEntry>): AgentRunHistoryEntry {
  return {
    schemaVersion: AGENT_RUN_SCHEMA_VERSION,
    runId: 'run_00000000-0000-4000-8000-000000000001',
    teamId: 'team-platform',
    workItemId: 'item-1',
    assigneeUserId: 'dev@example.com',
    runtime: 'codex',
    agentName: 'Codex',
    state: 'finished',
    outcome: 'completed',
    startRevision: 4,
    leaseMinutes: 45,
    startedAt: '2026-11-29T08:00:00.000Z',
    lastHeartbeatAt: '2026-11-29T09:00:00.000Z',
    leaseExpiresAt: '2026-11-29T09:45:00.000Z',
    stalled: false,
    finishedAt: '2026-11-29T09:00:00.000Z',
    finishedBy: 'agent',
    reportCount: 2,
    workItemTitle: 'Publish the agent context',
    projectId: 'project-api',
    ...overrides,
  }
}

/** Finished runs of the Storybook Project, as the Run history returns them. */
export const projectAgentActivityRunsFixture: readonly AgentRunHistoryEntry[] = [
  createRun({}),
  createRun({
    runId: 'run_00000000-0000-4000-8000-000000000002',
    agentName: 'Codex nightly',
    finishedAt: '2026-11-28T18:30:00.000Z',
  }),
  createRun({
    runId: 'run_00000000-0000-4000-8000-000000000003',
    runtime: 'claude-code',
    agentName: 'Claude Code',
    finishedAt: '2026-11-30T11:15:00.000Z',
  }),
]
