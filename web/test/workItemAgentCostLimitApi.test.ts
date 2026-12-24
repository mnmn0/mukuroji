import { afterEach, describe, expect, jest, test } from 'bun:test'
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
  classifyRefusedWorkItemAgentCostLimitSave,
  keepsWorkItemAgentCostLimitDraft,
  readWorkItemAgentCostLimitSaved,
  readWorkItemAgentCostLimitSaveFailure,
  sendWorkItemAgentCostLimitSave,
} from '../src/features/agent-settings/mutations/useSaveWorkItemAgentCostLimit'
import { createWorkItemAgentCostLimitDisplayReads } from '../src/features/agent-settings/queries/useWorkItemAgentCostLimit'

const originalFetch = globalThis.fetch
/** Creation of the Work Item the saves below were started from. */
const expectedWorkItemGeneration = { createdAt: '2026-12-01T00:00:00.000Z', key: 'PLAT-42' }
const mutationContext = { correlationId: 'correlation-1', idempotencyKey: 'idempotency-1' }

afterEach(() => {
  jest.useRealTimers()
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
 * Replaces fetch with a fake that answers each request with the next response.
 *
 * @param answers - JSON body and HTTP status of each response in turn, or `lost` to drop the connection.
 * @returns Requests the fake received.
 */
function installAnswers(...answers: (readonly [body: unknown, status: number] | 'lost')[]): RecordedRequest[] {
  const requests: RecordedRequest[] = []
  /**
   * Records the request it receives and gives it the next answer.
   *
   * @param input - Requested URL or request.
   * @param init - Request options.
   * @returns The next JSON response.
   */
  const fakeFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init: init ?? {} })
    const answer = answers[requests.length - 1]
    if (answer === undefined) throw new Error('Unexpected request.')
    if (answer === 'lost') throw new TypeError('Failed to fetch')
    return Response.json(answer[0], { status: answer[1] })
  }
  globalThis.fetch = fakeFetch
  return requests
}

