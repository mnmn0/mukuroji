import { afterEach, describe, expect, test } from 'bun:test'
import {
  createTriageFormAttachmentAccess,
  getPublicRequestForm,
  getRequestForm,
  getRequestFormManagementScopes,
  getRequestForms,
  getRequestThread,
  getTriageFormSubmission,
  publishRequestForm,
  replyToRequestThread,
  submitPublicRequest,
  updateRequestForm,
} from '../src/requests/api'

const originalFetch = globalThis.fetch
const mutationContext = {
  correlationId: 'request-correlation-1',
  idempotencyKey: 'request-idempotency-1',
}

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('request admin API', () => {
  test('encodes identifiers and attaches auth plus stable mutation headers', async () => {
    const requests = installFetchRecorder([
      { forms: [] },
      { id: 'form/1' },
      { id: 'form/1' },
    ])

    await getRequestForms('access-token')
    await getRequestForm('form/1', 'access-token')
    await updateRequestForm(
      'form/1',
      { expectedRevision: 1, name: 'Form one' },
      'access-token',
      mutationContext,
    )

    expect(requests.map((request) => request.url)).toEqual([
      '/api/request-forms',
      '/api/request-forms/form%2F1',
      '/api/request-forms/form%2F1',
    ])
    expect(requests.every((request) =>
      new Headers(request.init.headers).get('Authorization') === 'Bearer access-token'
    )).toBe(true)
    expect(new Headers(requests[2]?.init.headers).get('Idempotency-Key')).toBe(
      'request-idempotency-1',
    )
    expect(new Headers(requests[2]?.init.headers).get('X-Correlation-Id')).toBe(
      'request-correlation-1',
    )
  })

  test('publishes the expected form revision', async () => {
    const requests = installFetchRecorder([{ id: 'form-1' }])

    await publishRequestForm('form-1', { expectedRevision: 7 }, 'access-token', mutationContext)

    expect(requests[0]?.url).toBe('/api/request-forms/form-1/publish')
    expect(requests[0]?.init.method).toBe('POST')
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ expectedRevision: 7 })
  })
  test('creates scan-gated attachment access with stable mutation headers', async () => {
    const requests = installFetchRecorder([
      { expiresAt: '2026-07-16T03:00:00.000Z', url: 'https://files.example/signed' },
    ])

    await createTriageFormAttachmentAccess(
      'team/1',
      'triage_submission/1',
      'attachment/1',
      'access-token',
      mutationContext,
    )

    expect(requests[0]?.url).toBe(
      '/api/teams/team%2F1/triage-entries/triage_submission%2F1/form-submission/attachments/attachment%2F1/access',
    )
    expect(requests[0]?.init.method).toBe('POST')
    expect(new Headers(requests[0]?.init.headers).get('Idempotency-Key')).toBe(
      'request-idempotency-1',
    )
  })
})

describe('Team intake form submission API', () => {
  const validSubmission = {
    id: 'submission-1',
    formDefaultLocale: 'en',
    answers: [{
      fieldId: 'impact',
      label: { en: 'Impact' },
      options: [{ id: 'blocked', label: { en: 'Blocked' } }],
      value: 'blocked',
    }],
    attachments: [{
      contentType: 'image/png',
      fieldId: 'files',
      fileName: 'screen.png',
      id: 'attachment-1',
      scanStatus: 'available',
      sizeBytes: 10,
    }],
    messages: [{
      body: 'Safari 18',
      createdAt: '2026-08-09T02:00:00.000Z',
      direction: 'requester',
      id: 'message-1',
      source: 'web',
    }],
    customFieldValues: { severity: 'high' },
    workItemTypeId: 'bug',
    workflowStatusId: 'ready',
    routingRules: [{ projectId: 'hidden' }],
  }

  test('returns only the validated submission fields', async () => {
    const requests = installFetchRecorder([validSubmission])

    const submission = await getTriageFormSubmission('team/1', 'entry/1', 'access-token')

    expect(requests[0]?.url).toBe('/api/teams/team%2F1/triage-entries/entry%2F1/form-submission')
    expect(submission).toEqual({
      id: 'submission-1',
      formDefaultLocale: 'en',
      answers: validSubmission.answers,
      attachments: validSubmission.attachments,
      messages: validSubmission.messages,
      customFieldValues: { severity: 'high' },
      workItemTypeId: 'bug',
      workflowStatusId: 'ready',
    })
  })

  test('rejects a response with missing answers or a malformed element', async () => {
    installFetchRecorder([
      { ...validSubmission, answers: undefined },
      { ...validSubmission, attachments: [{ ...validSubmission.attachments[0], scanStatus: 'clean' }] },
      { ...validSubmission, messages: [{ ...validSubmission.messages[0], body: 1 }] },
      { ...validSubmission, workflowStatusId: 7 },
    ])

    for (let index = 0; index < 4; index += 1) {
      await expect(getTriageFormSubmission('team-1', 'entry-1', 'access-token')).rejects.toMatchObject({
        code: 'InvalidRequestIntakeResponse',
        status: 502,
      })
    }
  })
})

