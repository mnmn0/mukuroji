import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import {
  AGENT_RUN_DISPATCH_BLOCKED_REASONS,
  type AgentRunDispatchBlockedReason,
  type EnterpriseRoleAssignment,
} from '@mukuroji/contracts'
import {
  InMemoryAgentRunStore,
  createActiveAgentRun,
  createAgentRunCommitConflictError,
  createDefaultAgentSettings,
  readStartAgentRunRequest,
  type WorkItemGeneration,
} from '../modules/agent-runs'
import { createInMemoryDeveloperPlatformAdapters } from '../modules/developer-platform/adapter-out/in-memory/developer-platform-adapters'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import {
  GitHubIntegrationError,
  InMemoryGitHubIntegrationStore,
  type GitHubRepositoryLinkRecord,
} from '../modules/github-integration'
import { normalizeAuditEvent, type AuditEventV1 } from '../modules/audit'
import { ProjectDataError } from '../modules/directory'
import { decideAgentDispatchSendBefore } from './routes/web-agent-run-dispatch-service'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

/** `WEB_APP_ORIGINS` before the tests, restored after each one. */
const originalWebAppOrigins = process.env['WEB_APP_ORIGINS']

afterEach(() => {
  setSystemTime()
  resetTestApp()
  if (originalWebAppOrigins === undefined) delete process.env['WEB_APP_ORIGINS']
  else process.env['WEB_APP_ORIGINS'] = originalWebAppOrigins
})

const workspaceId = 'user#demo@example.com'
const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }
const optionsUrl = 'http://localhost/api/teams/core-team/work-items/task-1/agent-runs/dispatch-options'
const dispatchesUrl = 'http://localhost/api/teams/core-team/work-items/task-1/agent-runs/dispatches'

/**
 * Creation generation of `task-1` as the fake Project clients return it: the creation time and the key
 * that together name one creation under a reusable Work Item ID (ADR 0149).
 */
const workItemGeneration: WorkItemGeneration = { createdAt: '2026-06-08T00:00:00.000Z', key: 'CORE-1' }

/**
 * Builds a repository link of the Workspace.
 *
 * @param repositoryId - GitHub repository ID.
 * @param repository - `owner/repo`.
 * @param teamId - Linked Team.
 * @param projectId - Linked Project, if any.
 * @returns The link.
 */
function link(repositoryId: string, repository: string, teamId = 'core-team', projectId?: string): GitHubRepositoryLinkRecord {
  return {
    installationId: '7',
    repositoryId,
    repository,
    private: true,
    teamId,
    ...(projectId === undefined ? {} : { projectId }),
    revision: 1,
    linkedAt: '2026-12-01T00:00:00.000Z',
  }
}

/**
 * Builds the key of a link in the in-memory GitHub integration store.
 *
 * @param repositoryId - GitHub repository ID.
 * @returns The key.
 */
function linkKey(repositoryId: string): string {
  return `${workspaceId}\0${repositoryId}`
}

/** One `repository_dispatch` the fake dispatcher received. */
type SentDispatch = {
  /** Repository the event was sent to. */
  repository: string
  /** Installation whose token sent it. */
  installationId: string
  /** `event_type`. */
  eventType: string
  /** `client_payload`. */
  payload: Readonly<Record<string, string>>
}

/**
 * Configures a Work Item `task-1` (`CORE-1`) in Project `refero`, the GitHub App, and the stores.
 *
 * @param overrides - Fixture options.
 * @returns The Agent Run store and the dispatches GitHub received.
 */
function configureDispatch(overrides: {
  /** Assignee of the Work Item; the caller by default. */
  assignee?: string
  /** Status category of the Work Item. */
  statusCategory?: 'backlog' | 'unstarted' | 'started'
  /** Whether the deployment has a GitHub App. */
  appConfigured?: boolean
  /** Workspace the deployment's GitHub App serves. */
  appWorkspaceId?: string
  /** Repository links of the Workspace. */
  links?: GitHubRepositoryLinkRecord[]
  /** Runs when GitHub receives a dispatch, to simulate a refusal. */
  send?: () => Promise<void>
  /** Whether the Work Item is missing. */
  missing?: boolean
  /** Current name GitHub resolves for the repository; the linked name by default. */
  currentName?: string
  /** Project role of the caller; `member` by default. */
  role?: 'member' | 'viewer'
  /** Projects the caller can access, instead of every Project of the Team. */
  projectAccesses?: Array<{
    /** Project ID. */
    projectId: string
    /** Role on the Project. */
    role: 'member' | 'viewer'
  }>
  /** `WEB_APP_ORIGINS` of the deployment; null leaves it unset. */
  webAppOrigins?: string | null
  /** Whether the Work Item is outside any Project. */
  unassigned?: boolean
  /** Whether the Work Item is archived. */
  archived?: boolean
  /** Origin of the Work Item's text; a member wrote it by default. */
  origin?: { kind: 'external-request'; channel: 'form' }
  /** Projects of the Team; `refero` and `secret` by default. */
  teamProjects?: Array<{
    /** Project ID. */
    id: string
    /** Project name. */
    name: string
    /** Display tone. */
    tone: 'blue' | 'green'
  }>
} = {}) {
  const store = new InMemoryAgentRunStore()
  if (overrides.webAppOrigins === null) delete process.env['WEB_APP_ORIGINS']
  else process.env['WEB_APP_ORIGINS'] = overrides.webAppOrigins ?? 'https://mukuroji.example.com'
  configureFakeProjectClients(true, {
    directoryId: workspaceId,
    role: overrides.role ?? 'member',
    workspaceRole: 'member',
    detailAssigneeUserId: overrides.assignee ?? 'demo@example.com',
    detailWorkflowStatusId: overrides.statusCategory === 'started' ? 'in-progress' : 'todo',
    detailStatusCategory: overrides.statusCategory ?? 'unstarted',
    detailAssignedProjectId: 'refero',
    detailKeys: { 'task-1': 'CORE-1' },
    teamProjects: overrides.teamProjects ??
      [{ id: 'refero', name: 'Refero', tone: 'blue' }, { id: 'secret', name: 'Secret', tone: 'green' }],
    ...(overrides.missing ? { detailMissingIssueIds: ['task-1'] } : {}),
    ...(overrides.projectAccesses === undefined ? {} : { projectAccesses: overrides.projectAccesses }),
    ...(overrides.unassigned ? { unassignedIssue: true } : {}),
    ...(overrides.archived ? { detailArchivedIssueIds: ['task-1'] } : {}),
    ...(overrides.origin ? { detailOrigin: overrides.origin } : {}),
  })
  const links = new InMemoryGitHubIntegrationStore()
  for (const record of overrides.links ?? [link('42', 'acme/app')]) {
    links.links.set(linkKey(record.repositoryId), record)
  }
  const sent: SentDispatch[] = []
  const integration = getTestAppDependencies().workItems.githubIntegration
  setTestAppDependencies({
    agentRuns: store,
    apiKeys: createInMemoryDeveloperPlatformAdapters().apiKeys,
    githubIntegration: {
      ...integration,
      workspaceId: overrides.appWorkspaceId ?? workspaceId,
      store: links,
      credentials: {
        /**
         * Returns credentials unless the App is not configured.
         *
         * @returns The credentials, or null.
         */
        async read() {
          return overrides.appConfigured === false
            ? null
            : { appId: '1', privateKey: 'unused', webhookSecrets: ['unused'] }
        },
      },
      dispatcher: {
        /**
         * Records the dispatch, then runs the fixture's refusal, if any.
         *
         * @param reference - Repository.
         * @param eventType - Event type.
         * @param payload - Client payload.
         * @returns The name GitHub resolves for the repository.
         */
        async dispatchRepositoryEvent(reference, eventType, payload) {
          sent.push({ repository: reference.repository, installationId: reference.installationId, eventType, payload })
          await overrides.send?.()
          return overrides.currentName ?? reference.repository
        },
        /**
         * Reads the name GitHub resolves for the repository.
         *
         * @param reference - Repository.
         * @returns The current name.
         */
        async readRepositoryName(reference) {
          return overrides.currentName ?? reference.repository
        },
      },
    },
  })
  return { store, links, sent }
}

/**
 * Runs a change to the repository links just before the dispatch commits, and makes the commit
 * honor its repository link check the way DynamoDB does: the in-memory Agent Run store accepts
 * checks on other tables unchanged.
 *
 * @param store - Agent Run store of the dispatch.
 * @param links - Repository links of the Workspace.
 * @param change - Change that races the dispatch.
 */
function raceRepositoryLinkChange(
  store: InMemoryAgentRunStore,
  links: InMemoryGitHubIntegrationStore,
  change: () => void,
): void {
  const commit = store.commit.bind(store)
  store.commit = async (items, fenceItemCount) => {
    store.commit = commit
    change()
    for (const item of items) {
      const recordKey = item.ConditionCheck?.Key?.['recordKey']
      if (typeof recordKey !== 'string' || !recordKey.startsWith('GITHUB_REPOSITORY#')) continue
      const current = links.links.get(linkKey(recordKey.slice('GITHUB_REPOSITORY#'.length)))
      if (current?.revision !== item.ConditionCheck?.ExpressionAttributeValues?.[':revision']) {
        throw createAgentRunCommitConflictError()
      }
    }
    return commit(items, fenceItemCount)
  }
}

/**
 * Builds a dispatch request body for the seeded Work Item, naming the generation the screen showed.
 *
 * @param repositoryId - Repository to dispatch to.
 * @returns Request body.
 */
function dispatchBody(repositoryId: string) {
  return { repositoryId, expectedCreatedAt: workItemGeneration.createdAt, expectedKey: workItemGeneration.key ?? null }
}

/**
 * Sends a dispatch request.
 *
 * @param idempotencyKey - Idempotency-Key header; omitted when undefined.
 * @param body - Request body.
 * @returns The response.
 */
