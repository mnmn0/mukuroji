import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import type { ExchangeAgentRunDispatchResponse } from '@mukuroji/contracts'
import { InMemoryAgentRunStore, createAgentDispatch, type StoredAgentDispatch } from '../modules/agent-runs'
import { DeveloperPlatformError } from '../modules/developer-platform'
import { createInMemoryDeveloperPlatformAdapters } from '../modules/developer-platform/adapter-out/in-memory/developer-platform-adapters'
import {
  GITHUB_ACTIONS_OIDC_ISSUER,
  GitHubActionsOidcTokenVerifier,
  InMemoryGitHubIntegrationStore,
} from '../modules/github-integration'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

const workspaceId = 'user#demo@example.com'
const origin = 'https://app.example.com'
const exchangeUrl = 'http://localhost/api/integrations/github/agent-token'
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })

/** Environment values a test changes, restored after it. */
const savedEnvironment = { WEB_APP_ORIGINS: Bun.env.WEB_APP_ORIGINS, SOFTWARE_FACTORY: Bun.env.SOFTWARE_FACTORY }

beforeEach(() => {
  Bun.env.WEB_APP_ORIGINS = origin
})

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete Bun.env[name]
    else Bun.env[name] = value
  }
  resetTestApp()
})

/**
 * Signs a GitHub Actions OIDC token with the test key.
 *
 * @param overrides - Claims to replace.
 * @returns The compact JWT.
 */
