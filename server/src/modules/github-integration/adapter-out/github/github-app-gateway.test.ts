import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { expect, test } from 'bun:test'
import { CachedGitHubAppCredentialSource, parseGitHubAppSecret } from '../secrets-manager/github-app-credential-source'
import { createGitHubAppJwt, GitHubAppHttpGateway, type GitHubFetch } from './github-app-gateway'

/** RSA key of the fake App. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()

/** Secret JSON of the fake App. */
const secret = JSON.stringify({ appId: '123', privateKey: privateKeyPem, webhookSecret: 'webhook-secret-of-at-least-20-characters' })

/**
 * Builds a JSON response.
 *
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

test('parses the App secret and treats the stack placeholder as not configured', () => {
  expect(parseGitHubAppSecret(secret)).toMatchObject({ appId: '123', webhookSecrets: ['webhook-secret-of-at-least-20-characters'] })
  expect(parseGitHubAppSecret(JSON.stringify({ placeholder: 'generated' }))).toBeNull()
  expect(() => parseGitHubAppSecret(JSON.stringify({ appId: '123' }))).toThrow('GitHub App secret must hold')
  expect(() => parseGitHubAppSecret(JSON.stringify({ appId: '123', privateKey: 'not a key', webhookSecret: 'webhook-secret-of-at-least-20-characters' })))
    .toThrow('GitHub App secret must hold')
  expect(() => parseGitHubAppSecret(JSON.stringify({ appId: '123', privateKey: privateKeyPem, webhookSecret: 'short' }))).toThrow('GitHub App secret must hold')
  expect(parseGitHubAppSecret(JSON.stringify({ ...JSON.parse(secret), previousWebhookSecret: 'previous-secret-of-20-characters' }))?.webhookSecrets)
    .toEqual(['webhook-secret-of-at-least-20-characters', 'previous-secret-of-20-characters'])
})

test('reuses the read secret for five minutes and retries a failed read', async () => {
  let now = 0
  let reads = 0
  let fail = true
  const source = new CachedGitHubAppCredentialSource(async () => {
    reads += 1
    if (fail) throw new Error('throttled')
    return secret
  }, () => now)
  await expect(source.read()).rejects.toMatchObject({ code: 'GitHubAppCredentialsUnavailable' })
  fail = false
  expect((await source.read())?.appId).toBe('123')
  now = 4 * 60_000
  await source.read()
  expect(reads).toBe(2)
  now = 6 * 60_000
  await source.read()
  expect(reads).toBe(3)
})

test('signs the App JWT with RS256 for the App ID', () => {
  const jwt = createGitHubAppJwt({ appId: '123', privateKey: privateKeyPem }, 1_700_000_000_000)
  const [header, payload, signature] = jwt.split('.')
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
  expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({ iat: 1_699_999_940, exp: 1_700_000_540, iss: '123' })
  expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey(privateKey), Buffer.from(signature, 'base64url'))).toBe(true)
})

test('mints one installation token, reads pull requests by number, and reports missing ones', async () => {
  const requests: { url: string, authorization: string, body?: unknown, redirect?: string }[] = []
  const fetchImplementation: GitHubFetch = async (url, init) => {
    const headers = new Headers(init.headers)
    requests.push({
      url,
      authorization: headers.get('Authorization') ?? '',
      ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) } : {}),
      ...(init.redirect ? { redirect: init.redirect } : {}),
    })
    if (url.endsWith('/app/installations/7/access_tokens')) {
      return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    }
    if (url.endsWith('/graphql')) {
      return json(200, {
        data: {
          repository: {
            pr0: {
              number: 5,
              title: 'Title',
              url: 'https://github.com/acme/app/pull/5',
              state: 'OPEN',
              isDraft: false,
              createdAt: '2026-11-27T00:00:00Z',
              updatedAt: '2026-11-28T00:00:00Z',
              headRefName: 'feature',
              baseRefName: 'main',
              headRefOid: 'a'.repeat(40),
              mergeable: 'CONFLICTING',
              reviewDecision: null,
              baseRepository: { databaseId: 42, nameWithOwner: 'acme/app' },
              author: { login: 'alice' },
              reviewRequests: { nodes: [] },
              latestOpinionatedReviews: { nodes: [] },
              commits: { nodes: [] },
            },
            pr1: null,
          },
        },
        errors: [{ type: 'NOT_FOUND', path: ['repository', 'pr1'], message: 'Could not resolve' }],
      })
    }
    return json(404, {})
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  const result = await gateway.readPullRequests(reference, [5, 6], '2026-11-28T01:00:00.000Z')
  expect(result.missing).toEqual([6])
  expect(result.snapshots).toMatchObject([{ number: 5, mergeable: 'conflicting', reviewDecision: 'none', checks: { state: 'none' } }])
  await gateway.readPullRequests(reference, [5, 6], '2026-11-28T01:00:00.000Z')
  expect(requests.map((request) => request.url)).toEqual([
    'https://api.github.com/app/installations/7/access_tokens',
    'https://api.github.com/graphql',
    'https://api.github.com/graphql',
  ])
  expect(requests[0].authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/u)
  expect(requests[1].authorization).toBe('token ghs_installation')
  expect(requests.every((request) => request.redirect === 'error')).toBe(true)
  expect(requests[1].body).toMatchObject({ variables: { owner: 'acme', name: 'app' } })
  await expect(gateway.readPullRequests(reference, [], 'now')).rejects.toMatchObject({ code: 'GitHubResponseMalformed' })
})

test('fails a GraphQL error other than a missing pull request', async () => {
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(200, { data: { repository: null }, errors: [{ type: 'RATE_LIMITED', path: ['repository'] }] })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  await expect(gateway.readOpenPullRequests({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, {}, 'now'))
    .rejects.toMatchObject({ code: 'GitHubGraphQLFailed', retryable: true })
})

test('retries a rate limited 403 but treats a plain 403 as a repository the installation cannot read', async () => {
  let answer: Response = json(403, { message: 'Resource not accessible by integration' })
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : answer
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  expect(await gateway.readRepositoryName(reference)).toBeNull()
  answer = new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  await expect(gateway.readRepositoryName(reference)).rejects.toMatchObject({ code: 'GitHubRateLimited', retryable: true })
  answer = new Response('{}', { status: 403, headers: { 'retry-after': '60' } })
  await expect(gateway.readRepositoryName(reference)).rejects.toMatchObject({ code: 'GitHubRateLimited', retryable: true })
})

test('looks up a repository by its current name without following a rename', async () => {
  let answer: Response = json(200, { id: 43, full_name: 'Acme/Lib', private: false })
  const requests: { url: string, redirect: RequestRedirect | undefined }[] = []
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requests.push({ url, redirect: init?.redirect })
    return answer
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  expect(await gateway.readRepositoryIdByName('7', 'acme/lib')).toBe('43')
  expect(requests).toEqual([{ url: 'https://api.github.com/repos/acme/lib', redirect: 'manual' }])
  // A renamed repository's old name redirects, and the name it redirects from does not count.
  answer = new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/43' } })
  expect(await gateway.readRepositoryIdByName('7', 'acme/old-lib')).toBeNull()
  answer = json(404, { message: 'Not Found' })
  expect(await gateway.readRepositoryIdByName('7', 'acme/gone')).toBeNull()
  answer = json(200, { id: 44, full_name: 'acme/other', private: false })
  expect(await gateway.readRepositoryIdByName('7', 'acme/lib')).toBeNull()
  // A name GitHub would not accept is not asked for.
  expect(await gateway.readRepositoryIdByName('7', '../x')).toBeNull()
  expect(requests).toHaveLength(4)
})

test('sends a repository dispatch with its own scoped token and classifies GitHub\'s refusals', async () => {
  let answer: Response = new Response(null, { status: 204 })
  const requests: { method: string | undefined, url: string, authorization: string | null, body: unknown }[] = []
  const minted: unknown[] = []
  const revoked: (string | null)[] = []
  /**
   * Answers the token, repository, revocation, and dispatch requests of one dispatch, recording each.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) {
      const scope: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      minted.push(scope)
      // The installation itself can write Contents; a narrowed token gets what it asked for.
      if (scope === undefined) {
        return json(201, {
          token: 'ghs_granted', expires_at: '2026-11-28T02:00:00Z',
          permissions: { contents: 'write', metadata: 'read', pull_requests: 'read' },
        })
      }
      const dispatching = typeof scope === 'object' && scope !== null && 'repository_ids' in scope
      return json(201, { token: dispatching ? 'ghs_dispatch' : 'ghs_read', expires_at: '2026-11-28T02:00:00Z' })
    }
    if (init.method === 'DELETE') {
      revoked.push(new Headers(init.headers).get('Authorization'))
      return new Response(null, { status: 204 })
    }
    if (new URL(url).pathname === '/repositories/42') {
      expect(new Headers(init.headers).get('Authorization')).toBe('token ghs_read')
      return json(200, { id: 42, full_name: 'acme/app', private: true })
    }
    requests.push({
      method: init.method,
      url,
      authorization: new Headers(init.headers).get('Authorization'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return answer
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  const payload = { teamId: 'core', workItemId: 'task-1', dispatchId: 'dsp_1' }
  await gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', payload)
  expect(requests).toEqual([{
    method: 'POST',
    url: 'https://api.github.com/repos/acme/app/dispatches',
    authorization: 'token ghs_dispatch',
    body: { event_type: 'mukuroji-agent-run', client_payload: payload },
  }])
  // Reads use a cached read-only token; the dispatch token names one repository and is revoked.
  expect(minted).toEqual([
    undefined,
    { permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' } },
    { repository_ids: [42], permissions: { contents: 'write', metadata: 'read' } },
  ])
  // The dispatch token is revoked without the caller waiting on it.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(revoked).toEqual(['token ghs_granted', 'token ghs_dispatch'])

  // An App without the Contents write permission, or a repository it cannot read, is refused for good.
  for (const status of [403, 404, 422]) {
    answer = json(status, { message: 'Resource not accessible by integration' })
    await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', payload))
      .rejects.toMatchObject({ code: 'GitHubDispatchRejected', retryable: false })
  }
  answer = json(502, {})
  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', payload))
    .rejects.toMatchObject({ code: 'GitHubRequestRejected', retryable: true })
  answer = new Response('{}', { status: 403, headers: { 'retry-after': '60' } })
  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', payload))
    .rejects.toMatchObject({ code: 'GitHubRateLimited', retryable: true })

  // GitHub accepts at most 10 payload properties, so a larger payload is not sent.
  const sent = requests.length
  const large = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`p${index}`, 'x']))
  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', large))
    .rejects.toMatchObject({ code: 'GitHubDispatchPayloadInvalid' })
  expect(requests).toHaveLength(sent)
})

test('returns a dispatch GitHub took without waiting for the token to be revoked', async () => {
  /**
   * Answers a dispatch whose token revocation never completes.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    // GitHub never answers the revocation.
    if (init.method === 'DELETE') return await new Promise<Response>(() => undefined)
    if (new URL(url).pathname === '/repositories/42') return json(200, { id: 42, full_name: 'acme/app', private: true })
    return new Response(null, { status: 204 })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }

  expect(await gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', { dispatchId: 'dsp_1' })).toBe('acme/app')
})

test('starts no step of a dispatch once the time to start it has passed', async () => {
  const posted: string[] = []
  const requested: string[] = []
  /**
   * Answers the reads of a dispatch, recording every request and the POSTs.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    requested.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`)
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (new URL(url).pathname === '/repositories/42') return json(200, { id: 42, full_name: 'acme/app', private: true })
    posted.push(url)
    return new Response(null, { status: 204 })
  }
  const now = Date.parse('2026-11-28T01:00:00Z')
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => now)
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }

  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', { dispatchId: 'dsp_1' }, { sendBefore: new Date(now - 1) }))
    .rejects.toMatchObject({ code: 'GitHubDispatchNotSent', retryable: true })
  // Neither the name is read nor a token minted, so there is nothing to revoke.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(requested).toEqual([])

  expect(await gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', { dispatchId: 'dsp_2' }, { sendBefore: new Date(now) }))
    .toBe('acme/app')
  expect(posted).toEqual(['https://api.github.com/repos/acme/app/dispatches'])
})

test('stops waiting for the steps before a dispatch at its deadline, and revokes a token minted too late', async () => {
  const posted: string[] = []
  const revoked: (string | null)[] = []
  let hangRead = true
  /**
   * Answers a dispatch whose name read hangs, or whose scoped token arrives late.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) {
      if (typeof init.body === 'string' && init.body.includes('repository_ids')) {
        await new Promise((resolve) => setTimeout(resolve, 60))
        return json(201, { token: 'ghs_late', expires_at: '2026-11-28T02:00:00Z' })
      }
      return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    }
    if (init.method === 'DELETE') {
      revoked.push(new Headers(init.headers).get('Authorization'))
      return new Response(null, { status: 204 })
    }
    if (new URL(url).pathname === '/repositories/42') {
      if (hangRead) return await new Promise<Response>(() => undefined)
      return json(200, { id: 42, full_name: 'acme/app', private: true })
    }
    posted.push(url)
    return new Response(null, { status: 204 })
  }
  const now = Date.parse('2026-11-28T01:00:00Z')
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => now)
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }

  // The name read never answers.
  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', { dispatchId: 'dsp_1' }, { sendBefore: new Date(now + 20) }))
    .rejects.toMatchObject({ code: 'GitHubDispatchNotSent', retryable: true })
  // The token that could send arrives after the deadline.
  hangRead = false
  await expect(gateway.dispatchRepositoryEvent(reference, 'mukuroji-agent-run', { dispatchId: 'dsp_2' }, { sendBefore: new Date(now + 20) }))
    .rejects.toMatchObject({ code: 'GitHubDispatchNotSent', retryable: true })
  await new Promise((resolve) => setTimeout(resolve, 80))
  expect(posted).toEqual([])
  expect(revoked).toContain('token ghs_late')
})

test('revokes the installation token that can write when the read token cannot be minted', async () => {
  const revoked: (string | null)[] = []
  /**
   * Answers a scoped read token mint with a 502, recording revocations.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) {
      if (typeof init.body === 'string') return json(502, {})
      return json(201, { token: 'ghs_granted', expires_at: '2026-11-28T02:00:00Z', permissions: { contents: 'write' } })
    }
    if (init.method === 'DELETE') {
      revoked.push(new Headers(init.headers).get('Authorization'))
      return new Response(null, { status: 204 })
    }
    return json(200, { id: 42, full_name: 'acme/app', private: true })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))

  await expect(gateway.readRepositoryName({ installationId: '7', repositoryId: '42', repository: 'acme/app' }))
    .rejects.toMatchObject({ code: 'GitHubRequestRejected' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(revoked).toEqual(['token ghs_granted'])
})

test('mints later read tokens with read permissions directly, learning them again when they stop working', async () => {
  let now = Date.parse('2026-11-28T01:00:00Z')
  let grantedPermissions: Record<string, string> = { contents: 'write', metadata: 'read' }
  const minted: unknown[] = []
  /**
   * Answers token mints with the permissions granted at the current time, recording each mint.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) {
      const scope: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      minted.push(scope)
      const asked = typeof scope === 'object' && scope !== null && 'permissions' in scope && typeof scope.permissions === 'object'
        ? scope.permissions
        : undefined
      // GitHub refuses a permission the installation no longer has.
      if (asked !== null && asked !== undefined && Object.keys(asked).some((name) => !(name in grantedPermissions))) {
        return json(422, { message: 'The permissions requested are not granted to this installation.' })
      }
      return json(201, {
        token: scope === undefined ? 'ghs_granted' : 'ghs_read',
        expires_at: new Date(now + 60 * 60_000).toISOString(),
        permissions: scope === undefined ? grantedPermissions : asked,
      })
    }
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    return json(200, { id: 42, full_name: 'acme/app', private: true })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => now)
  const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }

  await gateway.readRepositoryName(reference)
  expect(minted).toEqual([undefined, { permissions: { contents: 'read', metadata: 'read' } }])

  // Once the cached token expires, the next read token is minted with read permissions only.
  minted.length = 0
  now += 2 * 60 * 60_000
  await gateway.readRepositoryName(reference)
  expect(minted).toEqual([{ permissions: { contents: 'read', metadata: 'read' } }])

  // After six hours the permissions are learned again, so one the installation gained is read too.
  minted.length = 0
  now += 7 * 60 * 60_000
  await gateway.readRepositoryName(reference)
  expect(minted).toEqual([undefined, { permissions: { contents: 'read', metadata: 'read' } }])

  // After the installation gives up a permission, the permissions are learned again.
  minted.length = 0
  now += 2 * 60 * 60_000
  grantedPermissions = { metadata: 'read', issues: 'write' }
  await gateway.readRepositoryName(reference)
  expect(minted).toEqual([
    { permissions: { contents: 'read', metadata: 'read' } },
    undefined,
    { permissions: { metadata: 'read', issues: 'read' } },
  ])

  // `workflows` has no read level, so the read token leaves it out rather than fail to be minted.
  minted.length = 0
  now += 7 * 60 * 60_000
  grantedPermissions = { contents: 'write', metadata: 'read', workflows: 'write' }
  await gateway.readRepositoryName(reference)
  expect(minted).toEqual([undefined, { permissions: { contents: 'read', metadata: 'read' } }])
})

test('sends a repository dispatch to the name its repository ID has now', async () => {
  let identity: Response = json(200, { id: 42, full_name: 'acme/app', private: true })
  const posted: string[] = []
  /**
   * Answers a dispatch through a repository renamed since it was linked.
   *
   * @param url - Requested URL.
   * @param init - Request options.
   * @returns The fake GitHub response.
   */
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    const { pathname } = new URL(url)
    if (pathname === '/repositories/42') return identity
    if (init.method === 'POST') posted.push(pathname)
    return new Response(null, { status: 204 })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const payload = { teamId: 'core', workItemId: 'task-1', dispatchId: 'dsp_1' }

  // The link still has the old name of a renamed repository.
  expect(await gateway.dispatchRepositoryEvent({ installationId: '7', repositoryId: '42', repository: 'acme/old-app' }, 'mukuroji-agent-run', payload))
    .toBe('acme/app')
  expect(posted).toEqual(['/repos/acme/app/dispatches'])

  // The repository was renamed and another repository took its old name, which the link still has.
  identity = json(200, { id: 42, full_name: 'acme/app-v2', private: true })
  posted.length = 0
  await gateway.dispatchRepositoryEvent({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'mukuroji-agent-run', payload)
  expect(posted).toEqual(['/repos/acme/app-v2/dispatches'])

  // A repository ID the installation cannot read any more is refused for good, and nothing is sent.
  posted.length = 0
  for (const status of [403, 404]) {
    identity = json(status, { message: 'Not Found' })
    await expect(gateway.dispatchRepositoryEvent({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'mukuroji-agent-run', payload))
      .rejects.toMatchObject({ code: 'GitHubDispatchRejected', retryable: false })
  }
  expect(posted).toEqual([])
})

