import { afterEach, describe, expect, test } from 'bun:test'
import { AgentSettingsApiError } from '../src/features/agent-settings/api/errors'
import {
  getWorkItemAgentCostLimit,
  readWorkItemAgentCostLimit,
  updateWorkItemAgentCostLimit,
} from '../src/features/agent-settings/api/workItemAgentCostLimit'
import {
  workItemAgentCostLimitLowerBoundFixture,
  workItemAgentCostLimitManagerLimitedFixture,
  workItemAgentCostLimitOwnLimitFixture,
  workItemAgentCostLimitViewerLimitedFixture,
} from '../src/features/agent-settings/fixtures'
import { readWorkItemAgentCostLimitSaveFailure } from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'

const originalFetch = globalThis.fetch
const mutationContext = { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' }

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** One request captured by the fake fetch. */
type RecordedRequest = {
  /** Request URL. */
  url: string
  /** Request options. */
  init: RequestInit
}

/**
 * Replaces fetch with a fake that answers every request with one response.
 *
 * @param body - JSON response body.
 * @param status - HTTP status.
 * @returns Requests the fake received.
 */
function installFetch(body: unknown, status = 200): RecordedRequest[] {
  const requests: RecordedRequest[] = []
  /**
   * Records the request it receives and answers with the fixed JSON response.
   *
   * @param input - Requested URL or request.
   * @param init - Request options.
   * @returns The fixed JSON response.
   */
  const fakeFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init: init ?? {} })
    return Response.json(body, { status })
  }
  globalThis.fetch = fakeFetch
  return requests
}

describe('Work Item AI cost limit response validation', () => {
  test('accepts the state with and without amounts', () => {
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitViewerLimitedFixture)).toEqual(workItemAgentCostLimitViewerLimitedFixture)
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitOwnLimitFixture)).toEqual(workItemAgentCostLimitOwnLimitFixture)
    expect(readWorkItemAgentCostLimit({ ...workItemAgentCostLimitViewerLimitedFixture, amounts: {} })?.amounts).toEqual({})
    // A spent cost of zero is a real amount, unlike a limit of zero.
    expect(readWorkItemAgentCostLimit({
      ...workItemAgentCostLimitManagerLimitedFixture,
      amounts: { ...workItemAgentCostLimitManagerLimitedFixture.amounts, spentMicroUsd: 0 },
    })?.amounts?.spentMicroUsd).toBe(0)
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitLowerBoundFixture)).toEqual(workItemAgentCostLimitLowerBoundFixture)
  })

  test('rejects responses with an unsupported shape', () => {
    const manager = workItemAgentCostLimitManagerLimitedFixture
    const invalid = [
      undefined,
      [],
      { ...manager, workItemId: '' },
      { ...manager, revision: -1 },
      { ...manager, revision: 1.5 },
      { ...manager, limited: 'yes' },
      { ...manager, hasLimit: undefined },
      { ...manager, canManage: 1 },
      { ...manager, amounts: 'none' },
      { ...manager, amounts: { ...manager.amounts, effectiveLimitMicroUsd: 0 } },
      { ...manager, amounts: { ...manager.amounts, teamLimitMicroUsd: 1_000_000_000_001 } },
      // A limit is a whole number of cents, so the editor can show a stored one unchanged.
      { ...manager, amounts: { ...manager.amounts, workItemLimitMicroUsd: 5_000_001 } },
      { ...manager, amounts: { ...manager.amounts, workItemLimitMicroUsd: '5' } },
      { ...manager, amounts: { ...manager.amounts, spentMicroUsd: -1 } },
      // Whether the spent cost is a lower bound comes exactly with the cost.
      { ...manager, amounts: { ...manager.amounts, spentIsLowerBound: 'yes' } },
      { ...manager, amounts: { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd: 20_480_000 } },
      { ...manager, amounts: { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentIsLowerBound: true } },
    ]
    for (const value of invalid) expect(readWorkItemAgentCostLimit(value)).toBeUndefined()
  })
})