/** Answer to a save whose Work Item was deleted since. */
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

  test('reads from the answer alone what a committed save means', async () => {
    const request = { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 }
    /** Sends the save through the real API client. */
    const send = () => updateWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42', request, mutationContext)
    for (const [answer, kind] of [
      [workItemAgentCostLimitOwnLimitFixture, 'saved'],
      // The limit was saved again since, or the Work Item was deleted since.
      [{ ...workItemAgentCostLimitOwnLimitFixture, revision: 3 }, 'saved-then-changed'],
      [replacedSave, 'saved-to-replaced'],
    ] as const) {
      installFetch(answer)
      const outcome = readWorkItemAgentCostLimitSaved(request, await send())
      expect(outcome).toEqual({ kind })
      expect(keepsWorkItemAgentCostLimitDraft(outcome)).toBe(false)
    }

    // A malformed answer, or one with a whole state beside the flag, leaves the outcome unknown.
    for (const body of [
      { ...replacedSave, workItemId: 'work-item-7' },
      { ...workItemAgentCostLimitOwnLimitFixture, workItemReplaced: true },
      { ...workItemAgentCostLimitOwnLimitFixture, workItemReplaced: false },
    ]) {
      installFetch(body)
      expect(await send().catch((caught: unknown) => caught)).toMatchObject({ status: 502 })
    }
  })

  test('reports a save, a pending one, or another refusal without waiting for the display to be read again, whether that read hangs or fails', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 },
      context: mutationContext,
    }
    const unhandled: unknown[] = []
    /**
     * Collects a rejection nobody handled.
     *
     * @param reason - Reason of the rejection.
     */
    const collect = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', collect)
    try {
      for (const fails of [false, true]) {
        for (const [answer, result] of [
          [[workItemAgentCostLimitOwnLimitFixture, 200], { feedback: { kind: 'saved' } }],
          ['lost', { feedback: { kind: 'error' }, pending: attempt }],
          [[{ code: 'ProjectNotFound', message: 'Project was not found.' }, 404], { feedback: { kind: 'scope-archived' } }],
        ] as const) {
          let refreshes = 0
          installAnswers(answer)
          expect(await sendWorkItemAgentCostLimitSave(attempt, {
            accessToken: 'token',
            /** Starts a read of the display that fails, or never ends. */
            refreshLimit: () => {
              refreshes += 1
              return fails ? Promise.reject(new Error('The read failed.')) : new Promise(() => undefined)
            },
            teamId: 'team-platform',
            workItemId: 'work-item-42',
          }, { refusedForArchive: false, resent: false })).toEqual(result)
          expect(refreshes).toBe(1)
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', collect)
    }
  })

  test('keeps a save pending until an answer settles it, and sends it again exactly as it was', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 },
      context: mutationContext,
    }
    let refreshes = 0
    /**
     * Sends the save once and returns what it leaves.
     *
     * @param resent - Whether it was sent before.
     * @param accessToken - Token of the session at the time of the send.
     * @returns The outcome, with the save while it stays pending.
     */
    const send = (resent: boolean, accessToken = 'token-1') => sendWorkItemAgentCostLimitSave(attempt, {
      accessToken,
      /** Counts one read of the limit on display. */
      refreshLimit: async () => {
        refreshes += 1
      },
      teamId: 'team-platform',
      workItemId: 'work-item-42',
    }, { refusedForArchive: false, resent })
    const unavailable = [{ message: 'Unavailable.' }, 503] as const
    const expired = [{ message: 'Unauthorized.' }, 401] as const
    const conflict = [{ code: 'conflict', message: 'The revision changed.' }, 409] as const
    const shown = [workItemAgentCostLimitOwnLimitFixture, 200] as const

    const requests = installAnswers('lost', unavailable, expired, shown)
    const lost = { feedback: { kind: 'error' }, pending: attempt } as const
    expect(await send(false)).toEqual(lost)
    expect(await send(true)).toEqual(lost)
    // An expired session says nothing about the send before, which may still have committed.
    expect(await send(true)).toEqual(lost)
    expect(await send(true, 'token-2')).toEqual({ feedback: { kind: 'saved' } })
    expect(requests.map(({ init }) => new Headers(init.headers).get('Authorization')))
      .toEqual(['Bearer token-1', 'Bearer token-1', 'Bearer token-1', 'Bearer token-2'])
    for (const { init } of requests) {
      expect(init.method).toBe('PUT')
      expect(JSON.parse(String(init.body))).toEqual(attempt.request)
      expect(new Headers(init.headers).get('Idempotency-Key')).toBe(mutationContext.idempotencyKey)
    }
    // The display is read again after every outcome, by the query itself.
    expect(refreshes).toBe(4)

    // A conflict ends the save, but only on a first send does it mean that nothing was saved.
    installAnswers(conflict, shown)
    expect(await send(false)).toEqual({ feedback: { kind: 'conflict', setsLimit: true } })
    installAnswers(conflict, shown)
    expect(await send(true)).toEqual({ feedback: { kind: 'resend-conflict' } })
    // On a first send, an expired session means that nothing was saved.
    installAnswers(expired)
    expect(await send(false)).toEqual({ feedback: { kind: 'error' } })
    expect(refreshes).toBe(7)
  })

  test('keeps a resent save pending when its refusal does not tell whether the first send committed', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 },
      context: mutationContext,
    }
    /**
     * Sends the save once and returns what it leaves.
     *
     * @param resent - Whether it was sent before.
     * @param refusedForArchive - Whether the send before it was refused for the archive.
     * @returns The outcome, with the save while it stays pending.
     */
    const send = (resent: boolean, refusedForArchive = false) => sendWorkItemAgentCostLimitSave(attempt, {
      accessToken: 'token',
      /** Leaves the display as it is. */
      refreshLimit: async () => undefined,
      teamId: 'team-platform',
      workItemId: 'work-item-42',
    }, { refusedForArchive, resent })
    const forbidden = [{ code: 'WorkItemAgentCostLimitForbidden', message: 'Forbidden.' }, 403] as const
    const notFound = [{ code: 'not_found', message: 'Work Item was not found.' }, 404] as const
    const archived = [{ code: 'ProjectNotFound', message: 'Project was not found.' }, 404] as const
    const conflict = [{ code: 'conflict', message: 'The Work Item changed during the save.' }, 409] as const
    const invalid = [{ code: 'validation_failed', message: 'expectedWorkItemGeneration is not supported.' }, 400] as const
    const shown = [workItemAgentCostLimitOwnLimitFixture, 200] as const

    // The server answers these before the receipt of the first send, so that send may have committed.
    for (const { answers, feedback } of [
      { answers: [forbidden, shown], feedback: { kind: 'forbidden' } },
      { answers: [notFound, notFound], feedback: { kind: 'not-found' } },
      { answers: [archived], feedback: { kind: 'scope-archived' } },
      // The read after the refusal finds the archive that took the grant away.
      { answers: [forbidden, archived], feedback: { kind: 'scope-archived' } },
      // An API rolled back since the first send refuses a body that the version before it saved.
      { answers: [invalid], feedback: { kind: 'invalid', message: 'expectedWorkItemGeneration is not supported.' } },
    ] as const) {
      installAnswers(...answers)
      expect(await send(true)).toEqual({ feedback, pending: attempt })
      // The same refusal of a first send means that nothing was saved.
      installAnswers(...answers)
      expect(await send(false)).toEqual({ feedback })
    }
    // Once an archive refused the resend, a Work Item no longer visible is the same archive, still unsettled.
    installAnswers(notFound)
    expect(await send(true, true)).toEqual({ feedback: { kind: 'scope-archived' }, pending: attempt })
    // After the restore, the same send learns the outcome.
    installAnswers(shown)
    expect(await send(true, true)).toEqual({ feedback: { kind: 'saved' } })

    // A conflict is answered after the receipt was read, so the first send had saved nothing by then.
    installAnswers(conflict, shown)
    expect(await send(true)).toEqual({ feedback: { kind: 'resend-conflict' } })
    // That stays so when the read finds an archive, which a first send reports as nothing saved.
    installAnswers(conflict, archived)
    expect(await send(true)).toEqual({ feedback: { kind: 'scope-archived', afterResendConflict: true } })
    installAnswers(conflict, archived)
    expect(await send(false)).toEqual({ feedback: { kind: 'scope-archived' } })
  })

  test('keeps the typed amount when only the reload of the display finds the archive behind a refusal', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 60_000_000 },
      context: mutationContext,
    }
    for (const { code, status, resent, expected, kept } of [
      { code: 'TeamNotFound', status: 404, resent: true, expected: { kind: 'scope-archived', afterResendConflict: true }, kept: true },
      { code: 'ProjectNotFound', status: 404, resent: true, expected: { kind: 'scope-archived', afterResendConflict: true }, kept: true },
      { code: 'not_found', status: 404, resent: true, expected: { kind: 'resend-conflict' }, kept: false },
      { code: 'temporarily_unavailable', status: 503, resent: true, expected: { kind: 'resend-conflict' }, kept: false },
      { code: 'TeamNotFound', status: 404, resent: false, expected: { kind: 'scope-archived' }, kept: true },
      { code: 'ProjectNotFound', status: 404, resent: false, expected: { kind: 'scope-archived' }, kept: true },
      { code: 'temporarily_unavailable', status: 503, resent: false, expected: { kind: 'conflict', setsLimit: true }, kept: false },
    ] as const) {
      // The read that looks for an archive still succeeds; the archive commits before the reload.
      const requests = installAnswers(
        [{ code: 'conflict', message: 'The Work Item changed during the save.' }, 409],
        [workItemAgentCostLimitOwnLimitFixture, 200],
        [{ code, message: 'The read failed.' }, status],
      )
      const reads = createWorkItemAgentCostLimitDisplayReads()
      const result = await sendWorkItemAgentCostLimitSave(attempt, {
        accessToken: 'token',
        /** Reads the display again; like SWR, the query itself resolves although its read failed. */
        refreshLimit: () => reads.start(() => reads.read('token', 'team-platform', 'work-item-42').catch(() => undefined)),
        teamId: 'team-platform',
        workItemId: 'work-item-42',
      }, { refusedForArchive: false, resent })
      expect(result).toEqual({ feedback: expected })
      expect(keepsWorkItemAgentCostLimitDraft(result.feedback)).toBe(kept)
      expect(requests).toHaveLength(3)
    }
  })

  test('finds the archive behind a refusal with the token of the save, whatever the display shows', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: null },
      context: mutationContext,
    }
    const requests = installAnswers(
      [{ code: 'conflict', message: 'The Work Item changed during the save.' }, 409],
      [{ code: 'TeamNotFound', message: 'Team was not found.' }, 404],
    )
    expect(await sendWorkItemAgentCostLimitSave(attempt, {
      accessToken: 'token-of-save',
      /** Leaves the display as it is. */
      refreshLimit: async () => undefined,
      teamId: 'team-platform',
      workItemId: 'work-item-42',
    }, { refusedForArchive: false, resent: false })).toEqual({ feedback: { kind: 'scope-archived' } })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.init.method).toBeUndefined()
    expect(new Headers(requests[1]?.init.headers).get('Authorization')).toBe('Bearer token-of-save')
  })

  test('reports a refusal as it was when the read that looks for an archive stalls', async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 },
      context: mutationContext,
    }
    for (const { status, resent, expected } of [
      { status: 403, resent: true, expected: { feedback: { kind: 'forbidden' }, pending: attempt } },
      { status: 404, resent: true, expected: { feedback: { kind: 'not-found' }, pending: attempt } },
      { status: 403, resent: false, expected: { feedback: { kind: 'forbidden' } } },
      { status: 409, resent: true, expected: { feedback: { kind: 'resend-conflict' } } },
    ]) {
      jest.useFakeTimers()
      const readStarted = Promise.withResolvers<void>()
      /**
       * Refuses the save, and never answers the read: only its signal ends it.
       *
       * @param _input - Requested URL or request.
       * @param init - Request options.
       * @returns The refusal of the save, or a promise that rejects once the read is aborted.
       */
      const fakeFetch: typeof fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT') return Promise.resolve(Response.json({ message: 'Refused.' }, { status }))
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          readStarted.resolve()
        })
      }
      globalThis.fetch = fakeFetch
      let settled = false
      const sent = sendWorkItemAgentCostLimitSave(attempt, {
        accessToken: 'token',
        /** Leaves the display as it is. */
        refreshLimit: async () => undefined,
        teamId: 'team-platform',
        workItemId: 'work-item-42',
      }, { refusedForArchive: false, resent }).finally(() => {
        settled = true
      })
      await readStarted.promise
      jest.advanceTimersByTime(4_999)
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
      expect(settled).toBe(false)
      jest.advanceTimersByTime(1)
      expect(await sent).toEqual(expected)
      expect(jest.getTimerCount()).toBe(0)
      jest.useRealTimers()
    }
  })

  for (const { title, resent, answersHeaders } of [
    { title: 'a first send that never answers', resent: false, answersHeaders: false },
    { title: 'a first send whose response body never ends', resent: false, answersHeaders: true },
    { title: 'a resend that never answers', resent: true, answersHeaders: false },
    { title: 'a resend whose response body never ends', resent: true, answersHeaders: true },
  ]) test(`ends ${title} after 30 seconds, and leaves the same save to confirm or discard`, async () => {
    const attempt = {
      request: { expectedRevision: 1, expectedWorkItemGeneration, limitMicroUsd: 50_000_000 },
      context: mutationContext,
    }
    const target = {
      accessToken: 'token',
      /** Leaves the display as it is. */
      refreshLimit: async () => undefined,
      teamId: 'team-platform',
      workItemId: 'work-item-42',
    }
    jest.useFakeTimers()
    /**
     * Never answers the save, or never ends the body of its answer: only its signal ends it.
     *
     * @param _input - Requested URL or request.
     * @param init - Request options.
     * @returns A response whose body rejects once the save is aborted, or a promise that does.
     */
    const fakeFetch: typeof fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
      if (answersHeaders) {
        return Promise.resolve(new Response(new ReadableStream({
          /**
           * Leaves the body open until the save is aborted.
           *
           * @param controller - Controller of the body.
           */
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
          },
        })))
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })
    }
    globalThis.fetch = fakeFetch
    let settled = false
    const sent = sendWorkItemAgentCostLimitSave(attempt, target, { refusedForArchive: false, resent }).finally(() => {
      settled = true
    })
    jest.advanceTimersByTime(29_999)
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
    expect(settled).toBe(false)
    jest.advanceTimersByTime(1)
    const result = await sent
    expect(result).toEqual({ feedback: { kind: 'error' }, pending: attempt })
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()

    // Confirming it sends the same body with the same Idempotency-Key.
    const requests = installAnswers([workItemAgentCostLimitOwnLimitFixture, 200])
    if (!result.pending) throw new Error('The save is not pending.')
    expect(await sendWorkItemAgentCostLimitSave(result.pending, target, { refusedForArchive: false, resent: true }))
      .toEqual({ feedback: { kind: 'saved' } })
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual(attempt.request)
    expect(new Headers(requests[0]?.init.headers).get('Idempotency-Key')).toBe(mutationContext.idempotencyKey)
  })

  test('leaves no timer behind when the read that looks for an archive ends in time', async () => {
    jest.useFakeTimers()
    for (const read of [async () => undefined, async () => Promise.reject(new TypeError('Failed to fetch'))]) {
      expect(await classifyRefusedWorkItemAgentCostLimitSave({ kind: 'forbidden' }, read)).toEqual({ kind: 'forbidden' })
      expect(jest.getTimerCount()).toBe(0)
    }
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

  test('keeps the typed amount when the read after a conflict finds the archive, and only then', async () => {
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
      return await classifyRefusedWorkItemAgentCostLimitSave(
        refusal,
        () => getWorkItemAgentCostLimit('token', 'team-platform', 'work-item-42'),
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

  test('looks for an archive only after a refusal that means the loaded state is stale', async () => {
    let reads = 0
    /** Counts a read that succeeds. */
    const read = async () => {
      reads += 1
    }
    for (const kind of ['scope-archived', 'error'] as const) {
      expect(await classifyRefusedWorkItemAgentCostLimitSave({ kind }, read)).toEqual({ kind })
    }
    expect(reads).toBe(0)
    for (const kind of ['forbidden', 'not-found'] as const) {
      expect(await classifyRefusedWorkItemAgentCostLimitSave({ kind }, read)).toEqual({ kind })
    }
    expect(reads).toBe(2)
  })
})