function actionsToken(overrides: Record<string, unknown> = {}): string {
  const nowSeconds = Math.floor(Date.now() / 1_000)
  const claims = {
    iss: GITHUB_ACTIONS_OIDC_ISSUER,
    aud: origin,
    repository: 'acme/app',
    repository_id: '42',
    event_name: 'repository_dispatch',
    run_id: '987654321',
    actor: 'octocat',
    iat: nowSeconds - 5,
    nbf: nowSeconds - 5,
    exp: nowSeconds + 300,
    ...overrides,
  }
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: 'key-1' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), signingKey.privateKey).toString('base64url')}`
}

/**
 * Configures Work Item `task-1` (`CORE-1`) in Project `refero` assigned to the dispatcher, the
 * GitHub App with keys that verify {@link actionsToken}, and in-memory stores.
 *
 * @param overrides - Fixture options.
 * @returns The Agent Run store and the Developer Platform adapters.
 */
function configureExchange(overrides: {
  /** Assignee of the Work Item now; the dispatcher by default. */
  assignee?: string
  /** Whether the deployment has a GitHub App. */
  appConfigured?: boolean
} = {}) {
  const store = new InMemoryAgentRunStore()
  const platform = createInMemoryDeveloperPlatformAdapters()
  configureFakeProjectClients(true, {
    directoryId: workspaceId,
    role: 'member',
    workspaceRole: 'member',
    detailAssigneeUserId: overrides.assignee ?? 'demo@example.com',
    detailWorkflowStatusId: 'todo',
    detailStatusCategory: 'unstarted',
    detailAssignedProjectId: 'refero',
    detailKeys: { 'task-1': 'CORE-1' },
  })
  const links = new InMemoryGitHubIntegrationStore()
  links.links.set([workspaceId, '42'].join('\u0000'), {
    installationId: '7', repositoryId: '42', repository: 'acme/app', private: true, teamId: 'core-team', revision: 1,
    linkedAt: '2026-12-01T00:00:00.000Z',
  })
  const { n, e } = signingKey.publicKey.export({ format: 'jwk' })
  const integration = getTestAppDependencies().workItems.githubIntegration
  setTestAppDependencies({
    agentRuns: store,
    ...platform,
    githubIntegration: {
      ...integration,
      workspaceId,
      store: links,
      credentials: {
        /**
         * Returns credentials unless the App is not configured.
         *
         * @returns The credentials, or null.
         */
        async read() {
          return overrides.appConfigured === false ? null : { appId: '1', privateKey: 'unused', webhookSecrets: ['unused'] }
        },
      },
      dispatcher: {
        /**
         * Accepts every dispatch.
         *
         * @param reference - Repository.
         * @returns The linked name.
         */
        async dispatchRepositoryEvent(reference) {
          return reference.repository
        },
        /**
         * Reads the linked name.
         *
         * @param reference - Repository.
         * @returns The linked name.
         */
        async readRepositoryName(reference) {
          return reference.repository
        },
      },
      actionsTokens: new GitHubActionsOidcTokenVerifier(async () => ({ keys: [{ kty: 'RSA', alg: 'RS256', kid: 'key-1', n, e }] })),
    },
  })
  return { store, platform }
}

/**
 * Records a dispatch of `task-1` to `acme/app` by `demo@example.com`.
 *
 * @param store - Agent Run store.
 * @param at - Recording time; now by default.
 * @param projectId - Project recorded on the dispatch; the Work Item's current one by default, and
 *   none when null.
 * @returns The dispatch, confirmed as sent, of the Work Item's current generation.
 */
async function seedDispatch(store: InMemoryAgentRunStore, at = new Date(), projectId?: string | null): Promise<StoredAgentDispatch> {
  const { issue } = await getTestAppDependencies().workItems.teamIssues.getTeamIssueDetail(
    workspaceId, 'core-team', 'task-1', { consistentIssueRead: true, includeEvents: false },
  )
  const dispatch = createAgentDispatch({
    directoryId: workspaceId,
    teamId: 'core-team',
    dispatchId: 'dsp_0123456789abcdef0123456789abcdef',
    workItemId: 'task-1',
    ...(issue.key === undefined ? {} : { workItemKey: issue.key }),
    workItemCreatedAt: issue.createdAt,
    ...recordedProject(projectId === undefined ? issue.assignedProjectId : projectId ?? undefined),
    memberId: 'demo@example.com',
    repositoryId: '42',
    installationId: '7',
    repository: 'acme/app',
    correlationId: 'request-1',
    now: at,
  })
  store.applyTransactItems(store.createDispatchItems(dispatch))
  // GitHub took the event.
  store.applyTransactItems(store.createDispatchSentItems(dispatch, dispatch.repository))
  return { ...dispatch, state: 'dispatched' }
}

/**
 * Builds the Project field of a dispatch.
 *
 * @param projectId - Project, if any.
 * @returns The field, or nothing for a Work Item without a Project.
 */
function recordedProject(projectId: string | undefined): { workItemProjectId?: string } {
  return projectId === undefined ? {} : { workItemProjectId: projectId }
}

/**
 * Sends an exchange request.
 *
 * @param token - Bearer token; omitted when undefined.
 * @param body - Request body.
 * @returns The response.
 */
function exchange(token: string | undefined, body: unknown = { teamId: 'core-team', dispatchId: 'dsp_0123456789abcdef0123456789abcdef' }) {
  return app.request(exchangeUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/**
 * Expects the uniform refusal that does not tell which check failed.
 *
 * @param response - Exchange response.
 */
async function expectRejected(response: Response): Promise<void> {
  expect(response.status).toBe(401)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({ code: 'AgentTokenExchangeRejected', message: 'The token cannot be exchanged.' })
}

describe('GitHub agent token exchange', () => {
  test('exchanges a dispatch the Web recorded for a working personal key and the MCP settings, once', async () => {
    const { store } = configureExchange()
    const dispatched = await app.request('http://localhost/api/teams/core-team/work-items/task-1/agent-runs/dispatches', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', 'Idempotency-Key': 'key-1' },
      body: JSON.stringify({ repositoryId: '42', expectedCreatedAt: '2026-06-08T00:00:00.000Z', expectedKey: 'CORE-1' }),
    })
    expect(dispatched.status).toBe(201)
    const { dispatch } = await dispatched.json() as { dispatch: { dispatchId: string } }

    const response = await exchange(actionsToken(), { teamId: 'core-team', dispatchId: dispatch.dispatchId })
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = await response.json() as ExchangeAgentRunDispatchResponse
    expect(body).toEqual({
      token: expect.stringMatching(/^mk_key/u),
      expiresAt: expect.any(String),
      mcp: {
        url: origin,
        teamId: 'core-team',
        assigneeId: 'demo@example.com',
        projectId: 'refero',
        runtime: 'claude-code',
        agentName: 'github-actions',
        instanceId: dispatch.dispatchId,
      },
      workItem: { id: 'task-1', key: 'CORE-1', createdAt: expect.any(String), revision: expect.any(Number) },
    })
    const { issue } = await getTestAppDependencies().workItems.teamIssues.getTeamIssueDetail(
      workspaceId, 'core-team', 'task-1', { consistentIssueRead: true, includeEvents: false },
    )
    // The agent starts the task with the revision the credential was fenced on, and checks the generation.
    expect(body.workItem).toMatchObject({ createdAt: issue.createdAt, revision: issue.revision })
    const lifetimeHours = (Date.parse(body.expiresAt) - Date.now()) / 3_600_000
    expect(lifetimeHours).toBeGreaterThan(5.9)
    expect(lifetimeHours).toBeLessThanOrEqual(6)
    expect(await store.getDispatch(workspaceId, 'core-team', dispatch.dispatchId)).toMatchObject({
      state: 'exchanged', exchangedAt: expect.any(String), workItemProjectId: 'refero',
    })
    // The claim stays until it expires, so the Work Item is not dispatched again while the agent starts.
    expect(await store.getDispatchClaim(workspaceId, 'core-team', 'task-1')).toMatchObject({ dispatchId: dispatch.dispatchId })

    // The key reads the Work Item through the Public API as the dispatcher.
    const read = await app.request('http://localhost/api/v1/work-items/task-1?teamId=core-team', {
      headers: { Authorization: `Bearer ${body.token}` },
    })
    expect(read.status).toBe(200)
    const keys = await getTestAppDependencies().developerPlatform.apiKeys.listPersonalApiKeys(workspaceId, 'demo@example.com')
    expect(keys).toEqual([expect.objectContaining({
      name: 'GitHub agent CORE-1', scopes: ['work-items:read', 'work-items:write'], status: 'active',
    })])

    await expectRejected(await exchange(actionsToken(), { teamId: 'core-team', dispatchId: dispatch.dispatchId }))
  })

  test('refuses a dispatch past its exchange deadline', async () => {
    const { store } = configureExchange()
    await seedDispatch(store, new Date(Date.now() - 31 * 60_000))
    await expectRejected(await exchange(actionsToken()))
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'dispatched' })])
  })

  const rejections: [name: string, token: () => string | undefined][] = [
    ['a token from another repository', () => actionsToken({ repository_id: '43', repository: 'acme/other' })],
    ['a token of a run another event started', () => actionsToken({ event_name: 'workflow_dispatch' })],
    ['a token for another audience', () => actionsToken({ aud: 'https://github.com/acme' })],
    ['an expired token', () => {
      const issuedAt = Math.floor(Date.now() / 1_000) - 400
      return actionsToken({ iat: issuedAt, nbf: issuedAt, exp: issuedAt + 300 })
    }],
    ['a token with a broken signature', () => `${actionsToken().slice(0, -4)}AAAA`],
    ['no token', () => undefined],
  ]
  for (const [name, token] of rejections) {
    test(`refuses ${name} the same way and leaves the dispatch pending`, async () => {
      const { store } = configureExchange()
      await seedDispatch(store)
      await expectRejected(await exchange(token()))
      expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'dispatched' })])
    })
  }

  test('refuses an unknown dispatch the same way, and a malformed body only after a valid token', async () => {
    configureExchange()
    await expectRejected(await exchange(actionsToken()))
    await expectRejected(await exchange(undefined, 'not json'))
    const malformed = await exchange(actionsToken(), { teamId: 'core-team', dispatchId: 'dsp_1' })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toMatchObject({ code: 'InvalidAgentTokenExchange' })
    expect((await exchange(actionsToken(), 'x'.repeat(2_000))).status).toBe(413)
  })

  test('consumes the dispatch but issues no key when the dispatcher is no longer the assignee', async () => {
    const { store, platform } = configureExchange({ assignee: 'sato@example.com' })
    await seedDispatch(store)
    const response = await exchange(actionsToken())
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'not-assignee' })
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'exchanged' })])
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  for (const [name, recorded] of [['another Project', 'other-project'], ['no Project', null]] as const) {
    test(`consumes the dispatch but issues no key when the Work Item was in ${name} at the dispatch`, async () => {
      const { store, platform } = configureExchange()
      await seedDispatch(store, new Date(), recorded)
      const response = await exchange(actionsToken())
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'not-assignee' })
      expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'exchanged' })])
      expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
    })
  }

  test('consumes the dispatch but issues no key when the Workspace turned personal keys off', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    await platform.apiKeys.updatePersonalCredentialPolicy({
      workspaceId, updatedByUserId: 'admin@example.com', input: { selfIssuanceEnabled: false },
    })
    const response = await exchange(actionsToken())
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'personal-credentials-disabled' })
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'exchanged' })])
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('writes the key only while the Work Item is the revision and creation the check read', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    const checked: { revision: number; createdAt: string; key: string | undefined }[] = []
    teamIssues.getTeamIssueDetail = async (...args) => {
      const detail = await getTeamIssueDetail(...args)
      checked.push({ revision: detail.issue.revision, createdAt: detail.issue.createdAt, key: detail.issue.key })
      return detail
    }
    const createApiKey = platform.apiKeys.createApiKey.bind(platform.apiKeys)
    const requests: Parameters<typeof createApiKey>[0][] = []
    platform.apiKeys.createApiKey = async (request) => {
      requests.push(request)
      return createApiKey(request)
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
    expect(response.status).toBe(200)
    expect(checked).toHaveLength(1)
    expect(requests).toHaveLength(1)
    // The Work Item's generation is its creation time and key, which a Work Item created again under
    // the same ID does not share.
    expect(checked[0]?.key).toBeDefined()
    expect(requests[0]?.externalConditionChecks).toContainEqual({
      tableName: expect.any(String),
      key: { directoryTeamId: expect.stringContaining('core-team'), issueId: 'task-1' },
      conditionExpression: 'revision = :expectedRevision AND createdAt = :expectedCreatedAt AND #key = :expectedKey',
      expressionAttributeNames: { '#key': 'key' },
      expressionAttributeValues: {
        ':expectedRevision': checked[0]?.revision,
        ':expectedCreatedAt': checked[0]?.createdAt,
        ':expectedKey': checked[0]?.key ?? '',
      },
    })
    // The dispatcher's membership in a role that may issue personal keys is fenced too.
    expect(requests[0]?.externalConditionChecks).toContainEqual(expect.objectContaining({
      key: expect.objectContaining({ recordKey: 'MEMBER#demo@example.com' }),
    }))
    // The key's audit event keeps the exchange request's correlation ID.
    expect(requests[0]?.correlationId).toBe(response.headers.get('X-Correlation-Id') ?? 'missing')
    // So is the claim: a later reservation that takes it once this one expires stops the key.
    const [dispatch] = [...store.state.dispatches.values()]
    expect(requests[0]?.externalConditionChecks).toContainEqual(expect.objectContaining({
      conditionExpression: '#dispatchId = :dispatchId AND #expiresAt = :expiresAt',
      expressionAttributeValues: { ':dispatchId': dispatch?.dispatchId, ':expiresAt': dispatch?.exchangeDeadline },
    }))
  })

  test('refuses the exchange when the key write loses to a later reservation that took the expired claim', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    platform.apiKeys.createApiKey = async () => {
      // The reservation expired during the checks and another dispatch took the claim, so the
      // write's claim condition failed.
      for (const [claimKey, claim] of store.state.dispatchClaims) {
        store.state.dispatchClaims.set(claimKey, {
          ...claim, dispatchId: 'dsp_ffffffffffffffffffffffffffffffff', expiresAt: '2099-01-01T00:00:00.000Z',
        })
      }
      throw new DeveloperPlatformError(409, 'DeveloperPlatformConcurrentMutation', 'Developer platform resource changed.')
    }
    const response = await exchange(actionsToken())
    expect(response.status).toBe(401)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeRejected' })
    expect(body.token).toBeUndefined()
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test.each([
    ['a later creation time and its own key', { key: 'CORE-999', createdAt: new Date(Date.now() + 60_000).toISOString() }],
    // Created again in the same millisecond: only the key tells the two apart.
    ['the same creation time but its own key', { key: 'CORE-999' }],
  ])('refuses as not the assignee when the Work Item was created again under the same ID with %s', async (_, successor) => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    // The successor keeps the ID and the assignee but is another creation.
    teamIssues.getTeamIssueDetail = async (...args) => {
      const detail = await getTeamIssueDetail(...args)
      return { ...detail, issue: { ...detail.issue, ...successor } }
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
    expect(response.status).toBe(403)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'not-assignee' })
    expect(body.token).toBeUndefined()
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'exchanged' })])
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('refuses as not the assignee when the key write loses to a Work Item change, even one undone', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const teamIssues = getTestAppDependencies().workItems.teamIssues
    const getTeamIssueDetail = teamIssues.getTeamIssueDetail
    let changed = false
    teamIssues.getTeamIssueDetail = async (...args) => {
      const detail = await getTeamIssueDetail(...args)
      // Reassigned away and back: the same assignee at a later revision.
      return changed ? { ...detail, issue: { ...detail.issue, revision: detail.issue.revision + 2 } } : detail
    }
    platform.apiKeys.createApiKey = async () => {
      // The Work Item changed between the check and the write, so the write's Work Item condition failed.
      changed = true
      throw new DeveloperPlatformError(409, 'DeveloperPlatformConcurrentMutation', 'Developer platform resource changed.')
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      teamIssues.getTeamIssueDetail = getTeamIssueDetail
    }
    expect(response.status).toBe(403)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'not-assignee' })
    expect(body.token).toBeUndefined()
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'exchanged' })])
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('refuses as an inactive member when the key write loses to the dispatcher leaving the Workspace', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const workspaceAccess = getTestAppDependencies().workspace.workspaceAccess
    const getActiveMember = workspaceAccess.getActiveMember
    let left = false
    workspaceAccess.getActiveMember = async (...args) => left ? undefined : getActiveMember.apply(workspaceAccess, args)
    platform.apiKeys.createApiKey = async () => {
      // The membership changed between the check and the write, so the write's membership condition failed.
      left = true
      throw new DeveloperPlatformError(409, 'DeveloperPlatformConcurrentMutation', 'Developer platform resource changed.')
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      workspaceAccess.getActiveMember = getActiveMember
    }
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'member-inactive' })
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('fences the key write on the member row as read before the eligibility', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const dependencies = getTestAppDependencies()
    const workspaceAccess = dependencies.workspace.workspaceAccess
    const cognito = dependencies.authentication.cognito
    const createMembership = workspaceAccess.createActiveMemberConditionCheck
    const getUserGroups = cognito.getUserGroups
    if (!createMembership) throw new Error('The test harness must fence memberships.')
    const calls: string[] = []
    const conditions: unknown[] = []
    workspaceAccess.createActiveMemberConditionCheck = async (...args) => {
      calls.push('membership')
      const condition = await createMembership.apply(workspaceAccess, args)
      conditions.push(condition?.ConditionCheck)
      return condition
    }
    cognito.getUserGroups = async (...args) => {
      calls.push('groups')
      return getUserGroups.apply(cognito, args)
    }
    const createApiKey = platform.apiKeys.createApiKey.bind(platform.apiKeys)
    let fenced: unknown[] = []
    platform.apiKeys.createApiKey = async (request) => {
      fenced = [...request.externalConditionChecks ?? []]
      return createApiKey(request)
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      workspaceAccess.createActiveMemberConditionCheck = createMembership
      cognito.getUserGroups = getUserGroups
    }
    expect(response.status).toBe(200)
    // The member row is read for the fence before the eligibility reads it and the sign-in groups.
    expect(calls[0]).toBe('membership')
    expect(calls).toContain('groups')
    expect(conditions).toHaveLength(1)
    const [membership] = conditions
    if (typeof membership !== 'object' || membership === null || !('Key' in membership)) throw new Error('Expected the member condition.')
    expect(fenced).toContainEqual(expect.objectContaining({ key: membership.Key }))
  })

  test('withholds and revokes the key when a sign-in group change after the write removes the eligibility', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const dependencies = getTestAppDependencies()
    const workspaceAccess = dependencies.workspace.workspaceAccess
    const cognito = dependencies.authentication.cognito
    const getActiveMember = workspaceAccess.getActiveMember
    const getUserGroups = cognito.getUserGroups
    /**
     * Reports whether the key has been written yet.
     *
     * @returns Whether any personal key exists.
     */
    const issued = async () => (await platform.apiKeys.listPersonalApiKeys(workspaceId)).length > 0
    // Groups the identity provider holds outside any table changed after the write; the access they
    // gave is gone.
    cognito.getUserGroups = async (...args) => await issued() ? ['directory-group-removed'] : getUserGroups.apply(cognito, args)
    workspaceAccess.getActiveMember = async (...args) => {
      const member = await getActiveMember.apply(workspaceAccess, args)
      return member && await issued() ? { ...member, role: 'guest' } : member
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      workspaceAccess.getActiveMember = getActiveMember
      cognito.getUserGroups = getUserGroups
    }
    expect(response.status).toBe(403)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'personal-credentials-disabled' })
    expect(body.token).toBeUndefined()
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([expect.objectContaining({ status: 'revoked' })])
  })

  test('withholds and revokes the key when only losing the system administrator group removes the eligibility', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const dependencies = getTestAppDependencies()
    const workspaceAccess = dependencies.workspace.workspaceAccess
    const cognito = dependencies.authentication.cognito
    const getActiveMember = workspaceAccess.getActiveMember
    const getUserGroups = cognito.getUserGroups
    /**
     * Reports whether the key has been written yet.
     *
     * @returns Whether any personal key exists.
     */
    const issued = async () => (await platform.apiKeys.listPersonalApiKeys(workspaceId)).length > 0
    // A guest may issue personal keys only as a system administrator.
    workspaceAccess.getActiveMember = async (...args) => {
      const member = await getActiveMember.apply(workspaceAccess, args)
      return member ? { ...member, role: 'guest' } : member
    }
    // The group is removed in the identity provider after the write; nothing in a table changes.
    cognito.getUserGroups = async () => await issued() ? [] : ['mukuroji-system-admins']
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      workspaceAccess.getActiveMember = getActiveMember
      cognito.getUserGroups = getUserGroups
    }
    expect(response.status).toBe(403)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'personal-credentials-disabled' })
    expect(body.token).toBeUndefined()
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([expect.objectContaining({ status: 'revoked' })])
  })

  test('revokes the key and answers 503 when the sign-in groups cannot be read after the write', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const cognito = getTestAppDependencies().authentication.cognito
    const getUserGroups = cognito.getUserGroups
    /**
     * Reports whether the key has been written yet.
     *
     * @returns Whether any personal key exists.
     */
    const issued = async () => (await platform.apiKeys.listPersonalApiKeys(workspaceId)).length > 0
    cognito.getUserGroups = async (...args) => {
      if (await issued()) throw new Error('identity provider unavailable')
      return getUserGroups.apply(cognito, args)
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      cognito.getUserGroups = getUserGroups
    }
    expect(response.status).toBe(503)
    const body = await response.json() as Record<string, unknown>
    expect(body).toMatchObject({ code: 'AgentTokenExchangeUnavailable' })
    expect(body.token).toBeUndefined()
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([expect.objectContaining({ status: 'revoked' })])
  })

  test('logs the correlation ID and leaves the key unreturned when revoking the withheld key fails', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const cognito = getTestAppDependencies().authentication.cognito
    const getUserGroups = cognito.getUserGroups
    const revokeApiKey = platform.apiKeys.revokeApiKey
    /**
     * Reports whether the key has been written yet.
     *
     * @returns Whether any personal key exists.
     */
    const issued = async () => (await platform.apiKeys.listPersonalApiKeys(workspaceId)).length > 0
    cognito.getUserGroups = async (...args) => {
      if (await issued()) throw new Error('identity provider unavailable')
      return getUserGroups.apply(cognito, args)
    }
    platform.apiKeys.revokeApiKey = async () => {
      throw new Error('store unavailable')
    }
    const warn = spyOn(console, 'warn')
    let response: Response
    let logged: unknown[]
    try {
      response = await exchange(actionsToken())
      logged = warn.mock.calls.map((call) => call[0])
    } finally {
      warn.mockRestore()
      cognito.getUserGroups = getUserGroups
      platform.apiKeys.revokeApiKey = revokeApiKey
    }
    expect(response.status).toBe(503)
    const body = await response.json() as Record<string, unknown>
    expect(body.token).toBeUndefined()
    const failure = logged
      .filter((entry): entry is string => typeof entry === 'string' && entry.includes('Could not revoke'))
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
    // The exchange request's own correlation ID, which the API also answers with.
    const correlationId = response.headers.get('X-Correlation-Id')
    expect(correlationId).toBeTruthy()
    expect(failure).toEqual([expect.objectContaining({ correlationId, dispatchId: expect.any(String) })])
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([expect.objectContaining({ status: 'active' })])
  })

  test('writes no key when the member row changes while the eligibility is read', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    const dependencies = getTestAppDependencies()
    const workspaceAccess = dependencies.workspace.workspaceAccess
    const cognito = dependencies.authentication.cognito
    const getActiveMember = workspaceAccess.getActiveMember
    const getUserGroups = cognito.getUserGroups
    let demoted = false
    // The member becomes a guest after the fence read the row, while the eligibility reads the groups.
    cognito.getUserGroups = async (...args) => {
      demoted = true
      return getUserGroups.apply(cognito, args)
    }
    workspaceAccess.getActiveMember = async (...args) => {
      const member = await getActiveMember.apply(workspaceAccess, args)
      return member && demoted ? { ...member, role: 'guest' } : member
    }
    const createApiKey = platform.apiKeys.createApiKey.bind(platform.apiKeys)
    platform.apiKeys.createApiKey = async (request) => {
      // The fenced member row is no longer the version read, so the write's condition fails, as in DynamoDB.
      if (demoted) throw new DeveloperPlatformError(409, 'DeveloperPlatformConcurrentMutation', 'Developer platform resource changed.')
      return createApiKey(request)
    }
    let response: Response
    try {
      response = await exchange(actionsToken())
    } finally {
      workspaceAccess.getActiveMember = getActiveMember
      cognito.getUserGroups = getUserGroups
    }
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'personal-credentials-disabled' })
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('refuses as personal keys turned off when the key write loses to that policy change', async () => {
    const { store, platform } = configureExchange()
    await seedDispatch(store)
    platform.apiKeys.createApiKey = async () => {
      // The policy changed between the check and the write, so the write's policy condition failed.
      await platform.apiKeys.updatePersonalCredentialPolicy({
        workspaceId, updatedByUserId: 'admin@example.com', input: { selfIssuanceEnabled: false },
      })
      throw new DeveloperPlatformError(409, 'DeveloperPlatformConcurrentMutation', 'Developer platform resource changed.')
    }
    const response = await exchange(actionsToken())
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeForbidden', reason: 'personal-credentials-disabled' })
    expect(await platform.apiKeys.listPersonalApiKeys(workspaceId)).toEqual([])
  })

  test('answers 404 while the GitHub App is not configured', async () => {
    const { store } = configureExchange({ appConfigured: false })
    await seedDispatch(store)
    const response = await exchange(actionsToken())
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ code: 'GitHubAppNotConfigured' })
  })

  test('answers 503 when the deployment omits Software factory', async () => {
    const { store } = configureExchange()
    await seedDispatch(store)
    Bun.env.SOFTWARE_FACTORY = 'disabled'
    const response = await exchange(actionsToken())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'SoftwareFactoryNotDeployed' })
    expect([...store.state.dispatches.values()]).toEqual([expect.objectContaining({ state: 'dispatched' })])
  })

  test('refuses every token while the deployment has no Web app origin to check the audience against', async () => {
    const { store } = configureExchange()
    await seedDispatch(store)
    Bun.env.WEB_APP_ORIGINS = ''
    const response = await exchange(actionsToken())
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'AgentTokenExchangeUnavailable' })
  })
})
