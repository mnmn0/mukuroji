import { afterEach, describe, expect, test } from 'bun:test'
import { AgentSettingsApiError } from '../src/features/agent-settings/api/errors'
import {
  getWorkItemAgentCostLimit,
  readWorkItemAgentCostLimit,
  readWorkItemAgentCostLimitReplacedSave,
  updateWorkItemAgentCostLimit,
} from '../src/features/agent-settings/api/workItemAgentCostLimit'
import {
  workItemAgentCostLimitLowerBoundFixture,
  workItemAgentCostLimitManagerLimitedFixture,
  workItemAgentCostLimitOwnLimitFixture,
  workItemAgentCostLimitViewerLimitedFixture,
} from '../src/features/agent-settings/fixtures'
import {
  keepsWorkItemAgentCostLimitDraft,
  readWorkItemAgentCostLimitSaveFailure,
  reloadAfterRefusedWorkItemAgentCostLimitSave,
  sendWorkItemAgentCostLimitSave,
  showSavedWorkItemAgentCostLimit,
} from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import { reloadWorkItemAgentCostLimit, type MutateWorkItemAgentCostLimit } from '../src/features/agent-settings/queries/useWorkItemAgentCostLimit'
import { createMutationRequestRunner } from '../src/shared/api/mutationHeaders'

const originalFetch = globalThis.fetch
/** Creation of the Work Item the saves below were started from. */
const expectedWorkItemGeneration = { createdAt: '2026-12-01T00:00:00.000Z', key: 'PLAT-42' }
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

/**
 * Records how the limit on display is updated.
 *
 * @returns The mutator, and the arguments of each call it received.
 */
function createRecordingMutator() {
  const calls: Parameters<MutateWorkItemAgentCostLimit>[] = []
  /**
   * Records one update of the display.
   *
   * @param args - State to show and its options; none to read the limit again.
   */
  const mutateLimit: MutateWorkItemAgentCostLimit = async (...args) => {
    calls.push(args)
  }
  return { calls, mutateLimit }
}

/** Answer to a save whose Work Item was created again under the same ID since. */
const replacedSave = {
  workItemReplaced: true, workItemId: 'work-item-42', workItemGeneration: expectedWorkItemGeneration, revision: 1, limitMicroUsd: 50_000_000,
} as const