async function postDispatch(idempotencyKey: string | undefined, body: unknown = dispatchBody('42')) {
  return app.request(dispatchesUrl, {
    method: 'POST',
    headers: { ...headers, ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }) },
    body: JSON.stringify(body),
  })
}

/**
 * Reads the dispatch options.
 *
 * @returns Status and body.
 */
async function readOptions(): Promise<{ status: number; body: unknown }> {
  const response = await app.request(optionsUrl, { headers })
  return { status: response.status, body: await response.json() }
}

/**
 * Ages every recorded dispatch past the minute after which a replay treats a `sending` one as
 * abandoned, as if the request that recorded it stopped a while ago.
 *
 * @param store - Agent Run store.
 */
function ageDispatches(store: InMemoryAgentRunStore): void {
  for (const [key, dispatch] of store.state.dispatches) {
    store.state.dispatches.set(key, { ...dispatch, createdAt: new Date(Date.now() - 2 * 60_000).toISOString() })
  }
}

/** Project accesses that let the caller edit Work Items of `refero` and only view those of `secret`. */
const editableReferoOnly = [
  { projectId: 'refero', role: 'member' },
  { projectId: 'secret', role: 'viewer' },
] as const satisfies Array<{
  /** Project ID. */
  projectId: string
  /** Role on the Project. */
  role: 'member' | 'viewer'
}>

/**
 * Wraps the Work Item read so the Work Item reads as moved to Project `secret`, as if an editor
 * moved it after the request authorized it.
 *
 * @param read - Work Item read of the fake Project client.
 * @returns The read that answers with the moved Work Item.
 */
function moveToSecret(
  read: ReturnType<typeof getTestAppDependencies>['workItems']['teamIssues']['getTeamIssueDetail'],
): typeof read {
  return async (...args) => {
    const detail = await read(...args)
    return { ...detail, issue: { ...detail.issue, assignedProjectId: 'secret' } }
  }
}

/**
 * Moves the clock past the minute after which a replay treats a `sending` dispatch as abandoned,
 * keeping every recorded dispatch as it is, so the replay settles the same reservation.
 */
function advanceClockPastSettle(): void {
  setSystemTime(new Date(Date.now() + 2 * 60_000))
}

/**
 * Seeds an active run of the caller that holds `task-1`.
 *
 * @param store - Agent Run store.
 */
function seedActiveRun(store: InMemoryAgentRunStore): void {
  store.seed(createActiveAgentRun({
    directoryId: workspaceId,
    teamId: 'core-team',
    workItemId: 'task-1',
    workItemGeneration,
    assigneeUserId: 'demo@example.com',
    start: readStartAgentRunRequest({
      expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'codex', agentName: 'Codex', instanceId: 'laptop',
    }),
    credentialId: 'agent-key',
    startRevision: 1,
    leaseMinutes: 30,
    now: new Date(),
    runId: 'run_00000000-0000-4000-8000-000000000001',
  }))
}

describe('Agent dispatch options', () => {
  test('offers the repositories of the Team and of the Work Item Project, by name', async () => {
    configureDispatch({
      links: [
        link('44', 'acme/web', 'core-team', 'refero'),
        link('42', 'acme/app'),
        link('45', 'acme/hidden', 'core-team', 'secret'),
        link('46', 'acme/other', 'other-team'),
      ],
    })
    expect(await readOptions()).toEqual({
      status: 200,
      body: {
        available: true,
        repositories: [
          { repositoryId: '42', repository: 'acme/app' },
          { repositoryId: '44', repository: 'acme/web' },
        ],
      },
    })
  })

  test('answers 404 for a Work Item the caller cannot see', async () => {
    configureDispatch({ missing: true })
    expect((await readOptions()).status).toBe(404)
  })

  test('answers 404, not 403, for an existing Work Item in a Project the caller cannot view', async () => {
    configureDispatch({ missing: true })
    const missing = await readOptions()
    configureDispatch({ projectAccesses: [{ projectId: 'secret', role: 'member' }] })
    expect(await readOptions()).toEqual(missing)
    expect(missing.status).toBe(404)
  })

  test('answers a Team that does not exist like a Work Item the caller cannot see', async () => {
    configureDispatch({ missing: true })
    const missing = await readOptions()
    configureDispatch()
    const response = await app.request(optionsUrl.replace('/core-team/', '/ghost-team/'), { headers })
    expect({ status: response.status, body: await response.json() }).toEqual(missing)
  })

  test('answers 404, not 403, when Enterprise grants do not let the caller read the Team', async () => {
    configureDispatch({ missing: true })
    const missing = await readOptions()
    configureDispatch()
    // Without `work-items.read` the request guard refuses before the Work Item is read.
    const identity = new InMemoryEnterpriseIdentityClient()
    const readSnapshot = identity.getSnapshot.bind(identity)
    identity.getSnapshot = async (requestedWorkspaceId) => ({
      ...await readSnapshot(requestedWorkspaceId),
      customRoles: [{
        workspaceId, roleId: 'custom:project-reader', name: 'Document reader', permissions: ['documents.read'],
        guestAssignable: false, revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      roleAssignments: [{
        workspaceId, assignmentId: 'project-reader', principalKind: 'member', principalId: 'demo@example.com',
        roleId: 'custom:project-reader', scope: { workspaceId, kind: 'project', targetId: 'refero' }, source: 'direct',
      }],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })
    expect(await readOptions()).toEqual(missing)
    expect(missing.status).toBe(404)
  })

  test('refuses an archived Work Item as not ready, without sending anything', async () => {
    const { sent } = configureDispatch({ archived: true })
    expect(await readOptions()).toMatchObject({ status: 200, body: { available: false, blockedReason: 'not-ready' } })
    const refused = await postDispatch('archived')
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'AgentDispatchBlocked', blockedReason: 'not-ready' })
    expect(sent).toHaveLength(0)
  })

  test('refuses unchecked external text as not ready while the Team requires a check, without sending anything', async () => {
    const { store, sent } = configureDispatch({ origin: { kind: 'external-request', channel: 'form' } })
    // Without the setting, unchecked external text can be dispatched as before.
    expect(await readOptions()).toMatchObject({ status: 200, body: { available: true } })
    store.state.settings.set(`${workspaceId}|core-team`, { ...createDefaultAgentSettings('core-team'), requireOriginReview: true })

    expect(await readOptions()).toMatchObject({ status: 200, body: { available: false, blockedReason: 'not-ready' } })
    const refused = await postDispatch('unchecked')
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'AgentDispatchBlocked', blockedReason: 'not-ready' })
    expect(sent).toHaveLength(0)
  })

  /** Arranges each blocked reason on its own; the other checks pass. */
  const blockedCases: Record<AgentRunDispatchBlockedReason, () => Promise<void> | void> = {
    'github-app-not-configured': () => { configureDispatch({ appConfigured: false }) },
    'web-app-origin-not-configured': () => { configureDispatch({ webAppOrigins: null }) },
    'no-linked-repository': () => { configureDispatch({ links: [link('46', 'acme/other', 'other-team')] }) },
    'not-assignee': () => { configureDispatch({ assignee: 'sato@example.com' }) },
    'no-edit-access': () => { configureDispatch({ role: 'viewer' }) },
    'personal-credentials-disabled': async () => {
      configureDispatch()
      await getTestAppDependencies().developerPlatform.apiKeys.updatePersonalCredentialPolicy({
        workspaceId, updatedByUserId: 'admin@example.com', input: { selfIssuanceEnabled: false },
      })
    },
    'not-accepting-runs': () => {
      const { store } = configureDispatch()
      store.state.settings.set(`${workspaceId}|core-team`, { ...createDefaultAgentSettings('core-team'), acceptNewRuns: false })
    },
    'runtime-not-allowed': async () => {
      const { store } = configureDispatch()
      await store.saveProjectAgentPolicy(
        workspaceId, 'core-team', 'refero', { expectedRevision: 0, allowedRuntimes: ['codex'] },
        'pm@example.com', new Date(), 'seed-policy',
      )
    },
    'active-run': () => { seedActiveRun(configureDispatch().store) },
    'not-ready': () => { configureDispatch({ statusCategory: 'started' }) },
    'dispatch-pending': async () => {
      configureDispatch()
      expect((await postDispatch('first')).status).toBe(201)
    },
  }

  for (const reason of AGENT_RUN_DISPATCH_BLOCKED_REASONS) {
    test(`reports ${reason} and refuses the dispatch with it`, async () => {
      await blockedCases[reason]()
      const options = await readOptions()
      expect(options).toMatchObject({ status: 200, body: { available: false, blockedReason: reason } })

      const refused = await postDispatch('blocked')
      if (reason === 'no-edit-access') {
        // The dispatch request itself requires edit access, so it is refused before any check.
        expect(refused.status).toBe(403)
        return
      }
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ code: 'AgentDispatchBlocked', blockedReason: reason })
    })
  }

  test('treats a GitHub App made for another Workspace as not configured', async () => {
    configureDispatch({ appWorkspaceId: 'user#other@example.com' })
    expect(await readOptions()).toMatchObject({ body: { available: false, blockedReason: 'github-app-not-configured' } })
  })

  test('judges personal credentials by the Enterprise grant at the Workspace, as key issuance does', async () => {
    configureDispatch()
    const identity = new InMemoryEnterpriseIdentityClient()
    const readSnapshot = identity.getSnapshot.bind(identity)
    let scope: EnterpriseRoleAssignment['scope'] = { workspaceId, kind: 'workspace' }
    identity.getSnapshot = async (requestedWorkspaceId) => ({
      ...await readSnapshot(requestedWorkspaceId),
      customRoles: [{
        workspaceId, roleId: 'custom:writer', name: 'Writer', permissions: ['work-items.read', 'work-items.write'],
        guestAssignable: false, revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      roleAssignments: [{
        workspaceId, assignmentId: 'writer', principalKind: 'member', principalId: 'demo@example.com',
        roleId: 'custom:writer', scope, source: 'direct',
      }],
    })
    setTestAppDependencies({ enterpriseIdentity: identity })
    /**
     * Reads whether the member may issue a personal API key on the Workspace route.
     *
     * @returns The `canIssue` of the member's agent connection.
     */
    const canIssueKey = async (): Promise<unknown> => {
      const response = await app.request('http://localhost/api/developer/me/agent-connection', { headers })
      const body: unknown = await response.json()
      return typeof body === 'object' && body !== null && 'canIssue' in body ? body.canIssue : body
    }
    expect(await canIssueKey()).toBe(true)
    expect(await readOptions()).toMatchObject({ status: 200, body: { available: true } })

    // A write role on the Team alone does not let the member issue a personal API key.
    scope = { workspaceId, kind: 'team', targetId: 'core-team' }
    expect(await canIssueKey()).toBe(false)
    expect(await readOptions()).toMatchObject({
      status: 200, body: { available: false, blockedReason: 'personal-credentials-disabled' },
    })
  })

  /**
   * Enterprise grants whose dispatch options must agree with the dispatch request itself. A
   * Workspace `work-items.write` serves the Work Item through its Project or one of the Team's;
   * without a Project or `teams.write` nothing grants the edit.
   */
  const enterpriseWriterCases = [
    { label: 'a Workspace writer on a Work Item outside any Project', scope: 'workspace', permissions: ['work-items.read', 'work-items.write'], unassigned: true, allowed: true },
    { label: 'a Workspace writer on a Project Work Item', scope: 'workspace', permissions: ['teams.read', 'work-items.read', 'work-items.write'], unassigned: false, allowed: true },
    { label: 'a writer in a Team without Projects', scope: 'workspace', permissions: ['teams.read', 'work-items.read', 'work-items.write'], unassigned: true, noProjects: true, allowed: false },
    { label: 'a Team writer in a Team without Projects', scope: 'workspace', permissions: ['teams.read', 'teams.write', 'work-items.read', 'work-items.write'], unassigned: true, noProjects: true, allowed: true },
  ] as const

  for (const writer of enterpriseWriterCases) {
    test(`${writer.allowed ? 'offers' : 'refuses'} the dispatch to ${writer.label}, as the dispatch request does`, async () => {
      // The member views the Work Item's Project only; any write comes from the Enterprise grant.
      configureDispatch({
        role: 'viewer', unassigned: writer.unassigned, ...('noProjects' in writer ? { teamProjects: [] } : {}),
      })
      const identity = new InMemoryEnterpriseIdentityClient()
      const readSnapshot = identity.getSnapshot.bind(identity)
      identity.getSnapshot = async (requestedWorkspaceId) => ({
        ...await readSnapshot(requestedWorkspaceId),
        customRoles: [{
          workspaceId, roleId: 'custom:writer', name: 'Writer', permissions: [...writer.permissions],
          guestAssignable: false, revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        }],
        roleAssignments: [{
          workspaceId, assignmentId: 'writer', principalKind: 'member', principalId: 'demo@example.com',
          roleId: 'custom:writer', scope: { workspaceId, kind: writer.scope }, source: 'direct',
        }],
      })
      setTestAppDependencies({ enterpriseIdentity: identity })
      const options = await readOptions()
      expect(options.status).toBe(200)
      const dispatched = await postDispatch('enterprise')
      expect(options.body).toMatchObject(writer.allowed
        ? { available: true }
        : { available: false, blockedReason: 'no-edit-access' })
      expect(dispatched.status).toBe(writer.allowed ? 201 : 403)
    })
  }
})