describe('Work Item AI cost limit API', () => {
  test('reads a Work Item and rejects a response for another Work Item', async () => {
    const requests = installFetch(workItemAgentCostLimitViewerLimitedFixture)
    expect(await getWorkItemAgentCostLimit('token', 'team platform', 'work-item-42')).toEqual(workItemAgentCostLimitViewerLimitedFixture)
    expect(requests[0]?.url).toEndWith('/teams/team%20platform/work-items/work-item-42/agent-cost-limit')
    expect(new Headers(requests[0]?.init.headers).get('Authorization')).toBe('Bearer token')

    installFetch({ ...workItemAgentCostLimitViewerLimitedFixture, workItemId: 'work-item-7' })
    const error = await getWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AgentSettingsApiError)
    expect(error).toMatchObject({ status: 502 })
  })

  test('saves a limit or its removal with idempotency headers', async () => {
    const requests = installFetch(workItemAgentCostLimitOwnLimitFixture)
    const saved = await updateWorkItemAgentCostLimit(
      'token', 'team-platform', 'work-item-42', { expectedRevision: 1, limitMicroUsd: 50_000_000 }, mutationContext,
    )
    expect(saved).toEqual(workItemAgentCostLimitOwnLimitFixture)
    const headers = new Headers(requests[0]?.init.headers)
    expect(requests[0]?.init.method).toBe('PUT')
    expect(headers.get('Idempotency-Key')).toBe('idempotency-1')
    expect(headers.get('X-Correlation-Id')).toBe('correlation-1')
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ expectedRevision: 1, limitMicroUsd: 50_000_000 })

    const removal = installFetch(workItemAgentCostLimitManagerLimitedFixture)
    await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', { expectedRevision: 2, limitMicroUsd: null }, mutationContext)
    expect(JSON.parse(String(removal[0]?.init.body))).toEqual({ expectedRevision: 2, limitMicroUsd: null })
  })

  test('maps refused saves to what the manager is told', async () => {
    const request = { expectedRevision: 0, limitMicroUsd: 1_000_000 }
    const cases = [
      { status: 409, code: 'conflict', expected: { kind: 'conflict', setsLimit: true } },
      { status: 403, code: 'WorkItemAgentCostLimitForbidden', expected: { kind: 'forbidden' } },
      { status: 404, code: 'not_found', expected: { kind: 'not-found' } },
      { status: 400, code: 'validation_failed', expected: { kind: 'invalid', message: 'limitMicroUsd is not valid.' } },
      { status: 503, code: 'unavailable', expected: { kind: 'error' } },
    ]
    for (const { status, code, expected } of cases) {
      installFetch({ code, message: 'limitMicroUsd is not valid.' }, status)
      const error = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(AgentSettingsApiError)
      expect(readWorkItemAgentCostLimitSaveFailure(error, request)).toEqual(expected)
    }
    // A refused return to the Team limit is a conflict that set no limit.
    installFetch({ code: 'conflict', message: 'The revision changed.' }, 409)
    const removal = { expectedRevision: 1, limitMicroUsd: null }
    const removalError = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', removal, mutationContext)
      .catch((caught: unknown) => caught)
    expect(readWorkItemAgentCostLimitSaveFailure(removalError, removal)).toEqual({ kind: 'conflict', setsLimit: false })
    expect(readWorkItemAgentCostLimitSaveFailure(new TypeError('Failed to fetch'), request)).toEqual({ kind: 'error' })
  })

  test('tells an archived Team or Project from a Work Item the manager can no longer see', async () => {
    const request = { expectedRevision: 0, limitMicroUsd: 1_000_000 }
    /**
     * Sends the save against a `404` and returns what the manager is told.
     *
     * @param body - Response body of the refusal.
     * @returns Feedback for the refusal.
     */
    const refuse = async (body: unknown) => {
      installFetch(body, 404)
      const error = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
        .catch((caught: unknown) => caught)
      return readWorkItemAgentCostLimitSaveFailure(error, request)
    }

    // Only the archive of the Work Item's Team or Project is named by its own code.
    expect(await refuse({ code: 'ProjectNotFound', message: 'Project was not found.' })).toEqual({ kind: 'scope-archived' })
    expect(await refuse({ code: 'TeamNotFound', message: 'Team was not found.' })).toEqual({ kind: 'scope-archived' })
    expect(await refuse({ code: 'not_found', message: 'Work Item was not found.' })).toEqual({ kind: 'not-found' })
    expect(await refuse({ message: 'Issue was not found.' })).toEqual({ kind: 'not-found' })
  })
})
