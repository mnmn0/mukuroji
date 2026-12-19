import { afterEach, describe, expect, test } from 'bun:test'
import { createApiTestHarness } from './test-support/api-test-harness'
import { createCanonicalPublicAgentRunService } from './api-router'
import {
  InMemoryAgentRunStore,
  InMemoryTransactionCanceledError,
  createActiveAgentRun,
  createDefaultAgentSettings,
  finishAgentRun,
  hashAgentInstanceId,
  readStartAgentRunRequest,
  type StoredAgentRun,
} from '../modules/agent-runs'
import { createAgentRunFenceConflictError } from '../modules/work-items/adapter-out/dynamodb/work-item-client'
import type { AuthenticatedDeveloperCredential } from '../modules/developer-platform/application/ports'

const {
  app,
  configureFakeProjectClients,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

const workspaceId = 'user#demo@example.com'
const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const credential: AuthenticatedDeveloperCredential = {
  kind: 'api-key',
  workspaceId,
  credentialId: 'agent-key',
  subjectUserId: 'demo@example.com',
  scopes: ['work-items:read', 'work-items:write'],
}

/**
 * Configures a Work Item assigned to the caller in Project `refero`, with a Project `secret` the
 * caller cannot see.
 *
 * @param overrides - Fixture options.
 * @returns The Agent Run store and the mutable Project client options.
 */
function configureProjectWorkItem(overrides: {
  /** Team role of the caller. */
  role?: 'member' | 'manager' | 'viewer'
  /** Project role of the caller on `refero`; omitted leaves the caller without a Project grant. */
  projectRole?: 'viewer' | 'member' | 'manager'
  /** Status category the detail read returns. */
  statusCategory?: 'unstarted' | 'started'
  /** Runs just before the fenced update applies its Agent Run items, to simulate a concurrent write. */
  beforeCommit?: () => void
} = {}) {
  const store = new InMemoryAgentRunStore()
  const projectOptions: NonNullable<Parameters<typeof configureFakeProjectClients>[1]> = {
    directoryId: workspaceId,
    role: overrides.role ?? 'member',
    workspaceRole: 'member',
    detailAssigneeUserId: 'demo@example.com',
    detailWorkflowStatusId: overrides.statusCategory === 'started' ? 'in-progress' : 'todo',
    detailStatusCategory: overrides.statusCategory ?? 'unstarted',
    detailAssignedProjectId: 'refero',
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }],
    ...(overrides.projectRole === undefined
      ? {}
      : { projectAccesses: [{ projectId: 'refero', role: overrides.projectRole }] }),
    /**
     * Applies the Agent Run items of a fenced Work Item update to the in-memory store.
     *
     * @param input - Fenced update the route committed.
     */
    issueUpdateHook(input) {
      const items = input.agentRunTransactItems ?? []
      overrides.beforeCommit?.()
      try {
        store.applyTransactItems(items)
      } catch (error) {
        if (error instanceof InMemoryTransactionCanceledError) throw createAgentRunFenceConflictError()
        throw error
      }
    },
  }
  configureFakeProjectClients(true, projectOptions)
  setTestAppDependencies({
    agentRuns: store,
    transactions: {
      /**
       * Returns the idempotency receipt write of the mutation.
       *
       * @returns The receipt write.
       */
      async prepareIdempotencyCompletionTransactWrite() {
        return { transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { receipt: true } } } }
      },
    },
  })
  return { store, projectOptions }
}

/**
 * Creates a run of another instance of the same member that claims the Work Item.
 *
 * @param store - Store the run is seeded into.
 * @param instanceId - Raw instance ID of the holder.
 * @param startedAt - Start time, used to make the lease expire.
 * @returns The seeded run.
 */
function seedHeldRun(store: InMemoryAgentRunStore, instanceId: string, startedAt = new Date()): StoredAgentRun {
  const run = createActiveAgentRun({
    directoryId: workspaceId,
    teamId: 'core-team',
    workItemId: 'task-1',
    workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
    assigneeUserId: 'demo@example.com',
    start: readStartAgentRunRequest({
      expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId,
    }),
    credentialId: 'agent-key',
    startRevision: 1,
    leaseMinutes: 30,
    now: startedAt,
    runId: 'run_00000000-0000-4000-8000-000000000001',
  })
  store.seed(run)
  return run
}

/**
 * Saves a Project agent policy directly in the store.
 *
 * @param store - Store that holds the policy.
 * @param allowedRuntimes - Runtimes the Project allows.
 * @param projectId - Project the policy belongs to.
 */