describe('Agent dispatch', () => {
  test('records the dispatch and its claim, then sends repository_dispatch without secrets', async () => {
    const reservedBeforeSend: boolean[] = []
    const { store, sent } = configureDispatch({
      /** Checks that the reservation and its claim were written before GitHub is called. */
      async send() {
        const dispatchId = sent[0]?.payload['dispatchId'] ?? ''
        const reserved = await store.getDispatch(workspaceId, 'core-team', dispatchId)
        const claim = await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')
        reservedBeforeSend.push(reserved?.state === 'sending' && claim?.dispatchId === dispatchId)
      },
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(201)
    const body: unknown = await response.json()
    expect(body).toMatchObject({
      dispatch: { repository: 'acme/app', state: 'dispatched' },
      actionsUrl: 'https://github.com/acme/app/actions',
    })
    expect(reservedBeforeSend).toEqual([true])
    const dispatch = await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')
    expect(dispatch).toBeDefined()
    const dispatchId = dispatch?.dispatchId ?? ''
    expect(dispatchId).toMatch(/^dsp_[0-9a-f]{32}$/u)
    expect(body).toMatchObject({ dispatch: { dispatchId } })
    expect(await store.getDispatch(workspaceId, 'core-team', dispatchId)).toMatchObject({
      workItemId: 'task-1',
      workItemKey: 'CORE-1',
      // The exchange refuses the Work Item once it moved to another Project.
      workItemProjectId: 'refero',
      memberId: 'demo@example.com',
      repositoryId: '42',
      installationId: '7',
      state: 'dispatched',
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      repository: 'acme/app',
      installationId: '7',
      eventType: 'mukuroji-agent-run',
      payload: { teamId: 'core-team', workItemId: 'task-1', workItemKey: 'CORE-1', dispatchId },
    })
    expect(sent[0]?.payload['origin']).toBe('https://mukuroji.example.com')
    expect(Object.keys(sent[0]?.payload ?? {}).every((name) =>
      ['origin', 'teamId', 'workItemId', 'workItemKey', 'dispatchId'].includes(name))).toBe(true)
  })

  test('returns the recorded dispatch to a resent request without sending it again', async () => {
    const { sent } = configureDispatch()
    const first = await postDispatch('key-1')
    const again = await postDispatch('key-1')
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual(await first.json())
    expect(sent).toHaveLength(1)

    const otherRepository = await postDispatch('key-1', dispatchBody('44'))
    expect(otherRepository.status).toBe(409)
    expect(await otherRepository.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
    // The same key naming another Work Item generation under the ID is another request, not a replay.
    for (const expected of [
      { expectedCreatedAt: '2026-06-09T00:00:00.000Z', expectedKey: workItemGeneration.key ?? null },
      { expectedCreatedAt: workItemGeneration.createdAt, expectedKey: 'CORE-999' },
      { expectedCreatedAt: workItemGeneration.createdAt, expectedKey: null },
    ]) {
      const otherGeneration = await postDispatch('key-1', { repositoryId: '42', ...expected })
      expect(otherGeneration.status).toBe(409)
      expect(await otherGeneration.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
    }
    expect(sent).toHaveLength(1)
  })

  test('points the response and its replays at the name a renamed repository has now', async () => {
    const { store, sent } = configureDispatch({ currentName: 'acme/renamed-app' })
    const first = await postDispatch('key-1')
    expect(first.status).toBe(201)
    const body: unknown = await first.json()
    expect(body).toMatchObject({
      dispatch: { repository: 'acme/renamed-app' },
      actionsUrl: 'https://github.com/acme/renamed-app/actions',
    })
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/renamed-app')

    const again = await postDispatch('key-1')
    expect(await again.json()).toEqual(body)
    expect(sent).toHaveLength(1)
  })

  test('repairs the recorded name on a replay when the repository was renamed after the dispatch', async () => {
    const fixture: { currentName?: string } = {}
    const { store, sent } = configureDispatch(fixture)
    const first = await postDispatch('key-1')
    expect(await first.json()).toMatchObject({ actionsUrl: 'https://github.com/acme/app/actions' })
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    fixture.currentName = 'acme/renamed-app'
    expect(await (await postDispatch('key-1')).json()).toMatchObject({ actionsUrl: 'https://github.com/acme/renamed-app/actions' })
    expect(await store.getDispatch(workspaceId, 'core-team', dispatchId)).toMatchObject({
      repository: 'acme/renamed-app', state: 'dispatched',
    })
    expect(sent).toHaveLength(1)
  })

  test('keeps the recorded name on a replay once the link no longer serves the Work Item', async () => {
    const fixture: { currentName?: string } = {}
    const { store, links, sent } = configureDispatch(fixture)
    const first = await postDispatch('key-1')
    expect(await first.json()).toMatchObject({ actionsUrl: 'https://github.com/acme/app/actions' })
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    links.links.delete(linkKey('42'))
    fixture.currentName = 'acme/renamed-app'
    const again = await postDispatch('key-1')
    expect(again.status).toBe(201)
    expect(await again.json()).toMatchObject({ actionsUrl: 'https://github.com/acme/app/actions' })
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/app')
    expect(sent).toHaveLength(1)
  })

  test('keeps the name a concurrent replay recorded instead of an older observation', async () => {
    const fixture: { currentName?: string } = {}
    const { store } = configureDispatch(fixture)
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    // This replay read `acme/renamed-b`; the repository is renamed again and another replay
    // records the later name first.
    fixture.currentName = 'acme/renamed-b'
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      fixture.currentName = 'acme/renamed-c'
      const key = `${workspaceId}|core-team|${dispatchId}`
      const current = store.state.dispatches.get(key)
      if (current) store.state.dispatches.set(key, { ...current, repository: 'acme/renamed-c' })
      return commit(items, fenceItemCount)
    }
    expect(await (await postDispatch('key-1')).json()).toMatchObject({
      dispatch: { repository: 'acme/renamed-c' },
      actionsUrl: 'https://github.com/acme/renamed-c/actions',
    })
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/renamed-c')
  })

  test('does not read GitHub again after a concurrent rename once the link no longer serves the Work Item', async () => {
    const fixture: { currentName?: string } = {}
    const { store, links } = configureDispatch(fixture)
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    // This replay read `acme/renamed-b`; another replay records `acme/renamed-c` first, then an
    // administrator removes the link and the repository is renamed again.
    fixture.currentName = 'acme/renamed-b'
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      const key = `${workspaceId}|core-team|${dispatchId}`
      const current = store.state.dispatches.get(key)
      if (current) store.state.dispatches.set(key, { ...current, repository: 'acme/renamed-c' })
      links.links.delete(linkKey('42'))
      fixture.currentName = 'acme/renamed-d'
      return commit(items, fenceItemCount)
    }
    expect(await (await postDispatch('key-1')).json()).toMatchObject({ dispatch: { repository: 'acme/renamed-c' } })
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/renamed-c')
  })

  test('answers with the recorded name when GitHub does not answer a replay in time', async () => {
    const { store } = configureDispatch()
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatcher = getTestAppDependencies().workItems.githubIntegration.dispatcher
    let reads = 0
    dispatcher.readRepositoryName = async () => {
      reads += 1
      // GitHub stalls far past the second the Lambda leaves the replay.
      await Bun.sleep(10_000)
      return 'acme/renamed'
    }
    const startedAt = Date.now()
    const replay = await app.request(dispatchesUrl, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-1' },
      body: JSON.stringify(dispatchBody('42')),
    }, { lambdaContext: { getRemainingTimeInMillis: () => 14_000 } })
    expect(replay.status).toBe(201)
    expect(await replay.json()).toMatchObject({ dispatch: { repository: 'acme/app' } })
    // Whether the read starts within the second depends on how long authentication took; either
    // way the replay stops waiting at the deadline instead of GitHub's answer.
    expect(reads).toBeLessThanOrEqual(1)
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect([...store.state.dispatches.values()][0]?.repository).toBe('acme/app')
  })

  test('asks for a replay with the same key when the row cannot be read again after a concurrent rename', async () => {
    const fixture: { currentName?: string } = {}
    const { store } = configureDispatch(fixture)
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    fixture.currentName = 'acme/renamed-b'
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      // Another replay records a later name, then the row can no longer be read.
      const key = `${workspaceId}|core-team|${dispatchId}`
      const current = store.state.dispatches.get(key)
      if (current) store.state.dispatches.set(key, { ...current, repository: 'acme/renamed-c' })
      store.getDispatch = async () => {
        throw new Error('DynamoDB is unavailable')
      }
      return commit(items, fenceItemCount)
    }
    const replay = await postDispatch('key-1')
    // The name another replay recorded is unknown, and the one read first may be gone already.
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'AgentDispatchConflict' })
  })

  test('asks for a replay with the same key when a settled dispatch cannot be read back', async () => {
    const { store } = configureDispatch()
    expect((await postDispatch('key-1')).status).toBe(201)
    ageDispatches(store)
    const getDispatch = store.getDispatch.bind(store)
    let reads = 0
    // The replay reads the dispatch while it is still `sending`; the first request confirms it
    // before the replay records the failure, and then the row cannot be read.
    store.getDispatch = async (...args) => {
      reads += 1
      if (reads > 1) throw new Error('DynamoDB is unavailable')
      const current = await getDispatch(...args)
      return current ? { ...current, state: 'sending' } : undefined
    }
    const replay = await postDispatch('key-1')
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'dispatched' })
  })

  test('does not answer a later reservation with the same ID as the outcome of a settled replay', async () => {
    const { store, sent } = configureDispatch()
    expect((await postDispatch('key-1')).status).toBe(201)
    ageDispatches(store)
    const getDispatch = store.getDispatch.bind(store)
    let reads = 0
    // The replay reads the dispatch while it is still `sending`; before it records the failure the
    // row is replaced by a later reservation with the same ID.
    store.getDispatch = async (...args) => {
      reads += 1
      const current = await getDispatch(...args)
      if (reads > 1 || !current) return current
      const key = `${workspaceId}|core-team|${current.dispatchId}`
      store.state.dispatches.set(key, { ...current, createdAt: new Date().toISOString() })
      return { ...current, state: 'sending' }
    }
    const replay = await postDispatch('key-1')
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(sent).toHaveLength(1)
  })

  test('stops repairing the name once a later reservation took the dispatch ID', async () => {
    const fixture: { currentName?: string } = {}
    const { store } = configureDispatch(fixture)
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    fixture.currentName = 'acme/renamed-b'
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      // A later reservation with the same ID replaces the row before the rename is recorded.
      const key = `${workspaceId}|core-team|${dispatchId}`
      const current = store.state.dispatches.get(key)
      if (current) {
        store.state.dispatches.set(key, {
          ...current, repository: 'acme/later', createdAt: new Date(Date.now() + 1_000).toISOString(),
        })
      }
      return commit(items, fenceItemCount)
    }
    const replay = await postDispatch('key-1')
    expect(replay.status).toBe(201)
    expect(await replay.json()).toMatchObject({ dispatch: { repository: 'acme/app', state: 'dispatched' } })
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/later')
  })

  test('answers with GitHub\'s current name when a replay that read an older name recorded it first', async () => {
    const fixture: { currentName?: string } = {}
    const { store } = configureDispatch(fixture)
    expect((await postDispatch('key-1')).status).toBe(201)
    const dispatchId = (await store.getDispatchClaim(workspaceId, 'core-team', 'task-1'))?.dispatchId ?? ''

    // This replay read `acme/renamed-c`; a replay that read the older `acme/renamed-b` records it first.
    fixture.currentName = 'acme/renamed-c'
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      const key = `${workspaceId}|core-team|${dispatchId}`
      const current = store.state.dispatches.get(key)
      if (current) store.state.dispatches.set(key, { ...current, repository: 'acme/renamed-b' })
      return commit(items, fenceItemCount)
    }
    expect(await (await postDispatch('key-1')).json()).toMatchObject({
      dispatch: { repository: 'acme/renamed-c' },
      actionsUrl: 'https://github.com/acme/renamed-c/actions',
    })
    expect((await store.getDispatch(workspaceId, 'core-team', dispatchId))?.repository).toBe('acme/renamed-c')
  })

  test('retries recording a refused dispatch so its replay answers failed', async () => {
    const { store } = configureDispatch({
      /**
       * Refuses the dispatch the way GitHub refuses an App without write access.
       */
      async send() {
        throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', 'GitHub refused the repository dispatch (403).', {
          retryable: false,
        })
      },
    })
    const commit = store.commit.bind(store)
    let failures = 2
    store.commit = async (items, fenceItemCount) => {
      const marksFailed = items.some((item) => item.Update?.ExpressionAttributeValues?.[':failed'] === 'failed')
      if (marksFailed && failures > 0) {
        failures -= 1
        throw new Error('DynamoDB is unavailable')
      }
      return commit(items, fenceItemCount)
    }
    expect((await postDispatch('key-1')).status).toBe(502)
    expect(failures).toBe(0)
    expect(await (await postDispatch('key-1')).json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('leaves a refused dispatch unusable when its failure cannot be recorded, and its replay marks it failed', async () => {
    const { store, sent } = configureDispatch({
      /**
       * Refuses the dispatch the way GitHub refuses an App without write access.
       */
      async send() {
        throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', 'GitHub refused the repository dispatch (403).', {
          retryable: false,
        })
      },
    })
    const commit = store.commit.bind(store)
    let failWrites = true
    store.commit = async (items, fenceItemCount) => {
      const marksFailed = items.some((item) => item.Update?.ExpressionAttributeValues?.[':failed'] === 'failed')
      if (marksFailed && failWrites) throw new Error('DynamoDB is unavailable')
      return commit(items, fenceItemCount)
    }
    // The claim stays, so the answer asks for the same key, not a new one the claim would refuse.
    const first = await postDispatch('key-1')
    expect(first.status).toBe(409)
    expect(await first.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    // Never `dispatched`, so the workflow cannot exchange it even if GitHub took the event.
    const [unconfirmed] = [...store.state.dispatches.values()]
    expect(unconfirmed).toMatchObject({ state: 'sending' })

    failWrites = false
    // Within a minute the first request may still be sending, so the replay leaves it alone.
    const early = await postDispatch('key-1')
    expect(early.status).toBe(409)
    expect(await early.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'sending' })
    ageDispatches(store)
    const replay = await postDispatch('key-1')
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'failed' })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  for (const claimAfterExpiry of ['taken by another dispatch', 'deleted'] as const) {
    test(`marks an unconfirmed dispatch failed on replay when its claim was ${claimAfterExpiry}`, async () => {
      const { store } = configureDispatch({
        /**
         * Refuses the dispatch the way GitHub refuses an App without write access.
         */
        async send() {
          throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', 'GitHub refused the repository dispatch (403).', {
            retryable: false,
          })
        },
      })
      const commit = store.commit.bind(store)
      let failWrites = true
      store.commit = async (items, fenceItemCount) => {
        const marksFailed = items.some((item) => item.Update?.ExpressionAttributeValues?.[':failed'] === 'failed')
        if (marksFailed && failWrites) throw new Error('DynamoDB is unavailable')
        return commit(items, fenceItemCount)
      }
      expect((await postDispatch('key-1')).status).toBe(409)
      failWrites = false
      // The claim expired; another dispatch took it, or nothing holds it now.
      const [claimKey, claim] = [...store.state.dispatchClaims.entries()][0] ?? []
      if (claimKey === undefined || claim === undefined) throw new Error('The claim was not recorded.')
      if (claimAfterExpiry === 'deleted') store.state.dispatchClaims.delete(claimKey)
      else store.state.dispatchClaims.set(claimKey, { ...claim, dispatchId: 'dsp_ffffffffffffffffffffffffffffffff' })
      ageDispatches(store)

      const replay = await postDispatch('key-1')
      expect(replay.status).toBe(409)
      expect(await replay.json()).toMatchObject({ code: 'AgentDispatchFailed' })
      expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'failed' })
      expect(store.state.dispatchClaims.get(claimKey)?.dispatchId)
        .toBe(claimAfterExpiry === 'deleted' ? undefined : 'dsp_ffffffffffffffffffffffffffffffff')
    })
  }

  test('answers failed when GitHub took the event but the dispatch cannot be confirmed', async () => {
    const { store } = configureDispatch()
    const commit = store.commit.bind(store)
    let confirmations = 0
    store.commit = async (items, fenceItemCount) => {
      if (items.some((item) => item.Update?.ExpressionAttributeValues?.[':dispatched'] === 'dispatched')) {
        confirmations += 1
        throw new Error('DynamoDB is unavailable')
      }
      return commit(items, fenceItemCount)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect(confirmations).toBe(3)
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'failed' })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('answers sent when a confirmation was written but its answer was lost', async () => {
    const { store } = configureDispatch()
    const commit = store.commit.bind(store)
    let loseAnswer = true
    store.commit = async (items, fenceItemCount) => {
      await commit(items, fenceItemCount)
      if (loseAnswer && items.some((item) => item.Update?.ExpressionAttributeValues?.[':dispatched'] === 'dispatched')) {
        loseAnswer = false
        throw new Error('The connection was reset')
      }
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ dispatch: { state: 'dispatched' } })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeDefined()
  })

  test('answers sent when a lost confirmation is found after its failure cannot be recorded', async () => {
    const { store } = configureDispatch()
    const commit = store.commit.bind(store)
    const getDispatchClaim = store.getDispatchClaim.bind(store)
    let confirming = false
    store.commit = async (items, fenceItemCount) => {
      await commit(items, fenceItemCount)
      if (items.some((item) => item.Update?.ExpressionAttributeValues?.[':dispatched'] === 'dispatched')) {
        confirming = true
        throw new Error('The connection was reset')
      }
    }
    // Once the confirmations fail, the claim cannot be read to record a failure either.
    store.getDispatchClaim = async (...args) => {
      if (confirming) throw new Error('DynamoDB is unavailable')
      return getDispatchClaim(...args)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ dispatch: { state: 'dispatched' } })
  })

  test('asks for a replay with the same key when neither outcome of a dispatch can be recorded', async () => {
    const { store } = configureDispatch()
    const commit = store.commit.bind(store)
    const getDispatchClaim = store.getDispatchClaim.bind(store)
    let confirming = false
    store.commit = async (items, fenceItemCount) => {
      if (items.some((item) => item.Update?.ExpressionAttributeValues?.[':dispatched'] === 'dispatched')) {
        confirming = true
        throw new Error('DynamoDB is unavailable')
      }
      return commit(items, fenceItemCount)
    }
    // Once the confirmations fail, the claim cannot be read to record a failure either.
    store.getDispatchClaim = async (...args) => {
      if (confirming) throw new Error('DynamoDB is unavailable')
      return getDispatchClaim(...args)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'sending' })
  })

  test('asks for a replay with the same key when the reservation was written but its answer was lost', async () => {
    const { store, sent } = configureDispatch()
    const commit = store.commit.bind(store)
    let loseAnswer = true
    store.commit = async (items, fenceItemCount) => {
      await commit(items, fenceItemCount)
      if (loseAnswer) {
        loseAnswer = false
        throw new Error('The connection was reset')
      }
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(sent).toHaveLength(0)
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'sending' })
  })

  test('keeps the error of a reservation that was not written, so the same key can be sent again', async () => {
    const { store, sent } = configureDispatch()
    const commit = store.commit.bind(store)
    let fail = true
    store.commit = async (items, fenceItemCount) => {
      if (fail) {
        fail = false
        throw new Error('DynamoDB is unavailable')
      }
      return commit(items, fenceItemCount)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(502)
    expect(store.state.dispatches.size).toBe(0)
    expect(sent).toHaveLength(0)

    expect((await postDispatch('key-1')).status).toBe(201)
    expect(sent).toHaveLength(1)
  })

  test('decides the deadline from the time the Lambda invocation has left', () => {
    const now = Date.parse('2026-12-18T00:00:00Z')
    // 20 seconds left: 10 for the POST and 3 for the record leave 7 to start it.
    expect(decideAgentDispatchSendBefore(now, 20_000).getTime()).toBe(now + 7_000)
    // Authentication already took 6 seconds: the POST must start within 1.
    expect(decideAgentDispatchSendBefore(now, 14_000).getTime()).toBe(now + 1_000)
    // Outside Lambda the request counts from its start.
    expect(decideAgentDispatchSendBefore(now, undefined).getTime()).toBe(now + 7_000)
  })

  test('answers a reserved dispatch the request had no time left to send as failed, to be sent with a new key', async () => {
    const { store, sent } = configureDispatch({
      /** The gateway refuses to start the POST after its deadline. */
      async send() {
        throw new GitHubIntegrationError('unavailable', 'GitHubDispatchNotSent', 'The dispatch was not sent before its deadline.', {
          retryable: true,
        })
      },
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'failed' })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    expect(sent).toHaveLength(1)
  })

  test('reserves nothing once authentication has used up the time to send, so the same key can be sent again', async () => {
    const { store, sent } = configureDispatch()
    const workspaceAccess = getTestAppDependencies().workspace.workspaceAccess
    const getActiveMember = workspaceAccess.getActiveMember.bind(workspaceAccess)
    workspaceAccess.getActiveMember = async (workspace, memberKey) => {
      // Authentication is slow: it uses the 50 ms the Lambda had left to start the POST.
      await Bun.sleep(100)
      return getActiveMember(workspace, memberKey)
    }
    const lambdaEnv = { lambdaContext: { getRemainingTimeInMillis: () => 13_050 } }
    const late = await app.request(dispatchesUrl, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-1' },
      body: JSON.stringify(dispatchBody('42')),
    }, lambdaEnv)
    expect(late.status).toBe(503)
    expect(await late.json()).toMatchObject({ code: 'AgentDispatchGitHubUnavailable' })
    expect(sent).toHaveLength(0)
    expect(store.state.dispatches.size).toBe(0)
    expect(await readOptions()).toMatchObject({ body: { available: true } })

    workspaceAccess.getActiveMember = getActiveMember
    expect((await postDispatch('key-1')).status).toBe(201)
    expect(sent).toHaveLength(1)
  })

  test('answers as a replay a concurrent reservation with the same key the request finds after its time ran out', async () => {
    const { store, sent } = configureDispatch()
    const first = await postDispatch('key-1')
    expect(first.status).toBe(201)
    // The late request read no row and no claim, as if it read just before the first one committed.
    const getDispatch = store.getDispatch.bind(store)
    const getDispatchClaim = store.getDispatchClaim.bind(store)
    let missedRow = false
    let missedClaim = false
    store.getDispatch = async (...args) => {
      if (missedRow) return getDispatch(...args)
      missedRow = true
      return undefined
    }
    store.getDispatchClaim = async (...args) => {
      if (missedClaim) return getDispatchClaim(...args)
      missedClaim = true
      return undefined
    }
    const workspaceAccess = getTestAppDependencies().workspace.workspaceAccess
    const getActiveMember = workspaceAccess.getActiveMember.bind(workspaceAccess)
    workspaceAccess.getActiveMember = async (workspace, memberKey) => {
      // Authentication uses up the 50 ms the Lambda had left to start the POST.
      await Bun.sleep(100)
      return getActiveMember(workspace, memberKey)
    }
    const late = await app.request(dispatchesUrl, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'key-1' },
      body: JSON.stringify(dispatchBody('42')),
    }, { lambdaContext: { getRemainingTimeInMillis: () => 13_050 } })
    expect(late.status).toBe(201)
    expect(await late.json()).toEqual(await first.clone().json())
    expect(sent).toHaveLength(1)
  })

  test('gives GitHub a deadline that leaves time to record the outcome', async () => {
    const { store } = configureDispatch()
    const dispatcher = getTestAppDependencies().workItems.githubIntegration.dispatcher
    const send = dispatcher.dispatchRepositoryEvent.bind(dispatcher)
    let sendBefore: Date | undefined
    dispatcher.dispatchRepositoryEvent = async (reference, eventType, payload, options) => {
      sendBefore = options?.sendBefore
      return send(reference, eventType, payload, options)
    }
    const startedAt = Date.now()
    expect((await postDispatch('key-1')).status).toBe(201)
    expect(sendBefore).toBeDefined()
    // The 20-second API Lambda keeps 10 seconds for the POST and 3 for recording it.
    expect(sendBefore!.getTime() - startedAt).toBeLessThanOrEqual(7_000 + 1_000)
    expect(sendBefore!.getTime()).toBeGreaterThan(Date.now())
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'dispatched' })
  })

  test('leaves a dispatch still being sent to the first request, which confirms it', async () => {
    let replay: Response | undefined
    const { store, sent } = configureDispatch({
      /** Resends the request while GitHub is still taking the first one. */
      async send() {
        replay = await postDispatch('key-1')
      },
    })
    const first = await postDispatch('key-1')
    expect(replay?.status).toBe(409)
    expect(await replay?.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(first.status).toBe(201)
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'dispatched' })
    // The claim stays, so no new request can send a second event while the first is taken.
    expect(await readOptions()).toMatchObject({ body: { available: false, blockedReason: 'dispatch-pending' } })
    expect(sent).toHaveLength(1)
  })

  test('fails a dispatch a replay finds sending after the first request must have ended, so it cannot be confirmed', async () => {
    let replay: Response | undefined
    const { store, sent } = configureDispatch({
      /** Resends the request a minute after the first one recorded its dispatch. */
      async send() {
        advanceClockPastSettle()
        replay = await postDispatch('key-1')
      },
    })
    const first = await postDispatch('key-1')
    expect(replay?.status).toBe(409)
    expect(await replay?.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect(first.status).toBe(409)
    expect(await first.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect([...store.state.dispatches.values()][0]).toMatchObject({ state: 'failed' })
    expect(sent).toHaveLength(1)
  })

  test('keeps the reservation\'s correlation ID on the outcome a replay records', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      // Each request gets its own correlation ID from the server; the replay logs its own beside
      // the reservation's.
      const logged: unknown[] = []
      const info = spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
        logged.push(args[1])
      })
      const events: AuditEventV1[] = []
      try {
        const { store } = configureDispatch({
          /** Resends the request a minute after the first one recorded its dispatch. */
          async send() {
            advanceClockPastSettle()
            expect((await postDispatch('key-1')).status).toBe(409)
          },
        })
        getTestAppDependencies().workspace.auditEvents.getEvent = async () => undefined
        const commit = store.commit.bind(store)
        store.commit = async (items, fenceItemCount) => {
          await commit(items, fenceItemCount)
          for (const item of items) {
            if (item.Put?.TableName === 'AuditEvents') events.push(normalizeAuditEvent(item.Put.Item))
          }
        }
        expect((await postDispatch('key-1')).status).toBe(409)
      } finally {
        info.mockRestore()
      }
      expect(events.map((event) => event.eventType)).toEqual(['agent-run.dispatched', 'agent-run.dispatch-failed'])
      // The replay recorded the failure under the first request's correlation ID, not its own.
      const reservationCorrelationId = events[0]?.correlationId
      expect(reservationCorrelationId).toEqual(expect.any(String))
      expect(events[1]?.correlationId).toBe(reservationCorrelationId)
      const replayLog = logged.find((entry) => typeof entry === 'object' && entry !== null && 'dispatchCorrelationId' in entry)
      expect(replayLog).toMatchObject({ dispatchCorrelationId: reservationCorrelationId })
      // The log names the replay's own request too, so both requests can be traced.
      const replayCorrelationId = typeof replayLog === 'object' && replayLog !== null && 'correlationId' in replayLog
        ? replayLog.correlationId
        : undefined
      expect(typeof replayCorrelationId === 'string' && replayCorrelationId.length > 0).toBe(true)
      expect(replayCorrelationId).not.toBe(reservationCorrelationId)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('marks a dispatch GitHub refuses failed and releases its claim', async () => {
    const { store, sent } = configureDispatch({
      /**
       * Refuses the dispatch the way GitHub refuses an App without write access.
       */
      async send() {
        throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', 'GitHub refused the repository dispatch (403).', {
          retryable: false,
        })
      },
    })
    const refused = await postDispatch('key-1')
    expect(refused.status).toBe(502)
    expect(await refused.json()).toMatchObject({ code: 'AgentDispatchGitHubRejected' })
    expect(sent).toHaveLength(1)
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
    const [failed] = [...store.state.dispatches.values()]
    expect(failed).toMatchObject({ state: 'failed' })

    const replay = await postDispatch('key-1')
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ code: 'AgentDispatchFailed' })
    expect(sent).toHaveLength(1)
    expect(await readOptions()).toMatchObject({ body: { available: true } })
  })

  test('answers 503 when GitHub cannot be reached, and frees the Work Item for another attempt', async () => {
    const { store } = configureDispatch({
      /** Fails the way a GitHub outage does. */
      async send() {
        throw new GitHubIntegrationError('unavailable', 'GitHubUnavailable', 'GitHub is unavailable.')
      },
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchGitHubUnavailable' })
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('sends nothing when the caller loses Workspace membership before the dispatch commits', async () => {
    const { store, sent } = configureDispatch()
    const commit = store.commit.bind(store)
    const fencedTables: string[] = []
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      for (const item of items) {
        if (item.ConditionCheck?.TableName !== undefined) fencedTables.push(item.ConditionCheck.TableName)
      }
      // DynamoDB cancels the transaction when the member row no longer matches.
      if (items.some((item) => item.ConditionCheck?.Key?.['recordKey'] === 'MEMBER#demo@example.com')) {
        throw createAgentRunCommitConflictError()
      }
      return commit(items, fenceItemCount)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(fencedTables).toEqual(expect.arrayContaining(['WorkspaceAccessTable', 'DirectoryTable']))
    expect(sent).toHaveLength(0)
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('sends nothing when the Workspace turns personal keys off before the dispatch commits', async () => {
    const { store, sent } = configureDispatch()
    const apiKeys = getTestAppDependencies().developerPlatform.apiKeys
    const commit = store.commit.bind(store)
    let policyCheck: Record<string, unknown> | undefined
    store.commit = async (items) => {
      store.commit = commit
      const check = items.find((item) => item.ConditionCheck?.Key?.['recordKey'] === 'POLICY#PERSONALCREDENTIALS')
      policyCheck = check?.ConditionCheck
      await apiKeys.updatePersonalCredentialPolicy({
        workspaceId, updatedByUserId: 'admin@example.com', input: { selfIssuanceEnabled: false },
      })
      // DynamoDB cancels the transaction: the policy row now exists, though none did when it was read.
      throw createAgentRunCommitConflictError()
    }
    const response = await postDispatch('key-1')
    expect(policyCheck).toMatchObject({
      Key: { workspaceId, recordKey: 'POLICY#PERSONALCREDENTIALS' },
      ConditionExpression: 'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ blockedReason: 'personal-credentials-disabled' })
    expect(sent).toHaveLength(0)
  })

  test('fences the version of a stored personal credential policy', async () => {
    const { store } = configureDispatch()
    const apiKeys = getTestAppDependencies().developerPlatform.apiKeys
    await apiKeys.updatePersonalCredentialPolicy({
      workspaceId, updatedByUserId: 'admin@example.com', input: { selfIssuanceEnabled: true },
    })
    const { version } = await apiKeys.readPersonalCredentialPolicySnapshot(workspaceId)
    const commit = store.commit.bind(store)
    let policyCheck: Record<string, unknown> | undefined
    store.commit = async (items, fenceItemCount) => {
      policyCheck ??= items.find((item) => item.ConditionCheck?.Key?.['recordKey'] === 'POLICY#PERSONALCREDENTIALS')
        ?.ConditionCheck
      return commit(items, fenceItemCount)
    }
    expect((await postDispatch('key-1')).status).toBe(201)
    expect(version).toBeNumber()
    expect(policyCheck).toMatchObject({
      ConditionExpression: '#version = :expectedVersion',
      ExpressionAttributeValues: { ':expectedVersion': version },
    })
  })

  test('requires an Idempotency-Key and a linked repository', async () => {
    const { sent } = configureDispatch({ links: [link('42', 'acme/app'), link('46', 'acme/other', 'other-team')] })
    const missingKey = await postDispatch(undefined)
    expect(missingKey.status).toBe(400)
    expect(await missingKey.json()).toMatchObject({ code: 'IdempotencyKeyRequired' })

    const invalid = await postDispatch('key-1', dispatchBody('acme/app'))
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: 'InvalidAgentDispatch' })

    const otherTeam = await postDispatch('key-2', dispatchBody('46'))
    expect(otherTeam.status).toBe(409)
    expect(await otherTeam.json()).toMatchObject({ code: 'AgentDispatchRepositoryNotLinked' })

    for (const body of [
      { repositoryId: '42' },
      { repositoryId: '42', expectedCreatedAt: '2026-06-08T00:00:00Z', expectedKey: 'CORE-1' },
      { repositoryId: '42', expectedCreatedAt: workItemGeneration.createdAt },
      { repositoryId: '42', expectedCreatedAt: workItemGeneration.createdAt, expectedKey: '' },
    ]) {
      const malformed = await postDispatch('key-3', body)
      expect(malformed.status).toBe(400)
      expect(await malformed.json()).toMatchObject({ code: 'InvalidAgentDispatch' })
    }
    expect(sent).toHaveLength(0)
  })

  test('hands off only the Work Item the assignee saw, not one created again under its ID', async () => {
    const { store, sent } = configureDispatch()
    for (const [idempotencyKey, expected] of [
      ['key-created', { expectedCreatedAt: '2026-06-09T00:00:00.000Z', expectedKey: workItemGeneration.key ?? null }],
      ['key-renamed', { expectedCreatedAt: workItemGeneration.createdAt, expectedKey: 'CORE-999' }],
      ['key-keyless', { expectedCreatedAt: workItemGeneration.createdAt, expectedKey: null }],
    ] as const) {
      const response = await postDispatch(idempotencyKey, { repositoryId: '42', ...expected })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'AgentDispatchWorkItemChanged' })
    }
    expect(sent).toHaveLength(0)
    expect(store.state.dispatches.size).toBe(0)
    expect(store.state.dispatchClaims.size).toBe(0)

    const handed = await postDispatch('key-seen')
    expect(handed.status).toBe(201)
    expect(sent).toHaveLength(1)
  })

  test('refuses an Idempotency-Key the caller already used for another Work Item', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, sent } = configureDispatch()
      // Audit events as the audit table keeps them: one per event ID, written only once.
      const events = new Map<string, AuditEventV1>()
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        const puts = items.flatMap((item) => item.Put?.TableName === 'AuditEvents' ? [normalizeAuditEvent(item.Put.Item)] : [])
        if (puts.some((event) => events.has(event.eventId))) throw createAgentRunCommitConflictError()
        await commit(items, fenceItemCount)
        for (const event of puts) events.set(event.eventId, event)
      }
      const auditEvents = getTestAppDependencies().workspace.auditEvents
      auditEvents.getEvent = async (_workspaceId, eventId) => events.get(eventId)

      expect((await postDispatch('shared')).status).toBe(201)
      // The same key on the same Work Item replays the dispatch.
      expect((await postDispatch('shared')).status).toBe(201)
      const reused = await app.request(dispatchesUrl.replace('/task-1/', '/task-2/'), {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'shared' },
        body: JSON.stringify(dispatchBody('42')),
      })
      expect(reused.status).toBe(409)
      expect(await reused.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
      expect(sent).toHaveLength(1)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('records in the audit trail both the reservation and that GitHub took the dispatch', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store } = configureDispatch({
        /** GitHub answers a little after the reservation. */
        async send() {
          await Bun.sleep(5)
        },
      })
      getTestAppDependencies().workspace.auditEvents.getEvent = async () => undefined
      const commits: Array<{ confirms: boolean, events: AuditEventV1[] }> = []
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        await commit(items, fenceItemCount)
        commits.push({
          confirms: items.some((item) => item.Update?.ExpressionAttributeValues?.[':dispatched'] === 'dispatched'),
          events: items.flatMap((item) => item.Put?.TableName === 'AuditEvents' ? [normalizeAuditEvent(item.Put.Item)] : []),
        })
      }
      expect((await postDispatch('key-1')).status).toBe(201)
      const [reservation, confirmation] = commits
      expect(reservation?.events.map((event) => event.eventType)).toEqual(['agent-run.dispatched'])
      // The confirmation event is written with the state update, dated when GitHub answered.
      expect(confirmation?.confirms).toBe(true)
      expect(confirmation?.events.map((event) => event.eventType)).toEqual(['agent-run.dispatch-confirmed'])
      expect(Date.parse(confirmation?.events[0]?.occurredAt ?? ''))
        .toBeGreaterThan(Date.parse(reservation?.events[0]?.occurredAt ?? ''))
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('refuses the same request once its dispatch has expired, as the key can no longer be replayed', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, links, sent } = configureDispatch({ links: [link('42', 'acme/app'), link('43', 'acme/lib')] })
      // Audit events as the audit table keeps them: one per event ID, written only once.
      const events = new Map<string, AuditEventV1>()
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        const puts = items.flatMap((item) => item.Put?.TableName === 'AuditEvents' ? [normalizeAuditEvent(item.Put.Item)] : [])
        if (puts.some((event) => events.has(event.eventId))) throw createAgentRunCommitConflictError()
        await commit(items, fenceItemCount)
        for (const event of puts) events.set(event.eventId, event)
      }
      const auditEvents = getTestAppDependencies().workspace.auditEvents
      auditEvents.getEvent = async (_workspaceId, eventId) => events.get(eventId)

      expect((await postDispatch('key-1')).status).toBe(201)
      // A day later the dispatch row has expired, and the claim long before it; the audit event stays.
      store.state.dispatches.clear()
      store.state.dispatchClaims.clear()
      const expired = await postDispatch('key-1')
      expect(expired.status).toBe(409)
      expect(await expired.json()).toMatchObject({ code: 'IdempotencyKeyExpired' })
      // The same key for another repository is another request, even after the row expired.
      const other = await postDispatch('key-1', dispatchBody('43'))
      expect(other.status).toBe(409)
      expect(await other.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
      // So is the same key for another Work Item created under the ID.
      const recreated = await postDispatch('key-1', { ...dispatchBody('42'), expectedCreatedAt: '2026-06-09T00:00:00.000Z' })
      expect(recreated.status).toBe(409)
      expect(await recreated.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
      // What the key recorded answers before what the Work Item allows now.
      const unlinked = await postDispatch('key-1', dispatchBody('99'))
      expect(await unlinked.json()).toMatchObject({ code: 'IdempotencyKeyReused' })
      links.links.clear()
      const withoutLinks = await postDispatch('key-1')
      expect(withoutLinks.status).toBe(409)
      expect(await withoutLinks.json()).toMatchObject({ code: 'IdempotencyKeyExpired' })
      expect(sent).toHaveLength(1)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('confirms a new dispatch with a key whose earlier dispatch left only its outcome in the audit trail', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, sent } = configureDispatch()
      // Audit events as the audit table keeps them: one per event ID, written only once.
      const events = new Map<string, AuditEventV1>()
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        const puts = items.flatMap((item) => item.Put?.TableName === 'AuditEvents' ? [normalizeAuditEvent(item.Put.Item)] : [])
        if (puts.some((event) => events.has(event.eventId))) throw createAgentRunCommitConflictError()
        await commit(items, fenceItemCount)
        for (const event of puts) events.set(event.eventId, event)
      }
      const auditEvents = getTestAppDependencies().workspace.auditEvents
      auditEvents.getEvent = async (_workspaceId, eventId) => events.get(eventId)

      expect((await postDispatch('key-1')).status).toBe(201)
      // The row and the reservation event expired; the confirmation, written a little later, is still kept.
      store.state.dispatches.clear()
      store.state.dispatchClaims.clear()
      for (const [eventId, event] of events) {
        if (event.eventType === 'agent-run.dispatched') events.delete(eventId)
      }
      await Bun.sleep(2)
      const again = await postDispatch('key-1')
      expect(again.status).toBe(201)
      expect(await again.json()).toMatchObject({ dispatch: { state: 'dispatched' } })
      expect(sent).toHaveLength(2)
      expect([...events.values()].filter((event) => event.eventType === 'agent-run.dispatch-confirmed')).toHaveLength(2)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('asks for a replay with the same key when a refused reservation cannot be read back', async () => {
    const { store, sent } = configureDispatch()
    const commit = store.commit.bind(store)
    const getDispatch = store.getDispatch.bind(store)
    let refused = false
    store.commit = async (items, fenceItemCount) => {
      if (!refused) {
        refused = true
        throw createAgentRunCommitConflictError()
      }
      return commit(items, fenceItemCount)
    }
    store.getDispatch = async (...args) => {
      if (refused) throw new Error('DynamoDB is unavailable')
      return getDispatch(...args)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(sent).toHaveLength(0)
  })

  test('answers as a replay a dispatch a concurrent request with the same key recorded after this one read none', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, sent } = configureDispatch({ projectAccesses: editableReferoOnly })
      const events = new Map<string, AuditEventV1>()
      const commit = store.commit.bind(store)
      store.commit = async (items, fenceItemCount) => {
        await commit(items, fenceItemCount)
        for (const item of items) {
          if (item.Put?.TableName === 'AuditEvents') {
            const event = normalizeAuditEvent(item.Put.Item)
            events.set(event.eventId, event)
          }
        }
      }
      getTestAppDependencies().workspace.auditEvents.getEvent = async (_workspaceId, eventId) => events.get(eventId)
      const first = await postDispatch('key-1')
      expect(first.status).toBe(201)
      // The replay reads no row first, as if it read just before the first request committed.
      const getDispatch = store.getDispatch.bind(store)
      let missed = false
      store.getDispatch = async (...args) => {
        if (!missed) {
          missed = true
          return undefined
        }
        return getDispatch(...args)
      }
      const again = await postDispatch('key-1')
      expect(again.status).toBe(201)
      expect(await again.json()).toEqual(await first.clone().json())
      expect(sent).toHaveLength(1)

      // When the row cannot be read then, the caller resends the same key.
      let reads = 0
      store.getDispatch = async () => {
        reads += 1
        if (reads === 1) return undefined
        throw new Error('DynamoDB is unavailable')
      }
      const unreadable = await postDispatch('key-1')
      expect(unreadable.status).toBe(409)
      expect(await unreadable.json()).toMatchObject({ code: 'AgentDispatchConflict' })

      // The replay is answered only while the caller can still edit the Work Item where it is now.
      missed = false
      store.getDispatch = async (...args) => {
        if (!missed) {
          missed = true
          return undefined
        }
        return getDispatch(...args)
      }
      const teamIssues = getTestAppDependencies().workItems.teamIssues
      const getTeamIssueDetail = teamIssues.getTeamIssueDetail
      const moved = moveToSecret(getTeamIssueDetail)
      let detailReads = 0
      teamIssues.getTeamIssueDetail = async (...args) => {
        detailReads += 1
        // Moved after the request authorized it, before the replay.
        return detailReads === 1 ? getTeamIssueDetail(...args) : moved(...args)
      }
      try {
        expect((await postDispatch('key-1')).status).toBe(403)
      } finally {
        teamIssues.getTeamIssueDetail = getTeamIssueDetail
      }
      expect(sent).toHaveLength(1)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('sends a new dispatch when only the audit read before the reservation fails', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { sent } = configureDispatch()
      getTestAppDependencies().workspace.auditEvents.getEvent = async () => {
        throw new Error('DynamoDB is unavailable')
      }
      const response = await postDispatch('key-1')
      expect(response.status).toBe(201)
      expect(sent).toHaveLength(1)

      // A request that cannot be sent anyway does not answer a refusal the key may contradict.
      const unlinked = await app.request(dispatchesUrl, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'key-2' },
        body: JSON.stringify(dispatchBody('99')),
      })
      expect(unlinked.status).toBe(502)
      expect(sent).toHaveLength(1)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('asks for a replay with the same key when a refused reservation leaves the key unknown', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, sent } = configureDispatch()
      getTestAppDependencies().workspace.auditEvents.getEvent = async () => {
        throw new Error('DynamoDB is unavailable')
      }
      store.commit = async () => {
        throw createAgentRunCommitConflictError()
      }
      const response = await postDispatch('key-1')
      expect(response.status).toBe(409)
      // Not the conflict of a changed Work Item: the key may have recorded this request.
      expect(await response.json()).toMatchObject({
        code: 'AgentDispatchConflict', message: expect.stringContaining('in a minute'),
      })
      expect(sent).toHaveLength(0)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('answers as a replay a concurrent reservation with the same key that holds the claim', async () => {
    const { store, sent } = configureDispatch()
    const first = await postDispatch('key-1')
    expect(first.status).toBe(201)
    // The replay reads no row first, as if it read just before the first request committed;
    // by the time it reads the Work Item's state, the claim is there.
    const getDispatch = store.getDispatch.bind(store)
    let missed = false
    store.getDispatch = async (...args) => {
      if (!missed) {
        missed = true
        return undefined
      }
      return getDispatch(...args)
    }
    const again = await postDispatch('key-1')
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual(await first.clone().json())
    expect(sent).toHaveLength(1)
  })

  test('answers as a replay a concurrent reservation with the same key whatever refuses the request now', async () => {
    const { store, sent } = configureDispatch()
    const first = await postDispatch('key-1')
    expect(first.status).toBe(201)
    // The replay reads no row first; the Team then stops accepting runs, after the first request reserved.
    const getDispatch = store.getDispatch.bind(store)
    let missed = false
    store.getDispatch = async (...args) => {
      if (!missed) {
        missed = true
        store.state.settings.set(`${workspaceId}|core-team`, { ...createDefaultAgentSettings('core-team'), acceptNewRuns: false })
        return undefined
      }
      return getDispatch(...args)
    }
    const again = await postDispatch('key-1')
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual(await first.clone().json())
    expect(sent).toHaveLength(1)
  })

  test('replays a concurrent reservation found before refusing only while the caller can still edit the Work Item', async () => {
    const { store, sent } = configureDispatch({ projectAccesses: editableReferoOnly })
    expect((await postDispatch('key-1')).status).toBe(201)
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    const getDispatch = store.getDispatch.bind(store)
    let missed = false
    store.getDispatch = async (...args) => {
      if (!missed) {
        missed = true
        // The Work Item moves to a Project the caller only views after the request authorized it.
        teamIssues.getTeamIssueDetail = moveToSecret(getTeamIssueDetail)
        return undefined
      }
      return getDispatch(...args)
    }
    try {
      const again = await postDispatch('key-1')
      expect(again.status).toBe(403)
      expect(sent).toHaveLength(1)
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
  })

  test('keeps the failure to check the key when the request has no time left to reserve', async () => {
    const previousAuditTable = process.env.AUDIT_EVENTS_TABLE_NAME
    process.env.AUDIT_EVENTS_TABLE_NAME = 'AuditEvents'
    try {
      const { store, sent } = configureDispatch()
      const auditEvents = getTestAppDependencies().workspace.auditEvents
      auditEvents.getEvent = async () => {
        // The audit read fails after using up the time the Lambda had left to send.
        await Bun.sleep(100)
        throw new Error('DynamoDB is unavailable')
      }
      const late = await app.request(dispatchesUrl, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 'key-1' },
        body: JSON.stringify(dispatchBody('42')),
      }, { lambdaContext: { getRemainingTimeInMillis: () => 13_050 } })
      expect(late.status).toBe(502)
      expect(sent).toHaveLength(0)
      expect(store.state.dispatches.size).toBe(0)
    } finally {
      if (previousAuditTable === undefined) delete process.env.AUDIT_EVENTS_TABLE_NAME
      else process.env.AUDIT_EVENTS_TABLE_NAME = previousAuditTable
    }
  })

  test('answers a concurrent reservation with the same key only while the caller can still edit the Work Item', async () => {
    const { store, sent } = configureDispatch({ projectAccesses: editableReferoOnly })
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      // A concurrent request with the same key reserves first, then the Work Item moves to a
      // Project the caller only views.
      await commit(items, fenceItemCount)
      teamIssues.getTeamIssueDetail = moveToSecret(getTeamIssueDetail)
      throw createAgentRunCommitConflictError()
    }
    try {
      const response = await postDispatch('key-1')
      expect(response.status).toBe(403)
      expect(sent).toHaveLength(0)
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
  })

  test('fences the Project membership that lets the caller edit a Work Item outside any Project', async () => {
    const { store, sent } = configureDispatch({ unassigned: true })
    const commit = store.commit.bind(store)
    const fencedKeys: unknown[] = []
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      for (const item of items) fencedKeys.push(item.ConditionCheck?.Key?.['entryKey'])
      // DynamoDB cancels the transaction when the member row was removed after the authorization.
      if (fencedKeys.some((entryKey) => typeof entryKey === 'string' && entryKey.startsWith('PROJECT_MEMBER#'))) {
        throw createAgentRunCommitConflictError()
      }
      return commit(items, fenceItemCount)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(fencedKeys).toContain('PROJECT_MEMBER#refero#demo@example.com')
    expect(sent).toHaveLength(0)
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('fences that the Project granting the edit of a Work Item outside any Project is still active in the Team', async () => {
    const { store, sent } = configureDispatch({ unassigned: true })
    const commit = store.commit.bind(store)
    const fencedKeys: unknown[] = []
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      for (const item of items) fencedKeys.push(item.ConditionCheck?.Key?.['entryKey'])
      return commit(items, fenceItemCount)
    }
    expect((await postDispatch('key-1')).status).toBe(201)
    expect(fencedKeys).toContain('PROJECT_MEMBER#refero#demo@example.com')
    // The Project row, checked active in the Team; the Team row is fenced once.
    expect(fencedKeys).toContain('PROJECT#refero')
    expect(fencedKeys.filter((entryKey) => entryKey === 'TEAM#core-team')).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })

  test('refuses a Work Item outside any Project once no active Project grants its edit', async () => {
    const { store, sent } = configureDispatch({ unassigned: true })
    const directory = getTestAppDependencies().workspace.projectDirectory
    const createChecks = directory.createActiveReferenceConditionChecks?.bind(directory)
    directory.createActiveReferenceConditionChecks = async (workspace, teamId, projectId) => {
      // The Project was archived after the authorization above.
      if (projectId !== undefined) throw new ProjectDataError(404, 'ProjectNotFound', 'The Project was not found.')
      if (!createChecks) throw new Error('The directory has no active reference checks.')
      return createChecks(workspace, teamId, projectId)
    }
    const response = await postDispatch('key-1')
    expect(response.status).toBe(403)
    expect(sent).toHaveLength(0)
    expect(store.state.dispatches.size).toBe(0)
  })

  test('answers 404 for a Work Item the caller cannot see', async () => {
    const { sent } = configureDispatch({ missing: true })
    expect((await postDispatch('key-1')).status).toBe(404)
    expect(sent).toHaveLength(0)
  })

  test('sends nothing when the chosen link moves to another Team before the dispatch commits', async () => {
    const { store, links, sent } = configureDispatch({ links: [link('42', 'acme/app'), link('44', 'acme/web')] })
    raceRepositoryLinkChange(store, links, () => {
      links.links.set(linkKey('42'), { ...link('42', 'acme/app', 'other-team'), revision: 2 })
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchRepositoryNotLinked' })
    expect(sent).toHaveLength(0)
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toBeUndefined()
  })

  test('sends nothing when the only link is removed before the dispatch commits', async () => {
    const { store, links, sent } = configureDispatch()
    raceRepositoryLinkChange(store, links, () => {
      links.links.delete(linkKey('42'))
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchBlocked', blockedReason: 'no-linked-repository' })
    expect(sent).toHaveLength(0)
  })

  test('asks for a retry when the chosen link changes but still serves the Work Item', async () => {
    const { store, links, sent } = configureDispatch()
    raceRepositoryLinkChange(store, links, () => {
      links.links.set(linkKey('42'), { ...link('42', 'acme/app'), documentPaths: ['docs/**'], revision: 2 })
    })
    const response = await postDispatch('key-1')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(sent).toHaveLength(0)

    expect((await postDispatch('key-2')).status).toBe(201)
    expect(sent).toHaveLength(1)
  })

  test('does not send a dispatch when the Work Item is deleted and created again with the same revision', async () => {
    const { store, sent } = configureDispatch()
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    let read: { revision: number, createdAt: string, key?: string } | undefined
    teamIssues.getTeamIssueDetail = async (...args) => {
      const detail = await getTeamIssueDetail(...args)
      read ??= { revision: detail.issue.revision, createdAt: detail.issue.createdAt, ...(detail.issue.key === undefined ? {} : { key: detail.issue.key }) }
      return detail
    }
    // The successor has the same Team, ID, and revision; only its creation time differs. The commit
    // honors the Work Item check the way DynamoDB does, since the in-memory store accepts it unchanged.
    const successorCreatedAt = '2099-01-01T00:00:00.000Z'
    let workItemCheck: NonNullable<Parameters<typeof store.commit>[0][number]['ConditionCheck']> | undefined
    const commit = store.commit.bind(store)
    store.commit = async (items, fenceItemCount) => {
      store.commit = commit
      workItemCheck = items.find((item) => item.ConditionCheck?.Key?.['issueId'] === 'task-1')?.ConditionCheck
      const values = workItemCheck?.ExpressionAttributeValues
      const conditions = workItemCheck?.ConditionExpression?.split(' AND ') ?? []
      // A successor passes only conditions that do not look at its creation time.
      if (conditions.includes('createdAt = :expectedCreatedAt') && values?.[':expectedCreatedAt'] !== successorCreatedAt) {
        throw createAgentRunCommitConflictError()
      }
      return commit(items, fenceItemCount)
    }
    let response: Response
    try {
      response = await postDispatch('key-1')
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'AgentDispatchConflict' })
    expect(sent).toHaveLength(0)
    // Every half must match what the decision read: a check that passed on the revision alone, or on
    // the creation time alone, would let the successor through.
    expect(read).toBeDefined()
    expect(workItemCheck?.ConditionExpression)
      .toBe('revision = :expectedRevision AND createdAt = :expectedCreatedAt AND #key = :expectedKey')
    expect(workItemCheck?.ExpressionAttributeValues).toEqual({
      ':expectedRevision': read?.revision,
      ':expectedCreatedAt': read?.createdAt,
      ':expectedKey': read?.key,
    })
  })
})