describe('Work Item AI cost limit response validation', () => {
  test('accepts only what a save committed for a Work Item that was created again', () => {
    expect(readWorkItemAgentCostLimitReplacedSave(replacedSave)).toEqual(replacedSave)
    expect(readWorkItemAgentCostLimitReplacedSave({ ...replacedSave, limitMicroUsd: null })).toEqual({ ...replacedSave, limitMicroUsd: null })
    for (const value of [
      undefined,
      { ...replacedSave, workItemReplaced: false },
      { ...replacedSave, workItemId: '' },
      { ...replacedSave, workItemGeneration: undefined },
      { ...replacedSave, revision: -1 },
      { ...replacedSave, limitMicroUsd: undefined },
      { ...replacedSave, limitMicroUsd: 5_000_001 },
    ]) expect(readWorkItemAgentCostLimitReplacedSave(value)).toBeUndefined()
  })

  test('accepts the state with and without amounts', () => {
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitViewerLimitedFixture)).toEqual(workItemAgentCostLimitViewerLimitedFixture)
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitOwnLimitFixture)).toEqual(workItemAgentCostLimitOwnLimitFixture)
    expect(readWorkItemAgentCostLimit({ ...workItemAgentCostLimitViewerLimitedFixture, amounts: {} })?.amounts).toEqual({})
    // A spent cost of zero is a real amount, unlike a limit of zero.
    expect(readWorkItemAgentCostLimit({
      ...workItemAgentCostLimitManagerLimitedFixture,
      amounts: { ...workItemAgentCostLimitManagerLimitedFixture.amounts, spentMicroUsd: 0 },
    })?.amounts?.spentMicroUsd).toBe(0)
    // A Work Item created before keys existed is named by its creation time alone.
    const keyless = { ...workItemAgentCostLimitManagerLimitedFixture, workItemGeneration: { createdAt: '2026-01-01T00:00:00.000Z' } }
    expect(readWorkItemAgentCostLimit(keyless)).toEqual(keyless)
    expect(readWorkItemAgentCostLimit(workItemAgentCostLimitLowerBoundFixture)).toEqual(workItemAgentCostLimitLowerBoundFixture)
  })

  test('rejects responses with an unsupported shape', () => {
    const manager = workItemAgentCostLimitManagerLimitedFixture
    const invalid = [
      undefined,
      [],
      { ...manager, workItemId: '' },
      { ...manager, workItemGeneration: undefined },
      { ...manager, workItemGeneration: '2026-12-01T00:00:00.000Z' },
      { ...manager, workItemGeneration: { key: 'PLAT-42' } },
      { ...manager, workItemGeneration: { createdAt: '2026-12-01T00:00:00.000Z', key: 42 } },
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
      'token', 'team-platform', 'work-item-42', { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 }, mutationContext,
    )
    expect(saved).toEqual(workItemAgentCostLimitOwnLimitFixture)
    const headers = new Headers(requests[0]?.init.headers)
    expect(requests[0]?.init.method).toBe('PUT')
    expect(headers.get('Idempotency-Key')).toBe('idempotency-1')
    expect(headers.get('X-Correlation-Id')).toBe('correlation-1')
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 })

    const removal = installFetch(workItemAgentCostLimitManagerLimitedFixture)
    await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', { expectedRevision: 2, expectedWorkItemGeneration, limitMicroUsd: null }, mutationContext)
    expect(JSON.parse(String(removal[0]?.init.body))).toEqual({ expectedRevision: 2, expectedWorkItemGeneration, limitMicroUsd: null })
  })

  test('tells a save applied to the earlier Work Item from the current state, and reads that again', async () => {
    const request = { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 }
    /** Sends the save through the real API client. */
    const send = () => updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
    installFetch(replacedSave)
    const saved = await send()
    expect(saved).toEqual(replacedSave)
    const replaced = createRecordingMutator()
    expect(await showSavedWorkItemAgentCostLimit(request, saved, replaced.mutateLimit)).toEqual({ kind: 'saved-to-replaced' })
    // The answer is never put on display: the only update is a new read.
    expect(replaced.calls).toEqual([[]])
    expect(keepsWorkItemAgentCostLimitDraft({ kind: 'saved-to-replaced' })).toBe(false)

    installFetch(workItemAgentCostLimitOwnLimitFixture)
    const ordinary = createRecordingMutator()
    expect(await showSavedWorkItemAgentCostLimit(request, await send(), ordinary.mutateLimit)).toEqual({ kind: 'saved' })
    expect(ordinary.calls).toEqual([[workItemAgentCostLimitOwnLimitFixture, { revalidate: false }]])

    // The limit was saved again since: the answer is the current state, but not what this save set.
    const later = { ...workItemAgentCostLimitOwnLimitFixture, revision: 3 }
    installFetch(later)
    const changed = createRecordingMutator()
    expect(await showSavedWorkItemAgentCostLimit(request, await send(), changed.mutateLimit)).toEqual({ kind: 'saved-then-changed' })
    expect(changed.calls).toEqual([[later, { revalidate: false }]])
    expect(keepsWorkItemAgentCostLimitDraft({ kind: 'saved-then-changed' })).toBe(false)

    // A malformed answer, or one with a whole state beside the flag, keeps the key for a retry.
    for (const body of [
      { ...replacedSave, workItemId: 'work-item-7' },
      { ...workItemAgentCostLimitOwnLimitFixture, workItemReplaced: true },
      { ...workItemAgentCostLimitOwnLimitFixture, workItemReplaced: false },
    ]) {
      installFetch(body)
      expect(await send().catch((caught: unknown) => caught)).toMatchObject({ status: 502 })
    }
  })

  test('reads the limit again with the token of the save, whatever the display shows', async () => {
    // A read of its own names the archive, and the display then shows its own failure.
    const requests = installFetch({ code: 'TeamNotFound', message: 'Team was not found.' }, 404)
    const failed = createRecordingMutator()
    const error = await reloadWorkItemAgentCostLimit('token-of-save', 'team-platform', 'work-item-42', failed.mutateLimit)
    expect(error).toMatchObject({ status: 404, code: 'TeamNotFound' })
    expect(requests).toHaveLength(1)
    expect(new Headers(requests[0]?.init.headers).get('Authorization')).toBe('Bearer token-of-save')
    expect(failed.calls).toEqual([[]])

    // A read that succeeds reports no failure, so an error an earlier read left behind explains nothing.
    installFetch(workItemAgentCostLimitOwnLimitFixture)
    const restored = createRecordingMutator()
    const outcome = await reloadAfterRefusedWorkItemAgentCostLimitSave(
      { kind: 'conflict', setsLimit: true },
      () => reloadWorkItemAgentCostLimit('token-of-save', 'team-platform', 'work-item-42', restored.mutateLimit),
    )
    expect(outcome).toEqual({ kind: 'conflict', setsLimit: true })
    expect(restored.calls).toEqual([[workItemAgentCostLimitOwnLimitFixture, { revalidate: false }]])
  })

  test('retries the same change with its Idempotency-Key after a token refresh, and only that change', async () => {
    const runner = createMutationRequestRunner()
    const request = { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 }
    const requests = installFetch({ message: 'Unavailable.' }, 503)
    /**
     * Sends a save the server fails to answer, which may still have been committed.
     *
     * @param accessToken - Token of the session at the time of the send.
     * @param change - The change to save.
     * @returns The Idempotency-Key the save carried.
     */
    const send = async (accessToken: string, change = request) => {
      await sendWorkItemAgentCostLimitSave(runner, accessToken, 'team-platform', 'work-item-42', change).catch(() => undefined)
      const headers = new Headers(requests.at(-1)?.init.headers)
      expect(headers.get('Authorization')).toBe(`Bearer ${accessToken}`)
      return headers.get('Idempotency-Key')
    }

    const key = await send('token-1')
    expect(key).toBeTruthy()
    expect(await send('token-2')).toBe(key)
    // The same amount for the Work Item that took the ID since is another change.
    const successor = { ...request, expectedWorkItemGeneration: { ...expectedWorkItemGeneration, key: 'PLAT-43' } }
    expect(await send('token-2', successor)).not.toBe(key)
    expect(requests).toHaveLength(3)
  })

  test('maps refused saves to what the manager is told', async () => {
    const request = { expectedRevision: 0, expectedWorkItemGeneration, limitMicroUsd: 1_000_000 }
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
    const removal = { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: null }
    const removalError = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', removal, mutationContext)
      .catch((caught: unknown) => caught)
    expect(readWorkItemAgentCostLimitSaveFailure(removalError, removal)).toEqual({ kind: 'conflict', setsLimit: false })
    expect(readWorkItemAgentCostLimitSaveFailure(new TypeError('Failed to fetch'), request)).toEqual({ kind: 'error' })
  })

  test('tells an archived Team or Project from a Work Item the manager can no longer see', async () => {
    const request = { expectedRevision: 0, expectedWorkItemGeneration, limitMicroUsd: 1_000_000 }
    /**
     * Sends the save against a `404` and returns what the manager is told.
     *
     * @param body - Response body of the refusal.
     * @param refusedForArchive - Whether the save before it was refused for the archive.
     * @returns Feedback for the refusal.
     */
    const refuse = async (body: unknown, refusedForArchive = false) => {
      installFetch(body, 404)
      const error = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
        .catch((caught: unknown) => caught)
      return readWorkItemAgentCostLimitSaveFailure(error, request, refusedForArchive)
    }

    // Only the archive of the Work Item's Team or Project is named by its own code.
    expect(await refuse({ code: 'ProjectNotFound', message: 'Project was not found.' })).toEqual({ kind: 'scope-archived' })
    expect(await refuse({ code: 'TeamNotFound', message: 'Team was not found.' })).toEqual({ kind: 'scope-archived' })
    expect(await refuse({ code: 'not_found', message: 'Work Item was not found.' })).toEqual({ kind: 'not-found' })
    // A manager who retries before the restore can no longer see the Work Item, for the same archive.
    expect(await refuse({ code: 'not_found', message: 'Work Item was not found.' }, true)).toEqual({ kind: 'scope-archived' })
    expect(await refuse({ message: 'Issue was not found.' })).toEqual({ kind: 'not-found' })
  })

  test('keeps the typed amount when the reload after a conflict finds the archive, and only then', async () => {
    const request = { expectedRevision: 0, expectedWorkItemGeneration, limitMicroUsd: 1_000_000 }
    const conflict = { kind: 'conflict', setsLimit: true } as const
    const state = { ...workItemAgentCostLimitOwnLimitFixture, workItemId: 'work-item-42' }
    /**
     * Sends a save the server refuses with a `409`, then reloads the limit through the real API client.
     *
     * @param body - Response body of the reload.
     * @param status - HTTP status of the reload.
     * @param refusedForArchive - Whether the save before it was refused for the archive.
     * @returns Feedback the save resolves with.
     */
    const refuseThenReload = async (body: unknown, status: number, refusedForArchive = false) => {
      installFetch({ code: 'conflict', message: 'The Work Item changed during the save.' }, 409)
      const error = await updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
        .catch((caught: unknown) => caught)
      const refusal = readWorkItemAgentCostLimitSaveFailure(error, request, refusedForArchive)
      expect(refusal).toEqual(conflict)
      installFetch(body, status)
      return await reloadAfterRefusedWorkItemAgentCostLimitSave(
        refusal,
        () => getWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42').then(() => undefined, (caught: unknown) => caught),
        refusedForArchive,
      )
    }

    // The archive committed between the save's validation and its commit.
    for (const code of ['TeamNotFound', 'ProjectNotFound']) {
      const outcome = await refuseThenReload({ code, message: 'Not found.' }, 404)
      expect(outcome).toEqual({ kind: 'scope-archived' })
      expect(keepsWorkItemAgentCostLimitDraft(outcome)).toBe(true)
    }
    // A changed revision or creation, or a reload that failed otherwise, still drops the amount.
    for (const [body, status] of [
      [state, 200],
      [{ code: 'not_found', message: 'Work Item was not found.' }, 404],
      [{ message: 'Unavailable.' }, 503],
    ] as const) {
      const outcome = await refuseThenReload(body, status)
      expect(outcome).toEqual(conflict)
      expect(keepsWorkItemAgentCostLimitDraft(outcome)).toBe(false)
    }
    // After a save the archive refused, a Work Item no longer visible is the same archive.
    expect(await refuseThenReload({ code: 'not_found', message: 'Work Item was not found.' }, 404, true)).toEqual({ kind: 'scope-archived' })
  })

  test('reloads only after a refusal that means the loaded state is stale', async () => {
    let reloads = 0
    /** Counts a reload that succeeds. */
    const reload = async (): Promise<undefined> => {
      reloads += 1
      return undefined
    }
    for (const kind of ['scope-archived', 'error'] as const) {
      expect(await reloadAfterRefusedWorkItemAgentCostLimitSave({ kind }, reload)).toEqual({ kind })
    }
    expect(reloads).toBe(0)
    for (const kind of ['forbidden', 'not-found'] as const) {
      expect(await reloadAfterRefusedWorkItemAgentCostLimitSave({ kind }, reload)).toEqual({ kind })
    }
    expect(reloads).toBe(2)
  })
})