async function savePolicy(
  store: InMemoryAgentRunStore,
  allowedRuntimes: ('claude-code' | 'codex' | 'kiro' | 'other')[],
  projectId = 'refero',
) {
  await store.saveProjectAgentPolicy(
    workspaceId, 'core-team', projectId, { expectedRevision: 0, allowedRuntimes },
    'pm@example.com', new Date(), `seed-${projectId}`,
  )
}

describe('Project agent policy route', () => {
  test('returns the default policy read-only to a Team member who can see the Project', async () => {
    configureProjectWorkItem({ role: 'member', projectRole: 'viewer' })
    const response = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', { headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      schemaVersion: 1, teamId: 'core-team', projectId: 'refero', revision: 0, allowedRuntimes: [], canEdit: false,
    })
  })

  test('hides a Project the caller cannot see behind the same 404 as a Project of another Team', async () => {
    configureProjectWorkItem({ role: 'member', projectRole: 'viewer' })
    const hidden = await app.request('http://localhost/api/teams/core-team/projects/secret/agent-policy', { headers })
    expect(hidden.status).toBe(404)
    const missing = await app.request('http://localhost/api/teams/core-team/projects/absent/agent-policy', { headers })
    expect(missing.status).toBe(404)
    expect(await hidden.json()).toEqual(await missing.json())
  })

  test('saves the policy for a Project manager with revision CAS and reports a stale revision', async () => {
    const { store } = configureProjectWorkItem({ role: 'member', projectRole: 'manager' })
    const read = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', { headers })
    expect(await read.json()).toMatchObject({ canEdit: true })

    const saved = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 0, allowedRuntimes: ['other', 'codex'] }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ revision: 1, allowedRuntimes: ['codex', 'other'], canEdit: true })
    expect(await store.getProjectAgentPolicy(workspaceId, 'core-team', 'refero'))
      .toMatchObject({ revision: 1, allowedRuntimes: ['codex', 'other'], updatedBy: 'demo@example.com' })

    const stale = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 0, allowedRuntimes: ['kiro'] }),
    })
    expect(stale.status).toBe(409)
  })

  test('refuses a save by a Team member who is not a Project manager, and an invalid body', async () => {
    configureProjectWorkItem({ role: 'member', projectRole: 'member' })
    const refused = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: 0, allowedRuntimes: [] }),
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'ProjectAgentPolicyForbidden' })

    configureProjectWorkItem({ role: 'member', projectRole: 'manager' })
    for (const body of [
      { expectedRevision: 0, allowedRuntimes: ['cursor'] },
      { expectedRevision: -1, allowedRuntimes: [] },
      { expectedRevision: 0, allowedRuntimes: [], canEdit: true },
    ]) {
      const invalid = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
        method: 'PUT', headers, body: JSON.stringify(body),
      })
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ code: 'validation_failed' })
    }
  })

  test('replays a save retried with the same Idempotency-Key', async () => {
    configureProjectWorkItem({ role: 'member', projectRole: 'manager' })
    const body = JSON.stringify({ expectedRevision: 0, allowedRuntimes: ['codex'] })
    const saveHeaders = { ...headers, 'Idempotency-Key': 'policy-retry' }
    const first = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
      method: 'PUT', headers: saveHeaders, body,
    })
    const retry = await app.request('http://localhost/api/teams/core-team/projects/refero/agent-policy', {
      method: 'PUT', headers: saveHeaders, body,
    })
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual(await first.json())
  })
})

