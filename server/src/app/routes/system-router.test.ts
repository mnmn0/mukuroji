import { expect, test } from 'bun:test'
import type {
  ReadinessFailureObservation,
} from '../../infrastructure/observability/readiness'
import { createSystemRouter } from './system-router'

test('keeps liveness independent from dependency readiness', async () => {
  const router = createSystemRouter({
    readiness: {
      async check() {
        throw new Error('dependency unavailable')
      },
    },
  })

  const response = await router.request('/api/health')

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    codingAgentMcp: { apiRevision: 11, minimumApiRevision: 1 },
    ok: true,
    status: 'alive',
  })
})

test('exposes only validated deployment provenance with liveness', async () => {
  const router = createSystemRouter({
    applicationCommitSha: '0123456789abcdef0123456789abcdef01234567',
    readiness: {
      async check() {
        return { checks: [], ready: true }
      },
    },
  })

  const response = await router.request('/api/health')

  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({
    applicationCommitSha: '0123456789abcdef0123456789abcdef01234567',
    codingAgentMcp: { apiRevision: 11, minimumApiRevision: 1 },
    ok: true,
    status: 'alive',
  })
})

test('returns a dependency-aware ready response only after successful checks', async () => {
  const router = createSystemRouter({
    readiness: {
      async check() {
        return {
          checks: [
            { name: 'work-items', ready: true },
            { name: 'workspace-access', ready: true },
          ],
          ready: true,
        }
      },
    },
  })

  const response = await router.request('/api/ready')

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    ok: true,
    status: 'ready',
    checks: [
      { name: 'work-items', ready: true },
      { name: 'workspace-access', ready: true },
    ],
  })
})

test('fails readiness closed for unavailable or failing probes', async () => {
  const failureObservations: ReadinessFailureObservation[] = []
  let readinessCorrelationId: string | undefined
  const unavailableRouter = createSystemRouter({
    readiness: {
      async check() {
        return {
          checks: [{ name: 'audit-events', ready: false }],
          ready: false,
        }
      },
    },
  })
  const failingRouter = createSystemRouter({
    createIdentifier: () => '4d91a4df-e84b-49a6-91ec-a119806c7ac9',
    readiness: {
      async check(correlationId) {
        readinessCorrelationId = correlationId
        throw new Error('raw infrastructure detail')
      },
    },
    recordFailure: (observation) => failureObservations.push(observation),
  })

  const unavailableResponse = await unavailableRouter.request('/api/ready')
  const failingResponse = await failingRouter.request('/api/ready', {
    headers: {
      'X-Correlation-Id': 'client-supplied-correlation-secret',
    },
  })

  expect(unavailableResponse.status).toBe(503)
  expect(await unavailableResponse.json()).toEqual({
    ok: false,
    status: 'not-ready',
    checks: [{ name: 'audit-events', ready: false }],
  })
  expect(failingResponse.status).toBe(503)
  expect(await failingResponse.json()).toEqual({
    ok: false,
    status: 'not-ready',
    checks: [{ name: 'readiness-probe', ready: false }],
  })
  expect(readinessCorrelationId).toBe(
    '4d91a4df-e84b-49a6-91ec-a119806c7ac9',
  )
  expect(failureObservations).toEqual([{
    correlationId: '4d91a4df-e84b-49a6-91ec-a119806c7ac9',
    dependency: 'readiness-probe',
    errorType: 'Error',
  }])
  expect(JSON.stringify(failureObservations)).not.toContain(
    'raw infrastructure detail',
  )
  expect(JSON.stringify(failureObservations)).not.toContain(
    'client-supplied-correlation-secret',
  )
})