test('classifies a response body that fails while it is read', async () => {
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('socket closed')) } }), { status: 200 })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  await expect(gateway.readRepositoryName({ installationId: '7', repositoryId: '42', repository: 'acme/app' }))
    .rejects.toMatchObject({ code: 'GitHubRequestFailed', retryable: true })
})

test('refuses to call GitHub without a configured App', async () => {
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => undefined), async () => json(200, {}))
  await expect(gateway.listRepositories()).rejects.toMatchObject({ code: 'GitHubAppNotConfigured' })
})

test('reads only this repository\'s pull requests among those associated with a commit', async () => {
  const sha = 'b'.repeat(40)
  /**
   * Builds an open pull request node of a repository.
   *
   * @param number - Pull request number.
   * @param repositoryId - Base repository ID.
   * @returns The node.
   */
  const pullRequest = (number: number, repositoryId: number) => ({
    number,
    title: 'Title',
    url: `https://github.com/acme/app/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
    headRefName: 'feature',
    baseRefName: 'main',
    headRefOid: sha,
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    baseRepository: { databaseId: repositoryId, nameWithOwner: repositoryId === 42 ? 'acme/app' : 'fork/app' },
    author: { login: 'alice' },
    reviewRequests: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [] },
  })
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(200, { data: { repository: { object: { associatedPullRequests: { nodes: [pullRequest(9, 43), pullRequest(5, 42)] } } } } })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const snapshots = await gateway.readCommitPullRequests({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, sha, 'now')
  expect(snapshots.map((snapshot) => snapshot.number)).toEqual([5])
})

test('follows the pages of open pull requests', async () => {
  /**
   * Builds an open pull request node.
   *
   * @param number - Pull request number.
   * @returns The node.
   */
  const pullRequest = (number: number) => ({
    number,
    title: 'Title',
    url: `https://github.com/acme/app/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
    headRefName: 'feature',
    baseRefName: 'main',
    headRefOid: 'c'.repeat(40),
    mergeable: 'MERGEABLE',
    reviewDecision: null,
    baseRepository: { databaseId: 42, nameWithOwner: 'acme/app' },
    author: { login: 'alice' },
    reviewRequests: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    commits: { nodes: [] },
  })
  const cursors: unknown[] = []
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
    const after = typeof body === 'object' && body !== null && 'variables' in body &&
      typeof body.variables === 'object' && body.variables !== null && 'after' in body.variables ? body.variables.after : undefined
    cursors.push(after)
    const first = after === null
    return json(200, { data: { repository: { pullRequests: {
      pageInfo: { hasNextPage: first, endCursor: first ? 'page-2' : null },
      nodes: [pullRequest(first ? 7 : 3)],
    } } } })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const result = await gateway.readOpenPullRequests({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, {}, 'now')
  expect(cursors).toEqual([null, 'page-2'])
  expect(result.snapshots.map((snapshot) => snapshot.number)).toEqual([7, 3])
  expect(result.incomplete).toBe(false)
})

test('lists updated issues oldest first and names listed pull requests\' branches by number', async () => {
  const requested: string[] = []
  const queries: string[] = []
  const fetchImplementation: GitHubFetch = async (url, init) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(url)
    if (url.includes('/issues?')) {
      return json(200, [
        { number: 3, title: 'Bug', body: '', html_url: 'https://github.com/acme/app/issues/3', state: 'open', updated_at: '2026-11-27T00:00:00Z' },
        {
          number: 4, title: 'Fix', body: '', html_url: 'https://github.com/acme/app/pull/4', state: 'open', updated_at: '2026-11-27T01:00:00Z',
          pull_request: { url: 'https://api.github.com/repos/acme/app/pulls/4' },
        },
      ])
    }
    const body: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
    if (typeof body === 'object' && body !== null && 'query' in body && typeof body.query === 'string') queries.push(body.query)
    return json(200, { data: { repository: { pr0: { headRefName: 'mk-40-fix' } } } })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const listed = await gateway.listUpdatedIssues({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, '2026-11-20T00:00:00.000Z', 'now')
  expect(listed.items.map((item) => [item.number, item.branch])).toEqual([[3, undefined], [4, 'mk-40-fix']])
  expect(requested[0]).toContain('direction=asc')
  expect(requested[0]).toContain('&page=1')
  expect(requested[1]).toContain('/graphql')
  expect(queries[0]).toContain('pr0: pullRequest(number: 4) { headRefName }')
  expect(requested).toHaveLength(2)
})

test('reads each issue page\'s branches with the page, so a caller short of time stops after one', async () => {
  const requested: string[] = []
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(url)
    if (url.includes('/issues?')) {
      return json(200, Array.from({ length: 100 }, (_, index) => ({
        number: index + 1, title: 'Fix', body: '', html_url: `https://github.com/acme/app/pull/${index + 1}`, state: 'open', updated_at: '2026-11-27T00:00:00Z',
        pull_request: { url: `https://api.github.com/repos/acme/app/pulls/${index + 1}` },
      })))
    }
    return json(200, { data: { repository: { pr0: { headRefName: 'mk-40-fix' } } } })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const listed = await gateway.listUpdatedIssues({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, '2026-11-20T00:00:00.000Z', 'now', 1, {
    continueWhile: () => false,
  })
  // One listing page and its one branch read; the next page is left for the next run.
  expect(requested.map((url) => (url.includes('/graphql') ? 'graphql' : 'page'))).toEqual(['page', 'graphql'])
  expect(listed).toMatchObject({ incomplete: true, nextPage: 2 })
  expect(listed.items[0]?.branch).toBe('mk-40-fix')
})

test('continues a cut-off comment listing from the page it names', async () => {
  const requested: string[] = []
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(url)
    return json(200, Array.from({ length: 100 }, (_, index) => ({
      id: index + 1, body: '', html_url: `https://github.com/acme/app/issues/1#issuecomment-${index + 1}`,
      issue_url: 'https://api.github.com/repos/acme/app/issues/1', updated_at: '2026-11-27T00:00:00Z', user: { login: 'alice' },
    })))
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const listed = await gateway.listUpdatedComments({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'comment', '2026-11-20T00:00:00.000Z', 'now', 11)
  expect(listed.incomplete).toBe(true)
  expect(listed.nextPage).toBe(21)
  expect(requested[0]).toContain('&page=11')
  expect(requested.at(-1)).toContain('&page=20')
})

test('ends a comment listing at the page where its caller runs short of time', async () => {
  const requested: string[] = []
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(url)
    return json(200, Array.from({ length: 100 }, (_, index) => ({
      id: index + 1, body: '', html_url: `https://github.com/acme/app/issues/1#issuecomment-${index + 1}`,
      issue_url: 'https://api.github.com/repos/acme/app/issues/1', updated_at: '2026-11-27T00:00:00Z', user: { login: 'alice' },
    })))
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  let pagesLeft = 2
  const listed = await gateway.listUpdatedComments({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'comment', '2026-11-20T00:00:00.000Z', 'now', 3, {
    continueWhile: () => (pagesLeft -= 1) > 0,
  })
  // The first page is always read; the caller lets one more through and stops the third.
  expect(requested).toHaveLength(2)
  expect(listed).toMatchObject({ incomplete: true, nextPage: 5, pageSize: 100 })
  expect(listed.items).toHaveLength(200)
})

test('reports the tree of a branch GitHub no longer finds, or one GitHub refuses with 409, as cut', async () => {
  let status = 404
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(status, { message: 'x' })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  expect(await gateway.listFiles(repository, 'main')).toEqual({ files: [], truncated: true })
  // 409 is an empty repository or one GitHub cannot serve for now; neither may remove a copy.
  status = 409
  expect(await gateway.listFiles(repository, 'main')).toEqual({ files: [], truncated: true })
})

test('fails a tree answer without its entries or cut flag instead of reading it as an empty branch', async () => {
  let body: unknown = {}
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(200, body)
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  body = { tree: [] }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  // A complete empty tree is still a valid answer.
  body = { tree: [], truncated: false }
  expect(await gateway.listFiles(repository, 'main')).toEqual({ files: [], truncated: false })
  // A blob without its hash would read as a removed document, so the whole answer fails.
  body = { tree: [{ type: 'blob', path: 'docs/a.md', mode: '100644' }, { type: 'blob', path: 'docs/b.md', sha: 'b', mode: '100644' }], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  // So does a blob without its mode, or with one that is neither a file nor a symbolic link.
  body = { tree: [{ type: 'blob', path: 'docs/a.md', sha: 'a' }], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  body = { tree: [{ type: 'blob', path: 'docs/a.md', sha: 'a', mode: '160000' }], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  body = { tree: ['docs/a.md'], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  // An entry without a type, or of an unknown one, fails the answer too.
  body = { tree: [{ path: 'docs/a.md', sha: 'a' }], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  body = { tree: [{ type: 'symlink', path: 'docs/a.md', sha: 'a' }], truncated: false }
  await expect(gateway.listFiles(repository, 'main')).rejects.toThrow()
  // Directories, submodules, and symbolic links are passed over; executable files are files.
  body = {
    tree: [
      { type: 'tree', path: 'docs' },
      { type: 'commit', path: 'vendor/lib', sha: 'c' },
      { type: 'blob', path: 'docs/link.md', sha: 'l', mode: '120000' },
      { type: 'blob', path: 'docs/b.md', sha: 'b', mode: '100644' },
      { type: 'blob', path: 'docs/run.md', sha: 'r', mode: '100755' },
    ],
    truncated: false,
  }
  expect(await gateway.listFiles(repository, 'main')).toEqual({
    files: [{ path: 'docs/b.md', blobSha: 'b' }, { path: 'docs/run.md', blobSha: 'r' }],
    truncated: false,
  })
})

test('reads a document from the blob the tree lists, not from its path on the branch', async () => {
  const requested: string[] = []
  const content = Buffer.from('# Spec').toString('base64')
  let blob: unknown = { sha: 'a'.repeat(40), size: 6, encoding: 'base64', content }
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    const { pathname, search } = new URL(url)
    requested.push(`${pathname}${search}`)
    if (pathname.endsWith('/commits')) return json(200, commits)
    return json(200, blob)
  }
  let commits: unknown = [{ commit: { committer: { date: '2024-03-01T09:00:00Z' } } }]
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  // The document is dated by the last commit of its path, not by when it was read.
  expect(await gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40)))
    .toMatchObject({
      kind: 'document',
      read: { path: 'docs/a.md', blobSha: 'a'.repeat(40), url: 'https://github.com/acme/app/blob/main/docs/a.md', updatedAt: '2024-03-01T09:00:00.000Z' },
    })
  expect(requested).toEqual([
    `/repos/acme/app/git/blobs/${'a'.repeat(40)}`,
    '/repos/acme/app/commits?sha=main&path=docs%2Fa.md&per_page=1',
  ])
  // Without a commit in the listing, the read time stays.
  commits = []
  expect(await gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40)))
    .toMatchObject({ kind: 'document', read: { updatedAt: '2026-11-28T01:00:00.000Z' } })
  // A malformed commit fails the read, so it is tried again.
  commits = [{ commit: { committer: { date: 'soon' } } }]
  await expect(gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40))).rejects.toThrow()
  commits = [{ commit: { committer: { date: '2024-03-01T09:00:00Z' } } }]
  // Content of another length than the size the blob names is a broken answer, not the file.
  blob = { sha: 'a'.repeat(40), size: 4, encoding: 'base64', content: '' }
  await expect(gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40))).rejects.toThrow()
  blob = { sha: 'a'.repeat(40), size: -1, encoding: 'base64', content: '' }
  await expect(gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40))).rejects.toThrow()
  blob = { sha: 'a'.repeat(40), size: 1.5, encoding: 'base64', content: '' }
  await expect(gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40))).rejects.toThrow()
  // An empty file is still a document.
  blob = { sha: 'a'.repeat(40), size: 0, encoding: 'base64', content: '' }
  expect(await gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40)))
    .toMatchObject({ kind: 'document', read: { text: '' } })
  // A blob too large to read is remembered as rejected, so it is not read again.
  blob = { sha: 'a'.repeat(40), size: 5_000_000, encoding: 'base64', content: 'A'.repeat(5 * 1024 * 1024) }
  expect(await gateway.readDocument(repository, 'main', 'docs/a.md', '2026-11-28T01:00:00.000Z', 'a'.repeat(40)))
    .toEqual({ kind: 'rejected', blobSha: 'a'.repeat(40) })
})