describe('public request API boundary', () => {
  test('does not send Authorization for a public link and supports optional auth-required links', async () => {
    const requests = installFetchRecorder([{}, {}, {}])

    await getPublicRequestForm('public/token')
    await getPublicRequestForm('member/token', 'access-token')

    expect(requests.map((request) => request.url)).toEqual([
      '/api/request-intake/public%2Ftoken',
      '/api/request-intake/member%2Ftoken',
    ])
    expect(new Headers(requests[0]?.init.headers).has('Authorization')).toBe(false)
    expect(new Headers(requests[1]?.init.headers).get('Authorization')).toBe(
      'Bearer access-token',
    )
  })

  test('submits visible answers and replies only through opaque thread tokens', async () => {
    const requests = installFetchRecorder([{}, {}])

    await submitPublicRequest(
      'public/token',
      {
        answers: { summary: 'Need help' },
        attachmentClaims: { 'attachment-old-session': 'C'.repeat(43) },
        consentAccepted: true,
        locale: 'ja',
        sessionToken: 'submission-session',
      },
      mutationContext,
    )
    await getRequestThread('thread/token')
    await replyToRequestThread('thread/token', { body: '追加情報です。' }, mutationContext)

    expect(requests.map((request) => request.url)).toEqual([
      '/api/request-intake/public%2Ftoken/submissions',
      '/api/request-threads/thread%2Ftoken',
      '/api/request-threads/thread%2Ftoken/replies',
    ])
    expect(new Headers(requests[0]?.init.headers).has('Authorization')).toBe(false)
    expect(new Headers(requests[1]?.init.headers).has('Authorization')).toBe(false)
    expect(JSON.parse(String(requests[0]?.init.body))).toMatchObject({
      attachmentClaims: { 'attachment-old-session': 'C'.repeat(43) },
    })
    expect(JSON.parse(String(requests[2]?.init.body))).toEqual({ body: '追加情報です。' })
  })
})

function installFetchRecorder(responseBodies: unknown[]) {
  const requests: Array<{ url: string; init: RequestInit }> = []

  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    requests.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      init,
    })
    const responseBody = responseBodies.shift() ?? {}

    return new Response(JSON.stringify(responseBody), {
      headers: { 'Content-Type': 'application/json' },
      status: 200,
    })
  }) as typeof fetch

  return requests
}

describe('request form management scopes', () => {
  test('reads the scopes from the Request API and rejects another shape', async () => {
    const requests: string[] = []
    let body: unknown = { workspace: false, teamIds: ['core-team'] }
    globalThis.fetch = (async (input: string | URL | Request) => {
      requests.push(String(input))
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch

    expect(await getRequestFormManagementScopes('token')).toEqual({ workspace: false, teamIds: ['core-team'] })
    expect(requests[0]).toEndWith('/request-forms/management-scopes')
    body = { workspace: true, teamIds: [1] }
    await expect(getRequestFormManagementScopes('token')).rejects.toMatchObject({ code: 'InvalidRequestIntakeResponse' })
  })
})
