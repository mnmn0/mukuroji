import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import type { GitHubActionsTokenVerification } from '../../application/ports'
import { GitHubIntegrationError } from '../../domain/github-integration-error'
import { GITHUB_ACTIONS_OIDC_ISSUER, GitHubActionsOidcTokenVerifier } from './github-actions-token-verifier'

const audience = 'https://app.example.com'
const nowSeconds = Math.floor(Date.parse('2026-12-15T09:00:00.000Z') / 1_000)
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 })

/**
 * Builds the JWKS document that publishes a key.
 *
 * @param publicKey - Public key.
 * @param kid - Key ID.
 * @returns The JWKS document.
 */
function jwks(publicKey: KeyObject, kid = 'key-1') {
  const { n, e } = publicKey.export({ format: 'jwk' })
  return { keys: [{ kty: 'RSA', alg: 'RS256', use: 'sig', kid, n, e }] }
}

/** Claims of a token GitHub Actions issues to a `repository_dispatch` run. */
const validClaims = {
  iss: GITHUB_ACTIONS_OIDC_ISSUER,
  aud: audience,
  sub: 'repo:acme/app:ref:refs/heads/main',
  repository: 'acme/app',
  repository_id: '42',
  event_name: 'repository_dispatch',
  run_id: '1234567890',
  actor: 'octocat',
  iat: nowSeconds - 10,
  nbf: nowSeconds - 10,
  exp: nowSeconds + 290,
}

/**
 * Signs a JWT.
 *
 * @param claims - Payload.
 * @param options - Header fields and signing key.
 * @param options.alg - `alg` header.
 * @param options.kid - `kid` header.
 * @param options.privateKey - Key that signs the token.
 * @returns The compact JWT.
 */
function signToken(
  claims: Record<string, unknown>,
  options: {
    /** `alg` header. */
    alg?: string
    /** `kid` header. */
    kid?: string
    /** Key that signs the token. */
    privateKey?: KeyObject
  } = {},
): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: options.alg ?? 'RS256', kid: options.kid ?? 'key-1' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), options.privateKey ?? signingKey.privateKey)
  return `${header}.${payload}.${signature.toString('base64url')}`
}

/**
 * Creates a verifier whose JWKS reads are counted.
 *
 * @param documents - JWKS documents or failures returned by successive reads; the last repeats.
 * @param clock - Mutable clock in epoch milliseconds.
 * @param clock.now - Current time.
 * @returns The verifier and the read count.
 */
function createVerifier(documents: unknown[] = [jwks(signingKey.publicKey)], clock = { now: nowSeconds * 1_000 }) {
  const reads = { count: 0 }
  const verifier = new GitHubActionsOidcTokenVerifier(async () => {
    const document = documents[Math.min(reads.count, documents.length - 1)]
    reads.count += 1
    if (document instanceof Error) throw document
    return document
  }, () => clock.now)
  return { verifier, reads, clock }
}