test('reads a pull request named by a pull request delivery from the pulls API alone', async () => {
  const requested: string[] = []
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(new URL(url).pathname)
    return json(200, {
      number: 5, title: 'Login MK-1', body: '', html_url: 'https://github.com/acme/app/pull/5', state: 'open', merged_at: null,
      head: { ref: 'mk-1-login' }, base: { repo: { id: 42 } }, updated_at: '2026-11-27T00:00:00Z', user: { login: 'alice' },
    })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const read = await gateway.readIssue({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 5, 'now', { pullRequest: true })
  expect(read).toMatchObject({ kind: 'pull-request', branch: 'mk-1-login' })
  // The issues API, which needs the Issues permission, is not asked.
  expect(requested).toEqual(['/repos/acme/app/pulls/5'])
})

test('reads an item redirected away as transferred, but retries one whose repository was renamed', async () => {
  let currentName = 'acme/app'
  let nameStatus = 200
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    if (new URL(url).pathname === '/repositories/42') {
      if (nameStatus !== 200) return json(nameStatus, { message: 'Not Found' })
      return json(200, { id: 42, full_name: currentName, private: true, owner: { login: currentName.split('/')[0] } })
    }
    return json(301, { message: 'Moved Permanently' })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  // The repository keeps its name, so the redirect moved the issue itself.
  expect(await gateway.readIssue(repository, 5, 'now')).toBeNull()
  expect(await gateway.readDocument(repository, 'main', 'docs/a.md', 'now', 'a'.repeat(40))).toEqual({ kind: 'gone' })
  // The repository was renamed after the read took its name: nothing is removed, and the read is retried.
  currentName = 'acme/renamed'
  await expect(gateway.readIssue(repository, 5, 'now')).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  await expect(gateway.readReview(repository, 5, '9', 'now')).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  await expect(gateway.readCheckSuite(repository, '3', 'now')).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  await expect(gateway.readDocument(repository, 'main', 'docs/a.md', 'now', 'a'.repeat(40))).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  // The repository's name cannot be read: whether the item moved is unknown, so the read is retried.
  currentName = 'acme/app'
  for (const status of [403, 404]) {
    nameStatus = status
    await expect(gateway.readIssue(repository, 5, 'now')).rejects.toMatchObject({ code: 'GitHubRepositoryUnreadable', retryable: true })
    await expect(gateway.readDocument(repository, 'main', 'docs/a.md', 'now', 'a'.repeat(40))).rejects.toMatchObject({ code: 'GitHubRepositoryUnreadable', retryable: true })
  }
})

test('looks up pushed paths through the directories on their way, in one tree, when the whole tree is cut', async () => {
  const requested: string[] = []
  const levels = new Map<string, unknown>([
    // The root level names the branch; the levels under it are read by SHA, so all come from one tree.
    ['/repos/acme/app/git/trees/release%2F1', {
      tree: [
        { type: 'tree', path: 'docs', sha: 'd'.repeat(40), mode: '040000' },
        { type: 'blob', path: 'README.md', sha: 'r'.repeat(40), mode: '100644' },
        { type: 'blob', path: 'link.md', sha: 'l'.repeat(40), mode: '120000' },
        { type: 'commit', path: 'vendor', sha: 'v'.repeat(40), mode: '160000' },
      ],
      truncated: false,
    }],
    [`/repos/acme/app/git/trees/${'d'.repeat(40)}`, {
      tree: [
        { type: 'blob', path: 'a.md', sha: 'a'.repeat(40), mode: '100644' },
        { type: 'tree', path: 'big', sha: 'b'.repeat(40), mode: '040000' },
      ],
      truncated: false,
    }],
    // A cut level cannot tell a name it lacks from one that is gone.
    [`/repos/acme/app/git/trees/${'b'.repeat(40)}`, { tree: [{ type: 'blob', path: 'x.md', sha: 'x'.repeat(40), mode: '100755' }], truncated: true }],
  ])
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    const path = new URL(url).pathname
    requested.push(path)
    return json(levels.has(path) ? 200 : 404, levels.get(path) ?? { message: 'x' })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  expect(await gateway.findFiles(repository, 'release/1', [
    'README.md', 'docs/a.md', 'docs/b.md', 'link.md', 'vendor/x.md', 'docs/big/x.md', 'docs/big/y.md', 'README.md/x.md', 'docs',
  ])).toEqual({
    files: [{ path: 'README.md', blobSha: 'r'.repeat(40) }, { path: 'docs/a.md', blobSha: 'a'.repeat(40) }, { path: 'docs/big/x.md', blobSha: 'x'.repeat(40) }],
    unconfirmed: ['docs/big/y.md'],
  })
  // Each level is read once.
  expect(requested).toEqual(['/repos/acme/app/git/trees/release%2F1', `/repos/acme/app/git/trees/${'d'.repeat(40)}`, `/repos/acme/app/git/trees/${'b'.repeat(40)}`])
  // A branch GitHub no longer finds answers for nothing.
  expect(await gateway.findFiles(repository, 'gone', ['docs/a.md'])).toEqual({ files: [], unconfirmed: ['docs/a.md'] })
  levels.set('/repos/acme/app/git/trees/main', { tree: [{ type: 'blob', path: 'a.md', sha: 'a'.repeat(40) }], truncated: false })
  // An entry without its mode fails the lookup rather than reading as an absent file.
  await expect(gateway.findFiles(repository, 'main', ['a.md'])).rejects.toThrow()
})

test('reads at most five tree levels for one lookup and leaves the paths under the others unconfirmed', async () => {
  const requested: string[] = []
  const directories = ['a', 'b', 'c', 'd', 'e', 'f']
  const sha = (name: string) => name.repeat(40)
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    const path = new URL(url).pathname
    requested.push(path)
    if (path.endsWith('/git/trees/main')) {
      return json(200, { tree: directories.map((name) => ({ type: 'tree', path: name, sha: sha(name), mode: '040000' })), truncated: false })
    }
    return json(200, { tree: [{ type: 'blob', path: 'x.md', sha: 'f'.repeat(40), mode: '100644' }], truncated: false })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const lookup = await gateway.findFiles({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'main', directories.map((name) => `${name}/x.md`))
  expect(requested).toHaveLength(5)
  expect(lookup.files.map((file) => file.path)).toEqual(['a/x.md', 'b/x.md', 'c/x.md', 'd/x.md'])
  expect(lookup.unconfirmed).toEqual(['e/x.md', 'f/x.md'])
})

test('answers for no path when a tree level is too large to read', async () => {
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  expect(await gateway.findFiles({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'main', ['docs/a.md']))
    .toEqual({ files: [], unconfirmed: ['docs/a.md'] })
})

test('answers for no path when GitHub refuses the tree with 409, which an unavailable repository also gets', async () => {
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(409, { message: 'Git Repository is empty.' })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  expect(await gateway.findFiles({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'main', ['docs/a.md']))
    .toEqual({ files: [], unconfirmed: ['docs/a.md'] })
})

test('reports a tree too large to read as cut instead of failing the comparison', async () => {
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  expect(await gateway.listFiles({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'main')).toEqual({ files: [], truncated: true })
})

test('reads a comment GitHub answers 404 or 410 as gone, and fails a redirected one to be retried', async () => {
  let status = 404
  const fetchImplementation: GitHubFetch = async (url) => url.endsWith('/access_tokens')
    ? json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    : json(status, { message: 'x' })
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  expect(await gateway.readComment(repository, 'comment', '5', 'now')).toBeNull()
  status = 410
  expect(await gateway.readComment(repository, 'review-comment', '5', 'now')).toBeNull()
  // A redirect says the repository moved, not that the comment is gone.
  status = 301
  await expect(gateway.readComment(repository, 'comment', '5', 'now')).rejects.toMatchObject({ code: 'GitHubRequestRejected', retryable: true })
})

test('reads a listing page too large to read as the smaller pages that cover it', async () => {
  const requested: string[] = []
  const comment = (id: number, body: string) => ({
    id, body, html_url: `https://github.com/acme/app/issues/1#issuecomment-${id}`,
    issue_url: 'https://api.github.com/repos/acme/app/issues/1', updated_at: '2026-11-27T00:00:00Z', user: { login: 'alice' },
  })
  // The same 30 comments at every page size: all of them are too large together, 20 at a time fit.
  const comments = Array.from({ length: 30 }, (_, index) => comment(index + 1, 'x'.repeat(150_000)))
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(url)
    const size = Number(new URL(url).searchParams.get('per_page'))
    const page = Number(new URL(url).searchParams.get('page'))
    return json(200, comments.slice((page - 1) * size, page * size))
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const listed = await gateway.listUpdatedComments({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 'comment', '2026-11-20T00:00:00.000Z', 'now')
  expect(listed.items.map((item) => item.itemId)).toEqual(Array.from({ length: 30 }, (_, index) => String(index + 1)))
  // The smaller pages carry the same comments, bodies included.
  expect(listed.items.every((item) => item.text.length === 150_000)).toBe(true)
  expect(listed.incomplete).toBe(false)
  expect(requested.map((url) => new URL(url).searchParams.get('per_page'))).toEqual(['100', '20', '20'])
})

test('reads a pull request\'s reviews and its head commit\'s check suites, and nothing for a pull request gone', async () => {
  const requested: string[] = []
  const head = 'a'.repeat(40)
  let pullStatus = 200
  let suitesStatus = 200
  let baseRepositoryId = 42
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    requested.push(new URL(url).pathname)
    if (url.includes('/reviews')) {
      return json(200, [{ id: 7, body: 'MK-7', state: 'APPROVED', html_url: 'https://github.com/acme/app/pull/12#pullrequestreview-7', submitted_at: '2026-11-27T00:00:00Z', user: { login: 'alice' } }])
    }
    if (url.includes('/check-suites')) {
      if (suitesStatus !== 200) return json(suitesStatus, { message: 'Bad Gateway' })
      return json(200, { check_suites: [{ id: 9, status: 'in_progress', head_sha: head, app: { name: 'CI' }, updated_at: '2026-11-27T00:00:00Z' }] })
    }
    return json(pullStatus, pullStatus === 200 ? { number: 12, head: { sha: head }, base: { repo: { id: baseRepositoryId } } } : { message: 'Not Found' })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const repository = { installationId: '7', repositoryId: '42', repository: 'acme/app' }
  const { items, failure } = await gateway.listPullRequestActivity(repository, 12, '2026-11-28T01:00:00.000Z')
  expect(items.map((item) => [item.itemType, item.itemId])).toEqual([['review', '7'], ['check-suite', '9']])
  expect(failure).toBeUndefined()
  expect(requested).toEqual([
    '/repos/acme/app/pulls/12',
    '/repos/acme/app/pulls/12/reviews',
    `/repos/acme/app/commits/${head}/check-suites`,
  ])
  // A check suite read that fails leaves the reviews read before it, with the failure beside them.
  suitesStatus = 502
  const partial = await gateway.listPullRequestActivity(repository, 12, '2026-11-28T01:00:00.000Z')
  expect(partial.items.map((item) => [item.itemType, item.itemId])).toEqual([['review', '7']])
  expect(partial.failure).toBeInstanceOf(Error)
  suitesStatus = 200
  // A name that now names another repository fails the read, to be retried with the name read again.
  baseRepositoryId = 43
  await expect(gateway.listPullRequestActivity(repository, 12, '2026-11-28T01:00:00.000Z')).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  baseRepositoryId = 42
  pullStatus = 404
  requested.length = 0
  expect(await gateway.listPullRequestActivity(repository, 12, '2026-11-28T01:00:00.000Z')).toEqual({ items: [] })
  expect(requested).toEqual(['/repos/acme/app/pulls/12'])
})

test('reads the later pages of a head commit\'s check suites', async () => {
  const head = 'a'.repeat(40)
  const pages: string[] = []
  const suite = (id: number) => ({ id, status: 'completed', conclusion: 'success', head_sha: head, app: { name: 'CI' }, updated_at: '2026-11-27T00:00:00Z' })
  const fetchImplementation: GitHubFetch = async (url) => {
    if (url.endsWith('/access_tokens')) return json(201, { token: 'ghs_installation', expires_at: '2026-11-28T02:00:00Z' })
    if (url.includes('/reviews')) return json(200, [])
    if (url.includes('/check-suites')) {
      const page = new URL(url).searchParams.get('page') ?? ''
      pages.push(page)
      return json(200, { check_suites: page === '1' ? Array.from({ length: 100 }, (_, index) => suite(index + 1)) : [suite(101)] })
    }
    return json(200, { number: 12, head: { sha: head }, base: { repo: { id: 42 } } })
  }
  const gateway = new GitHubAppHttpGateway(new CachedGitHubAppCredentialSource(async () => secret), fetchImplementation, () => Date.parse('2026-11-28T01:00:00Z'))
  const { items } = await gateway.listPullRequestActivity({ installationId: '7', repositoryId: '42', repository: 'acme/app' }, 12, '2026-11-28T01:00:00.000Z')
  expect(items).toHaveLength(101)
  expect(items.at(-1)?.itemId).toBe('101')
  expect(pages).toEqual(['1', '2'])
})