describe('Project agent runtime policy enforcement', () => {
  /**
   * Starts a run on the Work Item with one runtime.
   *
   * @param runtime - Runtime of the caller.
   * @param key - Idempotency key.
   * @returns The start response.
   */
  function start(runtime: 'claude-code' | 'codex', key: string) {
    const service = createCanonicalPublicAgentRunService()
    return runWithTestAppDependencies(() => service.start(
      credential, 'core-team', 'task-1',
      readStartAgentRunRequest({
        expectedRevision: 1, workflowStatusId: 'in-progress', runtime, agentName: 'Agent', instanceId: 'laptop-1',
      }),
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
  }

  test('refuses a start whose runtime the Work Item\'s Project does not allow', async () => {
    const { store } = configureProjectWorkItem()
    await savePolicy(store, ['codex'])
    await expect(start('claude-code', 'blocked')).rejects.toMatchObject({
      reason: 'runtime_not_allowed', status: 403, pointer: '/runtime',
    })
    // The refusal names the allowed runtimes without leaking anything else about the Project.
    await expect(start('claude-code', 'blocked-2')).rejects.toMatchObject({ message: expect.stringContaining('codex') })
    const started = await start('codex', 'allowed')
    expect(started.run).toMatchObject({ workItemId: 'task-1', runtime: 'codex', state: 'active' })
  })

  test('allows every runtime while the Project saved no policy or an empty allowlist', async () => {
    const { store } = configureProjectWorkItem()
    expect((await start('claude-code', 'no-policy')).run).toMatchObject({ runtime: 'claude-code' })
    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    await savePolicy(store, [])
    expect((await start('codex', 'empty-policy')).run).toMatchObject({ runtime: 'codex' })
  })

  test('fences the start on the policy revision read before the transaction', async () => {
    const narrowed = { current: false }
    const { store } = configureProjectWorkItem({
      /** Narrows the policy after the start was authorized and before it commits. */
      beforeCommit() {
        if (narrowed.current) return
        narrowed.current = true
        void store.saveProjectAgentPolicy(
          workspaceId, 'core-team', 'refero', { expectedRevision: 0, allowedRuntimes: ['codex'] },
          'pm@example.com', new Date(), 'narrow',
        )
      },
    })
    // The run was authorized against the open policy, but the fence fails and the refusal explains why.
    await expect(start('claude-code', 'narrowed')).rejects.toMatchObject({ reason: 'runtime_not_allowed' })
    expect(store.state.claims.get(`${workspaceId}|core-team|task-1`)).toBeUndefined()
  })

  test('refuses a resume and a take over whose runtime the Project does not allow', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = configureProjectWorkItem({ statusCategory: 'started' })
    await savePolicy(store, ['codex'])
    const paused = seedHeldRun(store, 'laptop-1')
    store.state.runs.set(
      `${workspaceId}|core-team|${paused.runId}`,
      finishAgentRun(paused, 'paused', 'agent', new Date()),
    )
    store.state.claims.delete(`${workspaceId}|core-team|task-1`)
    /**
     * Resumes the Work Item with one runtime.
     *
     * @param runtime - Runtime of the caller.
     * @param key - Idempotency key.
     * @returns The resume response.
     */
    const resume = (runtime: 'claude-code' | 'codex', key: string) => runWithTestAppDependencies(() => service.resume(
      credential, 'core-team', 'task-1',
      { expectedRevision: 1, runtime, agentName: 'Agent', instanceIdHash: hashAgentInstanceId('laptop-2') },
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(resume('claude-code', 'resume-blocked')).rejects.toMatchObject({ reason: 'runtime_not_allowed' })
    expect((await resume('codex', 'resume-allowed')).run).toMatchObject({ runtime: 'codex' })

    // A stalled run of the same member can be taken over, but only with an allowed runtime.
    const { store: takeOverStore } = configureProjectWorkItem({ statusCategory: 'started' })
    await savePolicy(takeOverStore, ['codex'])
    takeOverStore.state.settings.set(`${workspaceId}|core-team`, {
      ...createDefaultAgentSettings('core-team'), revision: 1, allowTakeoverAfterLeaseExpiry: true,
      updatedAt: new Date().toISOString(), updatedBy: 'manager@example.com',
    })
    const stalled = seedHeldRun(takeOverStore, 'laptop-1', new Date(Date.now() - 7_200_000))
    /**
     * Takes the stalled run over with one runtime.
     *
     * @param runtime - Runtime of the caller.
     * @param key - Idempotency key.
     * @returns The take over response.
     */
    const takeOver = (runtime: 'claude-code' | 'codex', key: string) => runWithTestAppDependencies(() => service.takeOver(
      credential, 'core-team', 'task-1', stalled.runId,
      { runtime, agentName: 'Agent', instanceIdHash: hashAgentInstanceId('laptop-3') },
      { requestId: key, idempotencyKey: key },
      { credentialId: 'agent-key', idempotencyKey: key, requestFingerprint: 'fp', reservationId: 'reservation' },
    ))
    await expect(takeOver('claude-code', 'take-over-blocked')).rejects.toMatchObject({ reason: 'runtime_not_allowed' })
    expect((await takeOver('codex', 'take-over-allowed')).run).toMatchObject({ runtime: 'codex' })
  })

  test('names the narrowed Projects the caller can see in the agent context', async () => {
    const service = createCanonicalPublicAgentRunService()
    const { store } = configureProjectWorkItem({ role: 'member', projectRole: 'viewer' })
    await savePolicy(store, ['codex'])
    await savePolicy(store, ['claude-code'], 'secret')
    await savePolicy(store, [], 'open')
    const context = await runWithTestAppDependencies(() => service.getContext(credential, 'core-team'))
    // A Project the caller cannot see, and one that allows every runtime, are both left out.
    expect(context.projectAllowedRuntimes).toEqual({ refero: ['codex'] })
  })
})