describe('GitHub Actions OIDC token verifier', () => {
  test('accepts a token GitHub signed for this origin and returns the workflow claims', async () => {
    const { verifier } = createVerifier()
    expect(await verifier.verify(signToken(validClaims), audience)).toEqual({
      valid: true,
      claims: { repositoryId: '42', repository: 'acme/app', eventName: 'repository_dispatch', runId: '1234567890', actor: 'octocat' },
    })
    expect(await verifier.verify(signToken({ ...validClaims, aud: ['other', audience] }), audience)).toMatchObject({ valid: true })
  })

  const refusals: [name: string, token: () => string, reason: Extract<GitHubActionsTokenVerification, { valid: false }>['reason']][] = [
    ['another issuer', () => signToken({ ...validClaims, iss: 'https://token.actions.githubusercontent.com/acme' }), 'issuer'],
    ['another audience', () => signToken({ ...validClaims, aud: 'https://github.com/acme' }), 'audience'],
    ['no audience', () => signToken({ ...validClaims, aud: undefined }), 'audience'],
    ['an HMAC algorithm', () => signToken(validClaims, { alg: 'HS256' }), 'algorithm'],
    ['no algorithm', () => signToken(validClaims, { alg: 'none' }), 'algorithm'],
    ['an expired token', () => signToken({ ...validClaims, iat: nowSeconds - 400, nbf: nowSeconds - 400, exp: nowSeconds - 31 }), 'expired'],
    ['a token not valid yet', () => signToken({ ...validClaims, nbf: nowSeconds + 60 }), 'not-yet-valid'],
    ['a token issued in the future', () => signToken({ ...validClaims, iat: nowSeconds + 60, exp: nowSeconds + 400 }), 'not-yet-valid'],
    ['another key with a known ID', () => signToken(validClaims, { privateKey: otherKey.privateKey }), 'signature'],
    ['a changed payload', () => {
      const [header, , signature] = signToken(validClaims).split('.')
      const payload = Buffer.from(JSON.stringify({ ...validClaims, repository_id: '43' })).toString('base64url')
      return `${header}.${payload}.${signature}`
    }, 'signature'],
    ['a missing repository ID', () => signToken({ ...validClaims, repository_id: undefined }), 'claims'],
    ['a numeric repository ID', () => signToken({ ...validClaims, repository_id: 42 }), 'claims'],
    ['a missing run ID', () => signToken({ ...validClaims, run_id: undefined }), 'claims'],
    ['no expiry', () => signToken({ ...validClaims, exp: undefined }), 'claims'],
    ['two segments', () => signToken(validClaims).split('.').slice(0, 2).join('.'), 'malformed'],
    ['a payload that is not JSON', () => 'eyJhbGciOiJSUzI1NiJ9.bm90LWpzb24.c2ln', 'malformed'],
  ]
  for (const [name, token, reason] of refusals) {
    test(`refuses ${name}`, async () => {
      const { verifier } = createVerifier()
      expect(await verifier.verify(token(), audience)).toEqual({ valid: false, reason })
    })
  }

  test('reads the keys once, reads again for an unknown key ID at most once a minute, and picks up a rotated key', async () => {
    const { verifier, reads, clock } = createVerifier([
      jwks(signingKey.publicKey),
      jwks(signingKey.publicKey),
      { keys: [...jwks(signingKey.publicKey).keys, ...jwks(otherKey.publicKey, 'key-2').keys] },
    ])
    expect(await verifier.verify(signToken(validClaims), audience)).toMatchObject({ valid: true })
    expect(await verifier.verify(signToken(validClaims), audience)).toMatchObject({ valid: true })
    expect(reads.count).toBe(1)

    // An unknown key ID waits out the interval after the first read, then reads once.
    const rotated = signToken(validClaims, { kid: 'key-2', privateKey: otherKey.privateKey })
    expect(await verifier.verify(rotated, audience)).toEqual({ valid: false, reason: 'unknown-key' })
    expect(reads.count).toBe(1)
    clock.now += 60_000
    expect(await verifier.verify(rotated, audience)).toEqual({ valid: false, reason: 'unknown-key' })
    expect(await verifier.verify(rotated, audience)).toEqual({ valid: false, reason: 'unknown-key' })
    expect(reads.count).toBe(2)
    clock.now += 60_000
    expect(await verifier.verify(rotated, audience)).toMatchObject({ valid: true })
    expect(reads.count).toBe(3)
  })

  test('fails as unavailable while GitHub keys cannot be read, and keeps using keys read earlier', async () => {
    const outage = new Error('connect ETIMEDOUT')
    const cold = createVerifier([outage])
    const error = await cold.verifier.verify(signToken(validClaims), audience).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitHubIntegrationError)
    expect(error).toMatchObject({ category: 'unavailable', code: 'GitHubActionsKeysUnavailable' })

    const warm = createVerifier([jwks(signingKey.publicKey), outage])
    expect(await warm.verifier.verify(signToken(validClaims), audience)).toMatchObject({ valid: true })
    // An hour later the cache is stale; the failed refresh does not refuse a key read earlier.
    warm.clock.now += 61 * 60_000
    const later = signToken({ ...validClaims, iat: nowSeconds + 3_650, nbf: nowSeconds + 3_650, exp: nowSeconds + 3_950 })
    expect(await warm.verifier.verify(later, audience)).toMatchObject({ valid: true })
    expect(warm.reads.count).toBe(2)
  })

  test('stops trusting keys read earlier once the last successful JWKS read is a day old', async () => {
    const outage = new Error('connect ETIMEDOUT')
    const { verifier, reads, clock } = createVerifier([jwks(signingKey.publicKey), outage])
    expect(await verifier.verify(signToken(validClaims), audience)).toMatchObject({ valid: true })

    /**
     * Signs a valid token issued at an offset from the test's start.
     *
     * @param offsetSeconds - Seconds after the start.
     * @returns The signed token.
     */
    const tokenAt = (offsetSeconds: number) => signToken({
      ...validClaims,
      iat: nowSeconds + offsetSeconds,
      nbf: nowSeconds + offsetSeconds,
      exp: nowSeconds + offsetSeconds + 300,
    })
    const almostADay = 24 * 60 * 60 - 60
    clock.now += almostADay * 1_000
    expect(await verifier.verify(tokenAt(almostADay), audience)).toMatchObject({ valid: true })
    clock.now += 60_000
    const error = await verifier.verify(tokenAt(almostADay + 60), audience).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(GitHubIntegrationError)
    expect(error).toMatchObject({ category: 'unavailable', code: 'GitHubActionsKeysUnavailable' })
    expect(reads.count).toBe(3)
  })
  test('refuses an oversized JWKS response as unavailable without reading all of it', async () => {
    const originalFetch = globalThis.fetch
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(16 * 1_024).fill(0x20))
      },
    })
    globalThis.fetch = Object.assign(async () => new Response(endless, { status: 200 }), { preconnect: originalFetch.preconnect })
    try {
      const verifier = new GitHubActionsOidcTokenVerifier(undefined, () => nowSeconds * 1_000)
      const error = await verifier.verify(signToken(validClaims), audience).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ category: 'unavailable', code: 'GitHubActionsKeysUnavailable' })
      expect(pulled).toBeLessThan(16)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
