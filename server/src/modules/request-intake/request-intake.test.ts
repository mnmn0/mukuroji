import { createHmac } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { expect, spyOn, test } from 'bun:test'
import type {
  RequestForm,
  RequestFormDefinition,
  RequestFormDraft,
  RequestFormVersion,
  RequestSubmission,
  SubmitRequestInput,
  TriageEntry,
} from '@mukuroji/contracts'
import { DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, WORK_ITEM_TITLE_MAX_LENGTH } from '@mukuroji/contracts'
import type { FileObjectClient } from '../files/file-proofing'
import { createMyRequestView } from './my-requests'
import {
  DynamoDbRequestIntakeClient,
  RequestIntakeError,
  createRequestWorkItemInput,
  evaluateRequestConditionGroup,
  projectTriageFormSubmission,
  resolveRequestRouting,
  validateRequestAnswers,
  validateRequestFormDefinition,
  validateRequestFormDraft,
  type FormTriageAdmissionPreparer,
  type RequestLinkResolution,
  type RequestIntakeTenantAvailability,
} from './request-intake'
import { createTriageCapabilities } from '../triage'

const now = new Date('2026-07-16T09:00:00.000Z')
const sessionToken = 'S'.repeat(43)
const threadToken = 'T'.repeat(43)
const tokenHashSecret = 'request-intake-test-secret-0000000000000000'

const definition: RequestFormDefinition = {
  defaultLocale: 'ja',
  supportedLocales: ['ja', 'en'],
  title: { ja: 'お問い合わせ', en: 'Request' },
  description: { ja: '必要事項を入力してください。', en: 'Please provide the details.' },
  sections: [
    {
      id: 'overview',
      title: { ja: '概要', en: 'Overview' },
      fields: [
        {
          id: 'category',
          type: 'single-select',
          label: { ja: '種別', en: 'Category' },
          options: [
            { id: 'general', label: { ja: '一般', en: 'General' } },
            { id: 'urgent', label: { ja: '緊急', en: 'Urgent' } },
          ],
          validation: { required: true },
        },
        {
          id: 'title',
          type: 'short-text',
          label: { ja: '件名', en: 'Title' },
          validation: { required: true, minLength: 3 },
        },
        {
          id: 'estimate',
          type: 'number',
          label: { ja: '見積', en: 'Estimate' },
          validation: { min: 1, max: 100 },
        },
        {
          id: 'urgent-note',
          type: 'long-text',
          label: { ja: '緊急理由', en: 'Urgency reason' },
          validation: { required: true },
          visibleWhen: {
            mode: 'all',
            conditions: [{ fieldId: 'category', operator: 'equals', value: 'urgent' }],
          },
        },
        {
          id: 'email',
          type: 'email',
          label: { ja: 'メール', en: 'Email' },
          validation: { required: true },
        },
      ],
    },
    {
      id: 'impact-section',
      title: { ja: '影響', en: 'Impact' },
      visibleWhen: {
        mode: 'all',
        conditions: [{ fieldId: 'category', operator: 'equals', value: 'urgent' }],
      },
      fields: [
        {
          id: 'impact',
          type: 'long-text',
          label: { ja: '影響範囲', en: 'Impact' },
          validation: { required: true },
        },
      ],
    },
  ],
  consent: {
    required: true,
    label: { ja: 'プライバシーポリシーに同意します。', en: 'I accept the privacy policy.' },
    privacyUrl: 'https://example.com/privacy',
  },
  confirmation: {
    message: { ja: '受け付けました。', en: 'Your request was received.' },
  },
}

const routing: RequestFormDraft['routing'] = {
  defaultTarget: {
    teamId: 'team-core',
    assigneeUserId: 'triage@example.com',
    priority: 'medium',
    dueDateOffsetDays: 7,
  },
  rules: [
    {
      id: 'urgent-first',
      name: 'Urgent requests',
      when: {
        mode: 'all',
        conditions: [{ fieldId: 'category', operator: 'equals', value: 'urgent' }],
      },
      target: {
        teamId: 'team-core',
        projectId: 'project-urgent',
        workflowStatusId: 'triage',
        assigneeUserId: 'urgent@example.com',
        priority: 'high',
        dueDateOffsetDays: 1,
      },
    },
    {
      id: 'non-empty-fallback',
      name: 'Any categorized request',
      when: {
        mode: 'all',
        conditions: [{ fieldId: 'category', operator: 'is-not-empty' }],
      },
      target: {
        teamId: 'team-core',
        projectId: 'project-general',
        assigneeUserId: 'general@example.com',
        priority: 'low',
        dueDateOffsetDays: 14,
      },
    },
  ],
  mapping: {
    titleFieldId: 'title',
    descriptionFieldIds: ['urgent-note', 'impact'],
    customFieldMappings: { category: 'request-channel', estimate: 'estimate' },
  },
}

const draft: RequestFormDraft = { definition, routing }

const resolution = {
  workspaceId: 'workspace-1',
  formId: 'form-1',
  accessMode: 'public',
  tokenDigest: 'link-digest',
} satisfies RequestLinkResolution

function cloneDraft() {
  return structuredClone(draft)
}

function createStoredVersion(
  version = 1,
  snapshot: RequestFormDraft = draft,
) {
  return {
    entryType: 'form-version',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: `FORM_VERSION#form-1#VERSION#${String(version).padStart(6, '0')}`,
    schemaVersion: 1,
    formId: 'form-1',
    version,
    snapshot,
    createdBy: 'admin@example.com',
    createdAt: '2026-07-16T08:00:00.000Z',
  } satisfies RequestFormVersion & Record<string, unknown>
}

function createStoredForm(
  overrides: Record<string, unknown> = {},
): Omit<RequestForm, 'link'> & {
  link: Omit<RequestForm['link'], 'token'>
} & Record<string, unknown> {
  const form = {
    entryType: 'form',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: 'FORM_ROOT#form-1',
    id: 'form-1',
    name: 'Support request',
    scope: { type: 'team', teamId: 'team-core' },
    status: 'published',
    revision: 1,
    draft,
    currentPublishedVersion: 1,
    publishedVersions: [1],
    link: {
      linkId: 'link-1',
      accessMode: 'public',
    },
    createdAt: '2026-07-16T08:00:00.000Z',
    updatedAt: '2026-07-16T08:00:00.000Z',
    capabilities: { canEdit: true, canPublish: true, canManageLink: true },
  } satisfies Omit<RequestForm, 'link'> & {
    link: Omit<RequestForm['link'], 'token'>
  } & Record<string, unknown>
  return { ...form, ...overrides }
}

function createStoredSubmission(overrides: Record<string, unknown> = {}) {
  return {
    entryType: 'submission',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: 'SUBMISSION#req-1',
    queueKey: 'WORKSPACE#workspace-1',
    queueRecordKey: '2026-07-16T08:30:00.000Z#req-1',
    schemaVersion: 1,
    id: 'req-1',
    receiptId: 'receipt-1',
    formId: 'form-1',
    formVersion: 1,
    formSnapshot: createStoredVersion(),
    status: 'received',
    source: 'web',
    revision: 1,
    locale: 'ja',
    answers: {
      category: 'urgent',
      title: 'Alpha outage',
      estimate: 8,
      'urgent-note': 'Production is unavailable.',
      email: 'requester@example.com',
      impact: 'All customers are affected.',
    },
    consent: {
      accepted: true,
      label: definition.consent!.label,
      acceptedAt: '2026-07-16T08:30:00.000Z',
    },
    attachments: [],
    routingTarget: routing.rules[0]!.target,
    workItemMapping: routing.mapping,
    duplicateCandidateIds: [],
    messages: [],
    events: [{
      id: 'event-1',
      type: 'submitted',
      actorId: 'requester',
      summary: 'Request was submitted.',
      createdAt: '2026-07-16T08:30:00.000Z',
    }],
    createdAt: '2026-07-16T08:30:00.000Z',
    updatedAt: '2026-07-16T08:30:00.000Z',
    capabilities: {
      canAssign: true,
      canRequestMoreInfo: true,
      canReject: true,
      canMarkDuplicate: true,
      canConvert: true,
    },
    requesterEmail: 'requester@example.com',
    threadDigest: 'thread-digest',
    duplicateFingerprint: 'duplicate-digest',
    attachmentObjectKeys: {},
    attachmentObjectVersionIds: {},
    ...overrides,
  } as RequestSubmission & Record<string, unknown>
}

function createStoredSubmissionEventRow(
  submissionId: string,
  event: RequestSubmission['events'][number],
) {
  return {
    entryType: 'submission-event',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: `SUBMISSION_EVENT#${submissionId}#${event.createdAt}#${event.id}`,
    submissionId,
    ...event,
  }
}

/**
 * Creates the stored Form Triage Entry row committed with the `req-1` submission fixture.
 *
 * @param state - Waiting state of the entry when the requester reply arrives.
 * @returns A DynamoDB row that decodes to the submission's canonical Triage Entry.
 */
function createStoredFormTriageEntryRow(
  state: Extract<TriageEntry['state'], 'pending' | 'needs-information'>,
) {
  const permission = {
    visibility: 'full',
    canReply: true,
    guestVisible: false,
    checkedAt: '2026-07-16T08:30:00.000Z',
  } satisfies TriageEntry['permission']
  const entry = {
    schemaVersion: 1,
    id: 'triage_req-1',
    workspaceId: 'workspace-1',
    source: {
      kind: 'form',
      sourceId: 'req-1',
      formId: 'form-1',
      submissionId: 'req-1',
    },
    sourcePreview: {
      title: 'Support request',
      body: 'Alpha outage',
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: 'requester@example.com',
      email: 'requester@example.com',
      guest: true,
    },
    receivedAt: '2026-07-16T08:30:00.000Z',
    lastActivityAt: '2026-07-16T08:30:00.000Z',
    state,
    routing: {
      reason: 'Published Request Form routing selected this destination.',
      candidates: [],
    },
    teamId: 'team-core',
    projectId: 'project-urgent',
    permission,
    retention: { expiresAt: '2027-07-16T08:30:00.000Z' },
    capabilities: createTriageCapabilities({ state, permission }),
    events: state === 'needs-information'
      ? [{
          id: 'information-requested-1',
          type: 'information-requested',
          actorId: 'triager@example.com',
          summary: 'More information was requested.',
          createdAt: '2026-07-16T08:45:00.000Z',
        }]
      : [],
    revision: state === 'needs-information' ? 2 : 1,
    createdAt: '2026-07-16T08:30:00.000Z',
    updatedAt: state === 'needs-information'
      ? '2026-07-16T08:45:00.000Z'
      : '2026-07-16T08:30:00.000Z',
  } satisfies TriageEntry
  return {
    entryType: 'triage-entry',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: 'TRIAGE#triage_req-1',
    entry,
  }
}

/** Test double が受け取る AWS SDK command の最小表現です。 */
type FakeCommand = {
  /** AWS SDK command が公開する入力です。 */
  input: Record<string, unknown>
}

function createDocumentClient(
  send: (command: FakeCommand) => unknown | Promise<unknown>,
  options: {
    rateCounters?: Map<string, number>
    rateCommands?: FakeCommand[]
    rateFailure?: Error
  } = {},
) {
  const rateCounters = options.rateCounters ?? new Map<string, number>()
  return {
    send(command: FakeCommand) {
      const transactionUpdates = readRateLimitTransactionUpdates(command)
      if (transactionUpdates) {
        options.rateCommands?.push(command)
        if (options.rateFailure) throw options.rateFailure
        const blocked = transactionUpdates.map((update) => isRateLimitUpdateBlocked(update, rateCounters))
        if (blocked.some(Boolean)) {
          throw Object.assign(new Error('rate limit exceeded'), {
            name: 'TransactionCanceledException',
            CancellationReasons: blocked.map((isBlocked) => ({
              Code: isBlocked ? 'ConditionalCheckFailed' : 'None',
            })),
          })
        }
        for (const update of transactionUpdates) incrementRateLimitUpdate(update, rateCounters)
        return {}
      }
      const singleUpdate = readSingleRateLimitUpdate(command)
      if (singleUpdate) {
        options.rateCommands?.push(command)
        if (options.rateFailure) throw options.rateFailure
        if (isRateLimitUpdateBlocked(singleUpdate, rateCounters)) {
          throw Object.assign(new Error('rate limit exceeded'), {
            name: 'ConditionalCheckFailedException',
          })
        }
        incrementRateLimitUpdate(singleUpdate, rateCounters)
        return {}
      }
      return send(command)
    },
  } as unknown as DynamoDBDocumentClient
}

function readRateLimitTransactionUpdates(command: FakeCommand) {
  const items = command.input.TransactItems
  if (!Array.isArray(items)) return undefined
  const updates = items.map((item) => (
    item && typeof item === 'object' && 'Update' in item
      ? (item as { Update?: Record<string, unknown> }).Update
      : undefined
  ))
  return updates.length > 0 && updates.every(isRateLimitUpdate)
    ? updates as Record<string, unknown>[]
    : undefined
}

function readSingleRateLimitUpdate(command: FakeCommand) {
  return isRateLimitUpdate(command.input) ? command.input : undefined
}

function isRateLimitUpdate(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const update = value as Record<string, unknown>
  const key = update.Key as { recordKey?: unknown } | undefined
  return key?.recordKey === 'COUNTER' &&
    typeof update.UpdateExpression === 'string' &&
    update.UpdateExpression.includes('ADD #count :one') &&
    typeof update.ConditionExpression === 'string' &&
    update.ConditionExpression.includes('#count < :maximum')
}

function readRateLimitState(
  update: Record<string, unknown>,
  counters: Map<string, number>,
) {
  const key = update.Key as { scopeKey?: unknown }
  const values = update.ExpressionAttributeValues as Record<string, unknown>
  if (typeof key.scopeKey !== 'string' || typeof values[':maximum'] !== 'number') {
    throw new Error(`Invalid rate-limit update: ${JSON.stringify(update)}`)
  }
  return {
    key: key.scopeKey,
    count: counters.get(key.scopeKey) ?? 0,
    maximum: values[':maximum'],
  }
}

function isRateLimitUpdateBlocked(
  update: Record<string, unknown>,
  counters: Map<string, number>,
) {
  const state = readRateLimitState(update, counters)
  return state.count >= state.maximum
}

function incrementRateLimitUpdate(
  update: Record<string, unknown>,
  counters: Map<string, number>,
) {
  const state = readRateLimitState(update, counters)
  counters.set(state.key, state.count + 1)
}

function createObjectClient(overrides: Partial<FileObjectClient> = {}) {
  return {
    async createUpload() {
      return {
        url: 'https://upload.example.com/request',
        method: 'PUT' as const,
        headers: { 'Content-Type': 'application/pdf' },
        expiresAt: '2026-07-16T09:10:00.000Z',
        maxSizeBytes: 10_000,
      }
    },
    async verifyUpload(_objectKey, expected) {
      return {
        ...expected,
        scanStatus: 'available' as const,
        objectVersionId: 'object-version-1',
      }
    },
    async getScanStatus() {
      return 'available' as const
    },
    async markCompleted() {},
    async createAccess() {
      return {
        url: 'https://download.example.com/request',
        expiresAt: '2026-07-16T09:05:00.000Z',
      }
    },
    async quarantineDeletedVersion() {},
    async softDelete() {},
    ...overrides,
  } satisfies FileObjectClient
}

function createClient(
  documentClient: DynamoDBDocumentClient,
  options: {
    objectClient?: FileObjectClient
    rateLimitPerHour?: number
    tenantAvailability?: RequestIntakeTenantAvailability
    token?: () => string
    /** Applies current Team configuration before the Form Triage entry is committed. */
    prepareFormTriageAdmission?: FormTriageAdmissionPreparer
  } = {},
) {
  return new DynamoDbRequestIntakeClient({
    tableName: 'request-intake-table',
    queueIndexName: 'RequestQueueIndex',
    documentClient,
    dynamoDbClient: { send: async () => ({}) } as unknown as DynamoDBClient,
    objectClient: options.objectClient ?? createObjectClient(),
    tokenHashSecret,
    rateLimitPerHour: options.rateLimitPerHour ?? 10,
    now: () => new Date(now),
    token: options.token ?? (() => threadToken),
    bootstrapLocalTable: false,
    ...(options.tenantAvailability
      ? { tenantAvailability: options.tenantAvailability }
      : {}),
    ...(options.prepareFormTriageAdmission
      ? { prepareFormTriageAdmission: options.prepareFormTriageAdmission }
      : {}),
  })
}

function createExpectedRateScopeKey(
  tokenDigest: string,
  operation: 'form' | 'submit' | 'thread' | 'upload',
  namespace: 'client' | 'link-global' | 'thread-global',
  subject: string,
) {
  const subjectDigest = createHmac('sha256', tokenHashSecret)
    .update(`rate-${namespace}\0${subject}`)
    .digest('hex')
  const rateDigest = createHmac('sha256', tokenHashSecret)
    .update(
      `rate\0${tokenDigest}\0${operation}\0${namespace}\0${subjectDigest}\0${now.toISOString().slice(0, 13)}`,
    )
    .digest('hex')
  return `RATE#${rateDigest}`
}

function expectIntakeError(
  callback: () => unknown,
  message: string,
) {
  expect(callback).toThrow(RequestIntakeError)
  expect(callback).toThrow(message)
}

test('local Request Intake bootstrap creates all Triage indexes before a real client read', async () => {
  const lowLevelClient = new DynamoDBClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  })
  const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
  const lowLevelCalls: Array<{ name: string; input: Record<string, unknown> }> = []
  const lowLevelSendSpy = spyOn(lowLevelClient, 'send')
  lowLevelSendSpy.mockImplementation(async (command) => {
    const constructorValue = Reflect.get(command, 'constructor')
    const input = Reflect.get(command, 'input')
    if (typeof constructorValue !== 'function' || typeof constructorValue.name !== 'string' ||
      typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('Expected a low-level DynamoDB command.')
    }
    lowLevelCalls.push({
      name: constructorValue.name,
      input: Object.fromEntries(Object.entries(input)),
    })
    if (constructorValue.name === 'DescribeTableCommand') {
      const error = new Error('missing local Request Intake table')
      error.name = 'ResourceNotFoundException'
      throw error
    }
    return {}
  })
  const documentSendSpy = spyOn(documentClient, 'send')
  documentSendSpy.mockImplementation(async () => ({ Items: [] }))
  const client = new DynamoDbRequestIntakeClient({
    tableName: 'RequestIntakeTable',
    queueIndexName: 'RequestQueueIndex',
    documentClient,
    dynamoDbClient: lowLevelClient,
    objectClient: createObjectClient(),
    tokenHashSecret,
    bootstrapLocalTable: true,
  })

  try {
    await expect(client.listForms('workspace-1')).resolves.toEqual({ forms: [] })
    expect(lowLevelCalls.map((call) => call.name)).toEqual([
      'DescribeTableCommand',
      'CreateTableCommand',
      'UpdateTimeToLiveCommand',
    ])
    const createInput = lowLevelCalls.find((call) => call.name === 'CreateTableCommand')?.input
    expect(createInput).toMatchObject({
      TableName: 'RequestIntakeTable',
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: expect.arrayContaining([
        expect.objectContaining({
          IndexName: 'RequestQueueIndex',
          Projection: { ProjectionType: 'ALL' },
        }),
        expect.objectContaining({
          IndexName: 'triage-team-queue-index',
          KeySchema: [
            { AttributeName: 'triageTeamKey', KeyType: 'HASH' },
            { AttributeName: 'triageQueueKey', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
        expect.objectContaining({
          IndexName: 'triage-owner-queue-index',
          KeySchema: [
            { AttributeName: 'triageOwnerKey', KeyType: 'HASH' },
            { AttributeName: 'triageQueueKey', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
        expect.objectContaining({
          IndexName: 'triage-wake-index',
          KeySchema: [
            { AttributeName: 'triageWakeShard', KeyType: 'HASH' },
            { AttributeName: 'triageNextWakeAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        }),
      ]),
    })
  } finally {
    documentSendSpy.mockRestore()
    lowLevelSendSpy.mockRestore()
  }
})

test('validates a complete form draft and rejects unknown or forward conditional references', () => {
  expect(validateRequestFormDraft(draft)).toEqual(draft)

  const fieldForwardReference = cloneDraft()
  fieldForwardReference.definition.sections[0]!.fields[0]!.visibleWhen = {
    mode: 'all',
    conditions: [{ fieldId: 'title', operator: 'is-not-empty' }],
  }
  expectIntakeError(
    () => validateRequestFormDraft(fieldForwardReference),
    'references unknown or forward field "title"',
  )

  const sectionForwardReference = cloneDraft()
  sectionForwardReference.definition.sections[0]!.visibleWhen = {
    mode: 'all',
    conditions: [{ fieldId: 'category', operator: 'equals', value: 'urgent' }],
  }
  expectIntakeError(
    () => validateRequestFormDraft(sectionForwardReference),
    'references unknown or forward field "category"',
  )

  const unknownReference = cloneDraft()
  unknownReference.definition.sections[1]!.visibleWhen = {
    mode: 'all',
    conditions: [{ fieldId: 'missing-field', operator: 'is-not-empty' }],
  }
  expectIntakeError(
    () => validateRequestFormDraft(unknownReference),
    'references unknown or forward field "missing-field"',
  )

  const oversizedDraft = cloneDraft() as RequestFormDraft
  for (let index = 0; index < 10; index += 1) {
    oversizedDraft.definition.sections[0]!.fields.push({
      id: `large-label-${index}`,
      type: 'short-text',
      label: { ja: 'あ'.repeat(5_000) },
    })
  }
  expectIntakeError(
    () => validateRequestFormDraft(oversizedDraft),
    'Request form draft is too large.',
  )

  const duplicateCustomFieldMapping = cloneDraft()
  duplicateCustomFieldMapping.routing.mapping.customFieldMappings = {
    category: 'same-custom-field',
    estimate: 'same-custom-field',
  }
  expectIntakeError(
    () => validateRequestFormDraft(duplicateCustomFieldMapping),
    'Each Work Item custom field may be mapped from only one request field.',
  )
})

test('evaluates all/any conditions and rejects answers submitted to hidden fields or sections', () => {
  expect(evaluateRequestConditionGroup(
    {
      mode: 'all',
      conditions: [
        { fieldId: 'category', operator: 'equals', value: 'urgent' },
        { fieldId: 'note', operator: 'contains', value: 'down' },
      ],
    },
    { category: 'urgent', note: 'service down' },
  )).toBe(true)
  expect(evaluateRequestConditionGroup(
    {
      mode: 'any',
      conditions: [
        { fieldId: 'category', operator: 'equals', value: 'general' },
        { fieldId: 'note', operator: 'is-empty' },
      ],
    },
    { category: 'urgent' },
  )).toBe(true)

  const baseAnswers = {
    category: 'general',
    title: 'Alpha request',
    estimate: 10,
    email: 'requester@example.com',
  }
  expect(validateRequestAnswers(definition, 'ja', baseAnswers)).toEqual(baseAnswers)
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', {
      ...baseAnswers,
      'urgent-note': 'This should remain hidden.',
    }),
    'Hidden field "urgent-note" must not be submitted.',
  )
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', {
      ...baseAnswers,
      impact: 'This section is hidden.',
    }),
    'Hidden section field "impact" must not be submitted.',
  )
})

test('enforces visible required fields, answer types, numeric bounds, safe patterns, and locale', () => {
  const urgentAnswers = {
    category: 'urgent',
    title: 'Alpha outage',
    estimate: 10,
    'urgent-note': 'Production is unavailable.',
    email: 'requester@example.com',
    impact: 'All customers are affected.',
  }
  expect(validateRequestAnswers(definition, 'en', urgentAnswers)).toEqual(urgentAnswers)
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', {
      ...urgentAnswers,
      'urgent-note': undefined,
    }),
    'Field "urgent-note" is required.',
  )
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', { ...urgentAnswers, estimate: '10' }),
    'Field "estimate" must be numeric.',
  )
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', { ...urgentAnswers, estimate: 101 }),
    'Field "estimate" exceeds its maximum.',
  )
  const fixedPatternDefinition = structuredClone(definition) as RequestFormDefinition
  fixedPatternDefinition.sections[0]!.fields[1]!.validation!.pattern = '^[A-Z][a-z]{2}$'
  expect(validateRequestAnswers(fixedPatternDefinition, 'ja', {
    ...urgentAnswers,
    title: 'Abc',
  }).title).toBe('Abc')
  expectIntakeError(
    () => validateRequestAnswers(fixedPatternDefinition, 'ja', { ...urgentAnswers, title: 'abc' }),
    'Field "title" has an invalid format.',
  )
  expectIntakeError(
    () => validateRequestAnswers(definition, 'ja', { ...urgentAnswers, email: 'invalid' }),
    'Field "email" must be an email address.',
  )
  const datedDefinition = structuredClone(definition) as RequestFormDefinition
  datedDefinition.sections[0]!.fields.push({
    id: 'requested-date',
    type: 'date',
    label: { ja: '希望日', en: 'Requested date' },
  })
  expectIntakeError(
    () => validateRequestAnswers(datedDefinition, 'ja', {
      ...urgentAnswers,
      'requested-date': '2026-99-99',
    }),
    'Field "requested-date" must be an ISO date.',
  )
  const answerHeavyDefinition = structuredClone(definition) as RequestFormDefinition
  const answerHeavyValues: Record<string, string> = {}
  for (let index = 0; index < 5; index += 1) {
    const fieldId = `large-answer-${index}`
    answerHeavyDefinition.sections[0]!.fields.push({
      id: fieldId,
      type: 'long-text',
      label: { ja: `長文 ${index}` },
    })
    answerHeavyValues[fieldId] = 'a'.repeat(20_000)
  }
  expectIntakeError(
    () => validateRequestAnswers(answerHeavyDefinition, 'ja', {
      ...urgentAnswers,
      ...answerHeavyValues,
    }),
    'Request answers is too large.',
  )
  expectIntakeError(
    () => validateRequestAnswers(definition, 'fr' as 'ja', urgentAnswers),
    'Submission locale is not supported',
  )

  const unsafePattern = structuredClone(definition)
  unsafePattern.sections[0]!.fields[1]!.validation!.pattern = '^(a+)+$'
  expectIntakeError(
    () => validateRequestFormDefinition(unsafePattern),
    'restricted anchored syntax',
  )
  const ambiguousPattern = structuredClone(definition)
  ambiguousPattern.sections[0]!.fields[1]!.validation!.pattern = '^(a|aa)+$'
  expectIntakeError(
    () => validateRequestFormDefinition(ambiguousPattern),
    'restricted anchored syntax',
  )

  for (const pattern of ['a{3}', '^a+$', '^a{1,3}$', '^a?$', '^a|b$', '^([a])$', '^a\\1$']) {
    const restrictedDefinition = structuredClone(definition)
    restrictedDefinition.sections[0]!.fields[1]!.validation!.pattern = pattern
    expectIntakeError(
      () => validateRequestFormDefinition(restrictedDefinition),
      'restricted anchored syntax',
    )
  }

  const linearDefinition = structuredClone(definition) as RequestFormDefinition
  linearDefinition.sections[0]!.fields[1]!.validation!.pattern = '^[a]{1000}$'
  const linearAnswers = { ...urgentAnswers, title: 'a'.repeat(1_000) }
  expect(validateRequestAnswers(linearDefinition, 'ja', linearAnswers).title).toBe(linearAnswers.title)
  expectIntakeError(
    () => validateRequestAnswers(linearDefinition, 'ja', {
      ...linearAnswers,
      title: `${'a'.repeat(999)}!`,
    }),
    'Field "title" has an invalid format.',
  )
})

test('shortens a mapped request title to the Work Item title limit', () => {
  const longTitle = 'a'.repeat(WORK_ITEM_TITLE_MAX_LENGTH + 40)
  const mapped = createRequestWorkItemInput(
    createStoredSubmission() as RequestSubmission,
    { action: 'convert', expectedRevision: 1, title: longTitle },
  )
  expect(mapped.input.title).toBe(`${'a'.repeat(WORK_ITEM_TITLE_MAX_LENGTH - 1)}…`)
})

test('keeps the shared calendar marker so the target calendar can replace it', () => {
  const mapped = createRequestWorkItemInput(
    createStoredSubmission() as RequestSubmission,
    { action: 'convert', expectedRevision: 1 },
    { ...DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, calendarSource: 'shared' },
  )
  expect(mapped.input.schedule?.calendarPolicy.calendarSource).toBe('shared')
})

test('uses the first matching routing rule and maps a submission into a canonical Work Item input', () => {
  const answers = createStoredSubmission().answers
  expect(resolveRequestRouting(routing, answers)).toEqual(routing.rules[0]!.target)

  const mapped = createRequestWorkItemInput(
    createStoredSubmission() as RequestSubmission,
    { action: 'convert', expectedRevision: 1 },
  )
  expect(mapped).toEqual({
    target: routing.rules[0]!.target,
    input: {
      title: 'Alpha outage',
      description: 'Production is unavailable.\n\nAll customers are affected.',
      assignedProjectId: 'project-urgent',
      assigneeUserId: 'urgent@example.com',
      workflowStatusId: 'triage',
      customFieldValues: { 'request-channel': 'urgent', estimate: 8 },
      schedule: {
        calendarPolicy: {
          holidays: [],
          timeZone: 'Asia/Tokyo',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        },
        dueDate: '2026-07-17',
        mode: 'due-date',
      },
      priority: 'high',
    },
  })

  const typeSelected = createRequestWorkItemInput(
    createStoredSubmission({
      routingTarget: {
        ...routing.rules[0]!.target,
        workItemTypeId: 'incident',
      },
    }) as RequestSubmission,
    { action: 'convert', expectedRevision: 1 },
  )
  expect(typeSelected.input.workItemTypeId).toBe('incident')

  const overridden = createRequestWorkItemInput(
    createStoredSubmission() as RequestSubmission,
    {
      action: 'convert',
      expectedRevision: 1,
      title: 'Manual title',
      workItemTypeId: 'incident',
      target: {
        projectId: 'project-manual',
        dueDateOffsetDays: 3,
        priority: 'low',
      },
      customFieldValues: {
        'request-channel': null,
        estimate: 13,
      },
    },
  )
  expect(overridden.input).toMatchObject({
    title: 'Manual title',
    workItemTypeId: 'incident',
    assignedProjectId: 'project-manual',
    workflowStatusId: 'triage',
    schedule: { dueDate: '2026-07-19', mode: 'due-date' },
    priority: 'low',
  })
  expect(overridden.input.customFieldValues).toEqual({ estimate: 13 })
})

test('counts the request due date from the submission date in the Workspace time zone', () => {
  // 2026-07-16T16:30Z is 2026-07-17 01:30 in Japan, so a one-day offset lands on 2026-07-18.
  const mapped = createRequestWorkItemInput(
    createStoredSubmission({ createdAt: '2026-07-16T16:30:00.000Z' }) as RequestSubmission,
    { action: 'convert', expectedRevision: 1 },
  )
  expect(mapped.input.schedule).toMatchObject({
    calendarPolicy: { timeZone: 'Asia/Tokyo' },
    dueDate: '2026-07-18',
    mode: 'due-date',
  })
})

test('creates a form with a digest-keyed link lookup and CAS-protected form row', async () => {
  const commands: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    commands.push(command)
    return {}
  }))

  const form = await client.createForm('workspace-1', { id: 'admin@example.com' }, {
    name: 'Support request',
    scope: { type: 'team', teamId: 'team-core' },
    accessMode: 'public',
    draft,
  })

  const transaction = commands[0]?.input.TransactItems as Array<{
    Put?: { Item?: Record<string, unknown>; ConditionExpression?: string }
  }>
  expect(transaction).toHaveLength(2)
  expect(transaction[0]?.Put?.ConditionExpression).toContain('attribute_not_exists')
  expect(JSON.stringify(transaction[0]?.Put?.Item)).not.toContain(form.link.token)
  const lookup = transaction[1]?.Put?.Item
  const derivedToken = createHmac('sha256', tokenHashSecret)
    .update(`link-value\0workspace-1\0${form.id}\0${form.link.linkId}`)
    .digest('hex')
  expect(form.link.token).toBe(derivedToken)
  const expectedDigest = createHmac('sha256', tokenHashSecret)
    .update(`link\0${derivedToken}`)
    .digest('hex')
  expect(lookup).toMatchObject({
    entryType: 'link-lookup',
    scopeKey: `LINK#${expectedDigest}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
  })
  expect(JSON.stringify(lookup)).not.toContain(derivedToken)
})

test('publishes an immutable version snapshot and protects the form revision with CAS', async () => {
  const current = createStoredForm({ status: 'draft', currentPublishedVersion: undefined, publishedVersions: [] })
  const commands: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    commands.push(command)
    if (command.input.Key) return { Item: current }
    return {}
  }))

  const published = await client.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
  )
  expect(published).toMatchObject({
    status: 'published',
    revision: 2,
    currentPublishedVersion: 1,
    publishedVersions: [1],
  })
  const transactionCommand = commands.find((command) => Array.isArray(command.input.TransactItems))
  const transaction = transactionCommand?.input.TransactItems as Array<{
    Put?: {
      Item?: Record<string, unknown>
      ConditionExpression?: string
      ExpressionAttributeValues?: Record<string, unknown>
    }
  }>
  expect(transaction[0]?.Put?.Item).toMatchObject({
    entryType: 'form-version',
    recordKey: 'FORM_VERSION#form-1#VERSION#000001',
    version: 1,
    snapshot: draft,
    createdBy: 'admin@example.com',
  })
  expect(transaction[0]?.Put?.ConditionExpression).toContain('attribute_not_exists')
  expect(transaction[1]?.Put?.ConditionExpression).toContain('revision = :expectedRevision')
  expect(transaction[1]?.Put?.ExpressionAttributeValues).toMatchObject({ ':expectedRevision': 1 })

  const conflictingClient = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: current }
    throw Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    })
  }))
  await expect(conflictingClient.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
  )).rejects.toMatchObject({ code: 'RequestRevisionConflict', status: 409 })
})

test('includes caller-owned configuration guards in the publish transaction', async () => {
  const current = createStoredForm({ status: 'draft', currentPublishedVersion: undefined, publishedVersions: [] })
  const commands: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    commands.push(command)
    if (command.input.Key) return { Item: current }
    return {}
  }))
  const guard = {
    ConditionCheck: {
      TableName: 'mukuroji-work-item-configuration-local',
      Key: { scopeKey: 'workspace-1', recordKey: 'CONFIG' },
      ConditionExpression: 'attribute_exists(scopeKey)',
    },
  }

  await client.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
    [guard],
  )

  const transactionCommand = commands.find((command) => Array.isArray(command.input.TransactItems))
  const transaction = transactionCommand?.input.TransactItems as Array<Record<string, unknown>>
  expect(transaction.at(-1)).toEqual(guard)
})

test('rejects a publish transaction that cannot fit its configuration guards', async () => {
  const commands: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    commands.push(command)
    return {}
  }))
  const guards = Array.from({ length: 98 }, (_, index) => ({
    ConditionCheck: {
      TableName: 'mukuroji-work-item-configuration-local',
      Key: { scopeKey: `guard-${index}`, recordKey: 'CONFIG' },
      ConditionExpression: 'attribute_exists(scopeKey)',
    },
  }))

  await expect(client.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
    guards,
  )).rejects.toMatchObject({ code: 'RequestFormTransactionTooLarge', status: 413 })
  expect(commands).toHaveLength(0)
})

test('lists only form root rows after publishing an immutable version', async () => {
  let root = createStoredForm({
    status: 'draft',
    currentPublishedVersion: undefined,
    publishedVersions: [],
  })
  let versionRow: Record<string, unknown> | undefined
  let queryPrefix: unknown
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { recordKey?: string } | undefined
    if (key?.recordKey === 'FORM_ROOT#form-1') return { Item: root }
    if (key?.recordKey?.startsWith('FORM_VERSION#') && versionRow) {
      return { Item: versionRow }
    }
    const transaction = command.input.TransactItems as Array<{
      Put?: { Item?: Record<string, unknown> }
    }> | undefined
    if (transaction) {
      versionRow = transaction[0]?.Put?.Item
      root = transaction[1]?.Put?.Item as typeof root
      return {}
    }
    if (command.input.KeyConditionExpression) {
      const values = command.input.ExpressionAttributeValues as Record<string, unknown>
      queryPrefix = values[':prefix']
      return {
        Items: [root, versionRow].filter((item) => (
          item && typeof item.recordKey === 'string' && item.recordKey.startsWith(String(queryPrefix))
        )),
      }
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  await client.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
  )
  const result = await client.listForms('workspace-1')

  expect(queryPrefix).toBe('FORM_ROOT#')
  expect(versionRow?.recordKey).toBe('FORM_VERSION#form-1#VERSION#000001')
  expect(result.forms).toHaveLength(1)
  expect(result.forms[0]).toMatchObject({
    id: 'form-1',
    status: 'published',
    currentPublishedVersion: 1,
  })
  await expect(client.listCurrentPublishedFormVersions('workspace-1')).resolves.toEqual([{
    schemaVersion: 1,
    formId: 'form-1',
    version: 1,
    snapshot: draft,
    createdBy: 'admin@example.com',
    createdAt: now.toISOString(),
  }])
})

test('rejects invalid form status and masks non-conditional store failures', async () => {
  const current = createStoredForm({ status: 'draft' })
  const invalidStatusClient = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: current }
    return {}
  }))
  await expect(invalidStatusClient.updateForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1, status: 'published' } as never,
  )).rejects.toMatchObject({ code: 'InvalidRequestIntakeInput', status: 400 })

  const unavailableClient = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: current }
    throw Object.assign(new Error('sensitive upstream detail'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ProvisionedThroughputExceeded' }],
      $metadata: { httpStatusCode: 400 },
    })
  }))
  await expect(unavailableClient.publishForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1 },
  )).rejects.toMatchObject({
    code: 'RequestIntakeUnavailable',
    message: 'Request intake storage is unavailable.',
    status: 503,
  })
})

test('forces link rotation when restoring an archived form and never revives its old token', async () => {
  let root = createStoredForm({
    status: 'archived',
    link: {
      linkId: 'link-archived',
      accessMode: 'public',
      revokedAt: '2026-07-16T08:30:00.000Z',
    },
  })
  const deriveToken = (linkId: string) => createHmac('sha256', tokenHashSecret)
    .update(`link-value\0workspace-1\0form-1\0${linkId}`)
    .digest('hex')
  const digestToken = (token: string) => createHmac('sha256', tokenHashSecret)
    .update(`link\0${token}`)
    .digest('hex')
  const oldToken = deriveToken('link-archived')
  const lookups = new Map<string, Record<string, unknown>>([
    [`LINK#${digestToken(oldToken)}`, {
      entryType: 'link-lookup',
      scopeKey: `LINK#${digestToken(oldToken)}`,
      recordKey: 'LOOKUP',
      workspaceId: 'workspace-1',
      formId: 'form-1',
      linkId: 'link-archived',
      accessMode: 'public',
      revokedAt: '2026-07-16T08:30:00.000Z',
    }],
  ])
  let transaction: Array<{
    Put?: { Item?: Record<string, unknown> }
    Update?: {
      Key?: { scopeKey?: string; recordKey?: string }
      ExpressionAttributeValues?: Record<string, unknown>
    }
  }> = []
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.recordKey === 'FORM_ROOT#form-1') return { Item: root }
    if (key?.scopeKey?.startsWith('LINK#')) return { Item: lookups.get(key.scopeKey) }
    if (Array.isArray(command.input.TransactItems)) {
      transaction = command.input.TransactItems as typeof transaction
      root = transaction[0]!.Put!.Item as typeof root
      const nextLookup = transaction[1]!.Put!.Item!
      lookups.set(String(nextLookup.scopeKey), nextLookup)
      const revoked = transaction[2]!.Update!
      const revokedLookup = lookups.get(revoked.Key!.scopeKey!)!
      revokedLookup.revokedAt = revoked.ExpressionAttributeValues![':revokedAt']
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const restored = await client.updateForm(
    'workspace-1',
    'form-1',
    { id: 'admin@example.com' },
    { expectedRevision: 1, status: 'draft' },
  )
  expect(restored.link.linkId).not.toBe('link-archived')
  expect(restored.link.token).not.toBe(oldToken)
  expect(transaction).toHaveLength(3)
  expect(transaction[2]?.Update?.Key).toEqual({
    scopeKey: `LINK#${digestToken(oldToken)}`,
    recordKey: 'LOOKUP',
  })

  root = { ...root, status: 'published' }
  await expect(client.resolveLink(oldToken)).rejects.toMatchObject({
    code: 'RequestFormUnavailable',
  })
  await expect(client.resolveLink(restored.link.token)).resolves.toMatchObject({
    workspaceId: 'workspace-1',
    formId: 'form-1',
  })
})

test('returns an allowlisted public DTO without routing or storage keys', async () => {
  const form = createStoredForm()
  const version = createStoredVersion()
  const writes: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { recordKey?: string } | undefined
    if (key?.recordKey === 'FORM_ROOT#form-1') return { Item: form }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    writes.push(command)
    return {}
  }), { token: () => sessionToken })

  const publicForm = await client.getPublicForm(resolution, { clientKey: 'client-1' })
  expect(publicForm).toEqual({
    schemaVersion: 1,
    formId: 'form-1',
    version: 1,
    accessMode: 'public',
    definition,
    submissionSession: {
      token: sessionToken,
      minimumSubmitAt: '2026-07-16T09:00:01.000Z',
      expiresAt: '2026-07-16T09:15:00.000Z',
    },
  })
  const publicJson = JSON.stringify(publicForm)
  expect(publicJson).not.toContain('routing')
  expect(publicJson).not.toContain('team-core')
  expect(publicJson).not.toContain('triage@example.com')
  expect(publicJson).not.toContain('scopeKey')
  const sessionWrite = writes.flatMap((command) => {
    const items = command.input.TransactItems
    return Array.isArray(items) ? items : []
  }).find((item) => {
    if (!item || typeof item !== 'object' || !('Put' in item)) return false
    const put = item.Put
    return put && typeof put === 'object' && 'Item' in put &&
      put.Item && typeof put.Item === 'object' &&
      'entryType' in put.Item && put.Item.entryType === 'submission-session'
  })
  expect(sessionWrite).toMatchObject({ Put: { Item: {
    entryType: 'submission-session',
    formVersion: 1,
  } } })
})

test('serializes public writes with tenant closure and rejects unavailable tenants', async () => {
  const form = createStoredForm()
  const version = createStoredVersion()
  const transactions: FakeCommand[] = []
  const tenantCondition = {
    ConditionCheck: {
      TableName: 'tenant-administration-table',
      Key: { workspaceId: 'workspace-1', recordKey: 'PROFILE' },
      ConditionExpression: '#lifecycleStatus = :active',
    },
  }
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key
    const recordKey = key && typeof key === 'object' && 'recordKey' in key
      ? key.recordKey
      : undefined
    if (recordKey === 'FORM_ROOT#form-1') return { Item: form }
    if (typeof recordKey === 'string' && recordKey.includes('#VERSION#')) {
      return { Item: version }
    }
    if (command.input.TransactItems) {
      transactions.push(command)
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }), {
    tenantAvailability: {
      createActiveWriteCondition: () => tenantCondition,
      async isActive() {
        return true
      },
    },
    token: () => sessionToken,
  })

  await expect(client.getPublicForm(
    resolution,
    { clientKey: 'client-1' },
  )).resolves.toMatchObject({ formId: 'form-1' })
  expect(transactions).toHaveLength(2)
  for (const transaction of transactions) {
    expect(transaction.input.TransactItems).toContainEqual(tenantCondition)
  }

  const unavailable = createClient(createDocumentClient(() => {
    throw new Error('Storage must not be touched for an unavailable tenant.')
  }), {
    tenantAvailability: {
      async isActive() {
        return false
      },
    },
  })
  await expect(unavailable.getPublicForm(
    resolution,
    { clientKey: 'client-1' },
  )).rejects.toMatchObject({
    code: 'RequestFormUnavailable',
    status: 404,
  })
})

test('atomically enforces client and link-global rate limits with isolated namespaces', async () => {
  const rateCounters = new Map<string, number>()
  const rateCommands: FakeCommand[] = []
  const form = createStoredForm()
  const version = createStoredVersion()
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { recordKey?: string } | undefined
    if (key?.recordKey === 'FORM_ROOT#form-1') return { Item: form }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    const transactionItems = command.input.TransactItems
    if (
      Array.isArray(transactionItems) &&
      transactionItems.some((item) => JSON.stringify(item).includes('submission-session'))
    ) {
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }, { rateCounters, rateCommands }), { rateLimitPerHour: 1 })
  const firstContext = { clientKey: 'link-global' }
  const firstClientKey = createExpectedRateScopeKey(
    resolution.tokenDigest,
    'form',
    'client',
    firstContext.clientKey,
  )
  const globalKey = createExpectedRateScopeKey(
    resolution.tokenDigest,
    'form',
    'link-global',
    'link-global',
  )

  expect(firstClientKey).not.toBe(globalKey)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await expect(client.getPublicForm(resolution, firstContext)).resolves.toMatchObject({
      formId: 'form-1',
    })
  }
  await expect(client.getPublicForm(resolution, firstContext)).rejects.toMatchObject({
    status: 429,
    code: 'RequestRateLimited',
  })
  expect(rateCounters.get(firstClientKey)).toBe(5)
  expect(rateCounters.get(globalKey)).toBe(5)

  for (let attempt = 0; attempt < 95; attempt += 1) {
    await client.getPublicForm(resolution, { clientKey: `rotating-client-${attempt}` })
  }
  const blockedClientKey = createExpectedRateScopeKey(
    resolution.tokenDigest,
    'form',
    'client',
    'new-client-after-global-limit',
  )
  await expect(client.getPublicForm(
    resolution,
    { clientKey: 'new-client-after-global-limit' },
  )).rejects.toMatchObject({ status: 429, code: 'RequestRateLimited' })
  expect(rateCounters.get(globalKey)).toBe(100)
  expect(rateCounters.has(blockedClientKey)).toBe(false)
  expect(rateCommands[0]?.input.TransactItems).toHaveLength(2)
  expect(JSON.stringify(rateCommands[0]?.input)).not.toContain(firstContext.clientKey)
})

test('rejects an invalid attachment session without consuming rate-limit quota', async () => {
  const rateCounters = new Map<string, number>()
  const rateCommands: FakeCommand[] = []
  const client = createClient(createDocumentClient(() => ({}), { rateCounters, rateCommands }))

  await expect(client.createAttachmentUpload(resolution, {
    sessionToken,
    fieldId: 'files',
    fileName: 'evidence.pdf',
    contentType: 'application/pdf',
    sizeBytes: 500,
  }, { clientKey: '203.0.113.10' })).rejects.toMatchObject({
    status: 409,
    code: 'RequestSessionUnavailable',
  })
  expect(rateCounters.size).toBe(0)
  expect(rateCommands).toEqual([])
})

test('masks non-conditional rate-limit transaction failures', async () => {
  const rateFailure = Object.assign(new Error('sensitive rate store failure'), {
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ProvisionedThroughputExceeded' }],
  })
  const client = createClient(createDocumentClient(() => ({}), { rateFailure }))

  await expect(client.getPublicForm(
    resolution,
    { clientKey: '203.0.113.10' },
  )).rejects.toMatchObject({
    status: 503,
    code: 'RequestIntakeUnavailable',
    message: 'Request intake storage is unavailable.',
  })
})

test('claims an attachment after submission session renewal without persisting the raw claim', async () => {
  const oldSessionToken = 'O'.repeat(43)
  const renewedSessionToken = 'N'.repeat(43)
  const claimToken = 'C'.repeat(43)
  const attachmentDraft = cloneDraft()
  attachmentDraft.definition.sections[0]!.fields.push({
    id: 'files',
    type: 'attachment',
    label: { ja: '添付', en: 'Attachments' },
  })
  attachmentDraft.definition.attachments = {
    enabled: true,
    maxFiles: 2,
    maxSizeBytes: 1_000,
    allowedMediaTypes: ['application/pdf'],
  }
  const version = createStoredVersion(1, attachmentDraft)
  const createSession = (token: string) => ({
    entryType: 'submission-session',
    scopeKey: `SESSION#${createHmac('sha256', tokenHashSecret).update(`session\0${token}`).digest('hex')}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: Math.floor(Date.parse('2026-07-16T09:15:00.000Z') / 1_000),
  })
  const oldSession = createSession(oldSessionToken)
  const renewedSession = createSession(renewedSessionToken)
  let storedUpload: Record<string, unknown> | undefined
  let transaction: Array<{
    Put?: {
      ConditionExpression?: string
      Item?: Record<string, unknown>
    }
    Update?: { ExpressionAttributeValues?: Record<string, unknown> }
  }> | undefined
  const generatedTokens = [claimToken, threadToken]
  const client = createClient(createDocumentClient((command) => {
    if (command.input.TransactItems) {
      transaction = command.input.TransactItems as typeof transaction
      const attachmentPut = transaction?.find(({ Put }) =>
        Put?.Item?.entryType === 'attachment-upload'
      )?.Put?.Item
      if (attachmentPut) storedUpload = attachmentPut
      return {}
    }
    if (command.input.ReturnValues === 'UPDATED_NEW') {
      return { Attributes: { count: 1 } }
    }
    const item = command.input.Item as Record<string, unknown> | undefined
    if (item?.entryType === 'attachment-upload') {
      storedUpload = item
      return {}
    }
    if (command.input.UpdateExpression) return {}
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === oldSession.scopeKey) return { Item: oldSession }
    if (key?.scopeKey === renewedSession.scopeKey) return { Item: renewedSession }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    if (key?.recordKey?.startsWith('UPLOAD#')) return { Item: storedUpload }
    if (key?.scopeKey?.startsWith('DUPLICATE#')) return {}
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }), {
    token: () => generatedTokens.shift() ?? threadToken,
  })

  const upload = await client.createAttachmentUpload(resolution, {
    sessionToken: oldSessionToken,
    fieldId: 'files',
    fileName: 'evidence.pdf',
    contentType: 'application/pdf',
    sizeBytes: 500,
  }, { clientKey: 'client-1' })
  expect(upload.claimToken).toBe(claimToken)
  expect(storedUpload).toMatchObject({
    attachmentId: upload.attachmentId,
    sessionDigest: oldSession.scopeKey.slice('SESSION#'.length),
    claimDigest: createHmac('sha256', tokenHashSecret)
      .update(`attachment-claim\0${claimToken}`)
      .digest('hex'),
  })
  expect(JSON.stringify(storedUpload)).not.toContain(claimToken)

  const answers = {
    category: 'general',
    title: 'Alpha request',
    estimate: 10,
    email: 'requester@example.com',
    files: [upload.attachmentId],
  }
  await expect(client.submit(resolution, {
    sessionToken: renewedSessionToken,
    locale: 'ja',
    answers,
    attachmentClaims: { [upload.attachmentId]: 'X'.repeat(43) },
    consentAccepted: true,
  }, { clientKey: 'client-1' })).rejects.toMatchObject({
    status: 400,
    code: 'InvalidRequestIntakeInput',
  })

  await expect(client.submit(resolution, {
    sessionToken: renewedSessionToken,
    locale: 'ja',
    answers,
    attachmentClaims: { [upload.attachmentId]: claimToken },
    consentAccepted: true,
  }, { clientKey: 'client-1' })).resolves.toMatchObject({
    confirmationMessage: '受け付けました。',
  })
  expect(transaction?.[0]?.Put?.Item).toMatchObject({
    answers: { files: [upload.attachmentId] },
  })
  expect(JSON.stringify(transaction)).not.toContain(claimToken)
  expect(transaction?.find(({ Update }) => Update?.ExpressionAttributeValues?.[':claimDigest'])
    ?.Update?.ExpressionAttributeValues).toMatchObject({
    ':claimDigest': storedUpload?.claimDigest,
  })
  expect(transaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'submission-event'
  )?.Put?.Item).toMatchObject({
    entryType: 'submission-event',
    type: 'submitted',
  })
  const submissionItem = transaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'submission'
  )?.Put?.Item
  const submissionId = typeof submissionItem?.id === 'string'
    ? submissionItem.id
    : 'invalid-submission-id'
  expect(transaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'triage-entry'
  )?.Put).toMatchObject({
    ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
    Item: {
      entryType: 'triage-entry',
      recordKey: `TRIAGE#triage_${submissionId}`,
      entry: {
        id: `triage_${submissionId}`,
        source: {
          kind: 'form',
          sourceId: submissionId,
          submissionId,
        },
        state: 'pending',
        teamId: 'team-core',
      },
    },
  })
  expect(transaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'triage-source-claim'
  )?.Put).toMatchObject({
    ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
    Item: {
      entryId: `triage_${submissionId}`,
      entryType: 'triage-source-claim',
      inputFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
      recordKey: 'LOOKUP',
      sourceId: submissionId,
      sourceKind: 'form',
    },
  })
  expect(transaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'triage-entry-event'
  )?.Put).toMatchObject({
    ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
    Item: {
      entryId: `triage_${submissionId}`,
      entryType: 'triage-entry-event',
      event: {
        id: `triage-created-${submissionId}`,
        type: 'created',
      },
      recordKey: expect.stringMatching(
        new RegExp(`^TRIAGE_EVENT#triage_${submissionId}#`, 'u'),
      ),
    },
  })
})

test('re-evaluates Form Triage admission after a rotation cursor race and commits it atomically', async () => {
  const sessionDigest = createHmac('sha256', tokenHashSecret)
    .update(`session\0${sessionToken}`)
    .digest('hex')
  const session = {
    entryType: 'submission-session',
    scopeKey: `SESSION#${sessionDigest}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: Math.floor(Date.parse('2026-07-16T09:15:00.000Z') / 1_000),
  }
  const version = createStoredVersion()
  const transactionAttempts: FakeCommand[] = []
  let admissionAttempt = 0
  const client = createClient(createDocumentClient((command) => {
    if (command.input.UpdateExpression) return {}
    const key = command.input.Key
    if (key && typeof key === 'object') {
      const scopeKey = Reflect.get(key, 'scopeKey')
      const recordKey = Reflect.get(key, 'recordKey')
      if (scopeKey === session.scopeKey) return { Item: session }
      if (typeof recordKey === 'string' && recordKey.includes('#VERSION#')) {
        return { Item: version }
      }
      if (typeof scopeKey === 'string' && scopeKey.startsWith('DUPLICATE#')) return {}
    }
    const items = command.input.TransactItems
    if (Array.isArray(items)) {
      transactionAttempts.push(command)
      if (transactionAttempts.length === 1) {
        throw Object.assign(new Error('rotation cursor changed'), {
          name: 'TransactionCanceledException',
          CancellationReasons: items.map((_item, index) => ({
            Code: index === items.length - 1 ? 'ConditionalCheckFailed' : 'None',
          })),
        })
      }
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }), {
    token: () => threadToken,
    prepareFormTriageAdmission: async (entry) => {
      admissionAttempt += 1
      const ownerUserId = admissionAttempt === 1
        ? 'rotation-first@example.com'
        : 'rotation-second@example.com'
      return {
        entry: {
          ...entry,
          projectId: 'triage-project',
          ownerUserId,
          routing: {
            reason: 'Matched the current Form routing rule.',
            candidates: [{
              teamId: entry.teamId,
              projectId: 'triage-project',
              reason: 'Matched the current Form routing rule.',
              ruleId: 'form-rule',
              score: 1,
              permitted: true,
            }],
          },
          sla: {
            policyId: 'form-sla',
            dueAt: '2026-07-16T09:30:00.000Z',
            escalationDueAt: '2026-07-16T10:00:00.000Z',
          },
          retention: { expiresAt: '2026-08-15T09:00:00.000Z' },
        },
        transactItems: [{
          Put: {
            TableName: 'request-intake-table',
            Item: {
              entryType: 'triage-configuration',
              scopeKey: 'WORKSPACE#workspace-1',
              recordKey: 'TRIAGE_CONFIG#team-core',
              revision: admissionAttempt + 1,
            },
            ConditionExpression: '#revision = :expectedRevision',
            ExpressionAttributeNames: { '#revision': 'revision' },
            ExpressionAttributeValues: { ':expectedRevision': admissionAttempt },
          },
        }, {
          ConditionCheck: {
            TableName: 'project-directory-table',
            Key: {
              directoryId: 'workspace-1',
              entryKey: 'PROJECT#triage-project',
            },
            ConditionExpression: '#entryType = :project AND attribute_not_exists(#archivedAt)',
          },
        }, {
          ConditionCheck: {
            TableName: 'workspace-access-table',
            Key: {
              workspaceId: 'workspace-1',
              recordKey: `MEMBER#${ownerUserId}`,
            },
            ConditionExpression: '#status = :active AND #version = :version',
          },
        }],
        retryableConflictItemIndexes: [0, 1, 2],
      }
    },
  })

  await expect(client.submit(resolution, {
    sessionToken,
    locale: 'ja',
    answers: {
      category: 'general',
      title: 'Alpha request',
      estimate: 10,
      email: 'requester@example.com',
    },
    consentAccepted: true,
  }, { clientKey: 'client-1' })).resolves.toMatchObject({
    confirmationMessage: '受け付けました。',
  })

  expect(admissionAttempt).toBe(2)
  expect(transactionAttempts).toHaveLength(2)
  const committedItems = transactionAttempts[1]?.input.TransactItems
  expect(Array.isArray(committedItems)).toBe(true)
  if (!Array.isArray(committedItems)) throw new Error('Expected a committed transaction.')
  const triageEntryPut = committedItems.find((item) =>
    item && typeof item === 'object' &&
    Reflect.get(Reflect.get(item, 'Put') ?? {}, 'Item') &&
    Reflect.get(Reflect.get(Reflect.get(item, 'Put'), 'Item'), 'entryType') === 'triage-entry'
  )
  expect(Reflect.get(Reflect.get(triageEntryPut, 'Put'), 'Item')).toMatchObject({
    entry: {
      projectId: 'triage-project',
      ownerUserId: 'rotation-second@example.com',
      routing: { candidates: [{ ruleId: 'form-rule' }] },
      sla: {
        policyId: 'form-sla',
        dueAt: '2026-07-16T09:30:00.000Z',
        escalationDueAt: '2026-07-16T10:00:00.000Z',
      },
      retention: { expiresAt: '2026-08-15T09:00:00.000Z' },
    },
  })
  const configurationItem = committedItems.find((item) =>
    item && typeof item === 'object' &&
    Reflect.get(Reflect.get(item, 'Put') ?? {}, 'Item') &&
    Reflect.get(Reflect.get(Reflect.get(item, 'Put'), 'Item'), 'entryType') ===
      'triage-configuration'
  )
  expect(configurationItem).toMatchObject({
    Put: {
      Item: { entryType: 'triage-configuration', revision: 3 },
      ConditionExpression: '#revision = :expectedRevision',
      ExpressionAttributeValues: { ':expectedRevision': 2 },
    },
  })
  expect(committedItems.slice(-2)).toEqual([
    expect.objectContaining({
      ConditionCheck: expect.objectContaining({ TableName: 'project-directory-table' }),
    }),
    expect.objectContaining({
      ConditionCheck: expect.objectContaining({ TableName: 'workspace-access-table' }),
    }),
  ])
})

test('rate limits an unused submission session and hashes the external client key', async () => {
  const rateCounters = new Map<string, number>()
  const rateCommands: FakeCommand[] = []
  const session = {
    entryType: 'submission-session',
    scopeKey: `SESSION#${createHmac('sha256', tokenHashSecret).update(`session\0${sessionToken}`).digest('hex')}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: 1_784_193_300,
  }
  const version = createStoredVersion()
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === session.scopeKey) return { Item: session }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }, { rateCounters, rateCommands }), { rateLimitPerHour: 1 })
  const context = { clientKey: '203.0.113.10' }

  await expect(client.submit(
    resolution,
    { sessionToken, locale: 'ja', answers: {}, consentAccepted: true },
    context,
  )).rejects.toMatchObject({ status: 400, code: 'InvalidRequestIntakeInput' })
  await expect(client.submit(
    resolution,
    { sessionToken, locale: 'ja', answers: {}, consentAccepted: true },
    context,
  )).rejects.toMatchObject({ status: 429, code: 'RequestRateLimited' })
  const clientKey = createExpectedRateScopeKey(
    resolution.tokenDigest,
    'submit',
    'client',
    context.clientKey,
  )
  const globalKey = createExpectedRateScopeKey(
    resolution.tokenDigest,
    'submit',
    'link-global',
    'link-global',
  )
  expect(rateCounters.get(clientKey)).toBe(1)
  expect(rateCounters.get(globalKey)).toBe(1)
  expect(rateCommands).toHaveLength(2)
  expect(JSON.stringify(rateCommands)).not.toContain(context.clientKey)
})

test('fixes submission history to the session version and replays only an identical payload', async () => {
  const sessionDigest = createHmac('sha256', tokenHashSecret)
    .update(`session\0${sessionToken}`)
    .digest('hex')
  const session: Record<string, unknown> = {
    entryType: 'submission-session',
    scopeKey: `SESSION#${sessionDigest}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: Math.floor(Date.parse('2026-07-16T09:15:00.000Z') / 1_000),
  }
  const version = createStoredVersion()
  let submissionItem: Record<string, unknown> | undefined
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === session.scopeKey) return { Item: session }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    if (key?.recordKey?.startsWith('SUBMISSION#')) return { Item: submissionItem }
    if (key?.scopeKey?.startsWith('DUPLICATE#')) return {}
    const transactItems = command.input.TransactItems as Array<{
      Put?: { Item?: Record<string, unknown> }
      Update?: { ExpressionAttributeValues?: Record<string, unknown> }
    }> | undefined
    if (transactItems) {
      submissionItem = transactItems[0]?.Put?.Item
      const values = transactItems[1]?.Update?.ExpressionAttributeValues ?? {}
      session.usedAt = values[':usedAt']
      session.inputFingerprint = values[':fingerprint']
      session.receipt = values[':receipt']
      expect(transactItems.find(({ Put }) =>
        Put?.Item?.entryType === 'submission-event'
      )?.Put?.Item).toMatchObject({
        entryType: 'submission-event',
        type: 'submitted',
      })
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }), { token: () => threadToken })
  const input = {
    sessionToken,
    locale: 'ja',
    answers: {
      category: 'general',
      title: 'Alpha request',
      estimate: 10,
      email: 'requester@example.com',
    },
    consentAccepted: true,
  } satisfies SubmitRequestInput

  await expect(client.submit(
    resolution,
    { ...input, consentAccepted: false },
    { clientKey: 'client-1' },
  )).rejects.toThrow('Consent is required')

  const first = await client.submit(resolution, input, { clientKey: 'client-1' })
  const replay = await client.submit(resolution, input, { clientKey: 'client-1' })
  expect(replay).toEqual(first)
  for (let replayAttempt = 0; replayAttempt < 4; replayAttempt += 1) {
    await expect(client.submit(resolution, input, { clientKey: 'client-1' })).resolves.toEqual(first)
  }
  await expect(client.submit(
    resolution,
    input,
    { clientKey: 'client-1' },
  )).rejects.toMatchObject({ status: 429, code: 'RequestRateLimited' })
  expect(submissionItem).toMatchObject({
    formVersion: 1,
    formSnapshot: { version: 1, snapshot: draft },
    routingTarget: routing.defaultTarget,
    workItemMapping: routing.mapping,
  })
  expect(JSON.stringify(submissionItem?.formSnapshot)).not.toContain('scopeKey')
  expect(JSON.stringify(submissionItem?.formSnapshot)).not.toContain('recordKey')
  expect(JSON.stringify(submissionItem?.formSnapshot)).not.toContain('entryType')
  await expect(client.submit(
    resolution,
    {
      ...input,
      answers: { ...input.answers, title: 'Another request' },
    },
    { clientKey: 'client-1' },
  )).rejects.toMatchObject({ status: 409, code: 'RequestSessionConsumed' })
})

test('fills a filtered queue page across evaluated chunks and resumes after the last returned match', async () => {
  const createQueueSubmission = (id: string, minute: string) => createStoredSubmission({
    id,
    recordKey: `SUBMISSION#${id}`,
    queueRecordKey: `2026-07-16T08:${minute}:00.000Z#${id}`,
    events: [{
      id: `projection-${id}`,
      type: 'assigned',
      actorId: 'projection@example.com',
      summary: 'Bounded root projection.',
      createdAt: `2026-07-16T08:${minute}:30.000Z`,
    }],
  })
  const first = createQueueSubmission('req-1', '59')
  const second = createQueueSubmission('req-2', '58')
  const third = createQueueSubmission('req-3', '57')
  const queueLimits: unknown[] = []
  let eventQueryCount = 0
  const pageA = { scopeKey: 'page-a', recordKey: 'page-a', queueKey: 'page-a', queueRecordKey: 'page-a' }
  const pageB = { scopeKey: 'page-b', recordKey: 'page-b', queueKey: 'page-b', queueRecordKey: 'page-b' }
  const client = createClient(createDocumentClient((command) => {
    if (command.input.IndexName === 'RequestQueueIndex') {
      queueLimits.push(command.input.Limit)
      const start = command.input.ExclusiveStartKey as Record<string, unknown> | undefined
      if (!start) return { Items: [], LastEvaluatedKey: pageA }
      if (start.scopeKey === 'page-a') return { Items: [first], LastEvaluatedKey: pageB }
      if (start.scopeKey === 'page-b') {
        return { Items: [second, third], LastEvaluatedKey: { scopeKey: 'page-c' } }
      }
      if (start.scopeKey === second.scopeKey && start.recordKey === second.recordKey) {
        return { Items: [third] }
      }
    }
    const values = command.input.ExpressionAttributeValues as Record<string, unknown> | undefined
    const prefix = values?.[':prefix']
    if (typeof prefix === 'string' && prefix.startsWith('SUBMISSION_EVENT#')) {
      eventQueryCount += 1
      return { Items: [] }
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const page = await client.listSubmissions('workspace-1', { status: 'received', limit: 2 })
  expect(page.submissions.map(({ id }) => id)).toEqual(['req-1', 'req-2'])
  expect(page.submissions[0]?.events).toEqual(first.events)
  expect(queueLimits).toEqual([100, 100, 100])
  const cursor = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as {
    key: Record<string, unknown>
  }
  expect(cursor.key).toEqual({
    scopeKey: second.scopeKey,
    recordKey: second.recordKey,
    queueKey: second.queueKey,
    queueRecordKey: second.queueRecordKey,
  })

  const finalPage = await client.listSubmissions('workspace-1', {
    status: 'received',
    limit: 2,
    cursor: page.nextCursor,
  })
  expect(finalPage.submissions.map(({ id }) => id)).toEqual(['req-3'])
  expect(finalPage.nextCursor).toBeUndefined()
  expect(eventQueryCount).toBe(0)
})

test('fails closed when filtered queue pagination repeats an evaluated cursor', async () => {
  const repeatedCursor = {
    scopeKey: 'repeated',
    recordKey: 'repeated',
    queueKey: 'repeated',
    queueRecordKey: 'repeated',
  }
  const client = createClient(createDocumentClient((command) => {
    if (command.input.IndexName === 'RequestQueueIndex') {
      return { Items: [], LastEvaluatedKey: repeatedCursor }
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  await expect(client.listSubmissions('workspace-1', {
    status: 'received',
    limit: 1,
  })).rejects.toMatchObject({ status: 503, code: 'RequestIntakeUnavailable' })
})

test('restores complete append-only event history in submission detail across event pages', async () => {
  const stored = createStoredSubmission({
    attachmentFinalizedAt: '2026-07-16T08:31:00.000Z',
    events: [{
      id: 'projection-only',
      type: 'rejected',
      actorId: 'projection@example.com',
      summary: 'Bounded projection.',
      createdAt: '2026-07-16T08:35:00.000Z',
    }],
  })
  const firstEvent = {
    entryType: 'submission-event',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: 'SUBMISSION_EVENT#req-1#2026-07-16T08:30:00.000Z#event-submitted',
    submissionId: 'req-1',
    id: 'event-submitted',
    type: 'submitted',
    actorId: 'requester',
    summary: 'Request was submitted.',
    createdAt: '2026-07-16T08:30:00.000Z',
  }
  const secondEvent = {
    entryType: 'submission-event',
    scopeKey: 'WORKSPACE#workspace-1',
    recordKey: 'SUBMISSION_EVENT#req-1#2026-07-16T08:35:00.000Z#event-assigned',
    submissionId: 'req-1',
    id: 'event-assigned',
    type: 'assigned',
    actorId: 'manager@example.com',
    summary: 'Request was assigned for triage.',
    createdAt: '2026-07-16T08:35:00.000Z',
  }
  let eventPage = 0
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { recordKey?: string } | undefined
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    if (command.input.KeyConditionExpression) {
      eventPage += 1
      return eventPage === 1
        ? { Items: [firstEvent], LastEvaluatedKey: { scopeKey: 'event-page-2' } }
        : { Items: [secondEvent] }
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const detail = await client.getSubmission('workspace-1', 'req-1')
  expect(detail.events.map(({ id }) => id)).toEqual(['event-submitted', 'event-assigned'])
  expect(eventPage).toBe(2)
  expect(JSON.stringify(detail.events)).not.toContain('scopeKey')
})

test('projects a submission for Team intake readers without the form routing configuration', async () => {
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { recordKey?: string } | undefined
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: createStoredSubmission() }
    if (command.input.KeyConditionExpression) return { Items: [] }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const submission = await client.getSubmission('workspace-1', 'req-1')

  const view = projectTriageFormSubmission(submission)

  expect(view.id).toBe('req-1')
  expect(view.formDefaultLocale).toBe(submission.formSnapshot.snapshot.definition.defaultLocale)
  expect(view.answers.map(({ fieldId }) => fieldId)).toEqual(
    submission.formSnapshot.snapshot.definition.sections
      .flatMap((section) => section.fields)
      .map((field) => field.id)
      .filter((fieldId) => submission.answers[fieldId] !== undefined),
  )
  expect(view.answers.length).toBeGreaterThan(0)
  expect(Object.keys(view).sort()).toEqual(expect.arrayContaining(['answers', 'attachments', 'customFieldValues', 'formDefaultLocale', 'id', 'messages']))
  expect(view.workItemTypeId).toBe(submission.routingTarget.workItemTypeId)
  expect(view.workflowStatusId).toBe(submission.routingTarget.workflowStatusId)
  expect(JSON.stringify(view)).not.toContain('routing')
})

test('applies explicit triage transitions and rejects mutation after a terminal state', async () => {
  let stored = createStoredSubmission()
  const historicalEvent: RequestSubmission['events'][number] = {
    id: 'event-0',
    type: 'requester-replied',
    actorId: 'requester',
    summary: 'Older event omitted from the root projection.',
    createdAt: '2026-07-16T08:00:00.000Z',
  }
  const eventRows: Record<string, unknown>[] = [
    createStoredSubmissionEventRow(stored.id, historicalEvent),
    ...stored.events.map((event) => createStoredSubmissionEventRow(stored.id, event)),
  ]
  const puts: Record<string, unknown>[] = []
  const eventPuts: Record<string, unknown>[] = []
  let eventQueryCount = 0
  const client = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: stored }
    if (command.input.KeyConditionExpression) {
      eventQueryCount += 1
      return { Items: eventRows }
    }
    const items = command.input.TransactItems as Array<{
      Put?: { Item?: Record<string, unknown> }
    }> | undefined
    if (items) {
      stored = items[0]!.Put!.Item as RequestSubmission & Record<string, unknown>
      puts.push(stored)
      eventPuts.push(items[1]!.Put!.Item!)
      eventRows.push(items[1]!.Put!.Item!)
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const assigned = await client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'assign', expectedRevision: 1, assigneeUserId: 'TRIAGER@example.com' },
  )
  expect(assigned).toMatchObject({
    status: 'triaging',
    revision: 2,
    triageAssigneeUserId: 'triager@example.com',
  })
  expect(assigned.events).toHaveLength(3)
  expect(assigned.events).toContainEqual(historicalEvent)
  expect(assigned.events).toContainEqual(expect.objectContaining({ type: 'assigned' }))

  const waiting = await client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'request-more-info', expectedRevision: 2, message: 'Please add an order number.' },
  )
  expect(waiting).toMatchObject({ status: 'needs-more-info', revision: 3 })
  expect(waiting.messages.at(-1)).toMatchObject({
    direction: 'internal',
    source: 'internal',
    body: 'Please add an order number.',
  })
  expect(waiting.events).toHaveLength(4)
  expect(waiting.events).toContainEqual(historicalEvent)
  expect(waiting.events).toContainEqual(expect.objectContaining({ type: 'more-info-requested' }))

  const rejected = await client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'reject', expectedRevision: 3, reason: 'Out of scope.' },
  )
  expect(rejected).toMatchObject({
    status: 'rejected',
    revision: 4,
    capabilities: {
      canAssign: false,
      canRequestMoreInfo: false,
      canReject: false,
      canMarkDuplicate: false,
      canConvert: false,
    },
  })
  expect(rejected.events).toHaveLength(5)
  expect(rejected.events).toContainEqual(historicalEvent)
  expect(rejected.events).toContainEqual(expect.objectContaining({
    type: 'rejected',
    summary: 'Request was rejected: Out of scope.',
  }))
  expect(eventPuts).toHaveLength(3)
  expect(eventPuts.at(-1)).toMatchObject({
    entryType: 'submission-event',
    submissionId: 'req-1',
    type: 'rejected',
    summary: 'Request was rejected: Out of scope.',
  })
  await expect(client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'assign', expectedRevision: 4, assigneeUserId: 'other@example.com' },
  )).rejects.toMatchObject({ status: 409, code: 'RequestSubmissionTerminal' })
  expect(puts).toHaveLength(3)
  expect(eventQueryCount).toBe(3)
})

test('does not commit a submission mutation when complete event history cannot be read', async () => {
  const createHistoryFailureStore = () => {
    let transactionCount = 0
    const client = createClient(createDocumentClient((command) => {
      if (command.input.Key) return { Item: createStoredSubmission() }
      if (command.input.KeyConditionExpression) {
        throw new Error('Event history is unavailable.')
      }
      if (command.input.TransactItems) {
        transactionCount += 1
        return {}
      }
      throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
    }))
    return {
      client,
      getTransactionCount: () => transactionCount,
    }
  }

  const actionStore = createHistoryFailureStore()
  await expect(actionStore.client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'assign', expectedRevision: 1, assigneeUserId: 'triager@example.com' },
  )).rejects.toThrow('Event history is unavailable.')
  expect(actionStore.getTransactionCount()).toBe(0)

  const conversionStore = createHistoryFailureStore()
  await expect(conversionStore.client.completeConversion(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    {
      expectedRevision: 1,
      workItem: { teamId: 'team-core', workItemId: 'wi-1' },
    },
  )).rejects.toThrow('Event history is unavailable.')
  expect(conversionStore.getTransactionCount()).toBe(0)
})

test('rejects an unknown triage discriminator instead of treating it as a duplicate', async () => {
  const client = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: createStoredSubmission() }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  await expect(client.applyAction(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    { action: 'unknown', expectedRevision: 1 } as never,
  )).rejects.toMatchObject({ code: 'InvalidRequestIntakeInput', status: 400 })
})

test('makes Work Item conversion completion idempotent for the same trace target', async () => {
  let stored = createStoredSubmission()
  const historicalEvent: RequestSubmission['events'][number] = {
    id: 'event-0',
    type: 'requester-replied',
    actorId: 'requester',
    summary: 'Older event omitted from the root projection.',
    createdAt: '2026-07-16T08:00:00.000Z',
  }
  const eventRows: Record<string, unknown>[] = [
    createStoredSubmissionEventRow(stored.id, historicalEvent),
    ...stored.events.map((event) => createStoredSubmissionEventRow(stored.id, event)),
  ]
  let putCount = 0
  let eventQueryCount = 0
  let eventPut: Record<string, unknown> | undefined
  const client = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: stored }
    if (command.input.KeyConditionExpression) {
      eventQueryCount += 1
      return { Items: eventRows }
    }
    const items = command.input.TransactItems as Array<{
      Put?: { Item?: Record<string, unknown> }
    }> | undefined
    if (items) {
      stored = items[0]!.Put!.Item as RequestSubmission & Record<string, unknown>
      eventPut = items[1]!.Put!.Item
      eventRows.push(eventPut!)
      putCount += 1
      return {}
    }
    return {}
  }))
  const projection = {
    expectedRevision: 1,
    workItem: { teamId: 'team-core', projectId: 'project-urgent', workItemId: 'wi-1' },
  }
  const converted = await client.completeConversion(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    projection,
  )
  const replay = await client.completeConversion(
    'workspace-1',
    'req-1',
    { id: 'manager@example.com' },
    projection,
  )
  expect(converted).toMatchObject({ status: 'converted', revision: 2, workItem: projection.workItem })
  expect(converted.events).toHaveLength(3)
  expect(converted.events).toContainEqual(historicalEvent)
  expect(converted.events).toContainEqual(expect.objectContaining({ type: 'converted' }))
  expect(replay).toEqual(converted)
  expect(putCount).toBe(1)
  expect(eventQueryCount).toBe(2)
  expect(eventPut).toMatchObject({
    entryType: 'submission-event',
    submissionId: 'req-1',
    type: 'converted',
  })
})

test('exposes staff requests through an allowlisted requester thread view', async () => {
  const expectedDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  const stored = createStoredSubmission({
    status: 'needs-more-info',
    messages: [
      {
        id: 'staff-message',
        direction: 'internal',
        source: 'internal',
        body: 'Please add an order number.',
        createdAt: now.toISOString(),
      },
    ],
  })
  const client = createClient(createDocumentClient((command) => {
    if (command.input.UpdateExpression && command.input.ReturnValues === 'UPDATED_NEW') {
      return { Attributes: { count: 1 } }
    }
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${expectedDigest}`) {
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
      } }
    }
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  await expect(client.getRequesterThread(
    threadToken,
    { clientKey: 'client-1' },
  )).resolves.toEqual({
    status: 'open',
    messages: [{
      id: 'staff-message',
      direction: 'staff',
      body: 'Please add an order number.',
      createdAt: now.toISOString(),
    }],
    updatedAt: stored.updatedAt,
  })
})

test('validates thread capabilities before rate writes and caps idempotency receipt reads', async () => {
  const expectedDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  const context = { clientKey: '203.0.113.10', idempotencyKey: 'random-reply-key' }
  const readClientKey = createExpectedRateScopeKey(
    expectedDigest,
    'thread',
    'client',
    context.clientKey,
  )
  const readGlobalKey = createExpectedRateScopeKey(
    expectedDigest,
    'thread',
    'thread-global',
    'thread-global',
  )
  const replyClientKey = createExpectedRateScopeKey(
    expectedDigest,
    'submit',
    'client',
    context.clientKey,
  )
  const replyGlobalKey = createExpectedRateScopeKey(
    expectedDigest,
    'submit',
    'thread-global',
    'thread-global',
  )
  const rateCounters = new Map<string, number>([
    [readClientKey, 10],
    [readGlobalKey, 3],
    [replyClientKey, 5],
    [replyGlobalKey, 2],
  ])
  const rateCommands: FakeCommand[] = []
  let lookupCount = 0
  let replyReceiptReadCount = 0
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${expectedDigest}`) {
      lookupCount += 1
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
      } }
    }
    if (key?.scopeKey?.startsWith('REPLY#')) {
      replyReceiptReadCount += 1
      return {}
    }
    if (key?.scopeKey?.startsWith('THREAD#')) return {}
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }, { rateCounters, rateCommands }), { rateLimitPerHour: 1 })

  await expect(client.getRequesterThread('X'.repeat(43), context)).rejects.toMatchObject({
    status: 404,
    code: 'RequestThreadUnavailable',
  })
  expect(rateCommands).toEqual([])
  await expect(client.getRequesterThread(threadToken, context)).rejects.toMatchObject({
    status: 429,
    code: 'RequestRateLimited',
  })
  await expect(client.replyToThread(
    threadToken,
    { body: 'Additional information.' },
    context,
  )).rejects.toMatchObject({ status: 429, code: 'RequestRateLimited' })

  expect(lookupCount).toBe(2)
  expect(replyReceiptReadCount).toBe(0)
  expect(rateCounters.get(readGlobalKey)).toBe(3)
  expect(rateCounters.get(replyGlobalKey)).toBe(2)
  expect(rateCommands).toHaveLength(2)
})

test('hashes requester thread tokens and appends a web reply to an open request', async () => {
  const expectedDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  let stored = createStoredSubmission({ status: 'needs-more-info' })
  let replyReceipt: Record<string, unknown> | undefined
  let triageUpdate: Record<string, unknown> | undefined
  const commands: FakeCommand[] = []
  const client = createClient(createDocumentClient((command) => {
    commands.push(command)
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${expectedDigest}`) {
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
        requesterEmail: 'requester@example.com',
      } }
    }
    if (key?.scopeKey?.startsWith('REPLY#')) return replyReceipt ? { Item: replyReceipt } : {}
    if (command.input.UpdateExpression && command.input.ReturnValues === 'UPDATED_NEW') {
      return { Attributes: { count: 1 } }
    }
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    if (key?.recordKey === 'TRIAGE#triage_req-1') {
      return { Item: createStoredFormTriageEntryRow('needs-information') }
    }
    const items = command.input.TransactItems as Array<{
      Put?: { Item?: Record<string, unknown> }
      Update?: { ExpressionAttributeValues?: Record<string, unknown> }
    }> | undefined
    if (items) {
      stored = items[0]!.Put!.Item as RequestSubmission & Record<string, unknown>
      expect(items[1]?.Put?.Item).toMatchObject({
        entryType: 'submission-event',
        submissionId: 'req-1',
        type: 'requester-replied',
      })
      triageUpdate = items[2]?.Update?.ExpressionAttributeValues
      replyReceipt = items.at(-1)?.Put?.Item
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const receipt = await client.replyToThread(
    threadToken,
    { body: 'The order number is 12345.' },
    { clientKey: 'client-1', idempotencyKey: 'reply-attempt-1' },
  )
  expect(receipt).toMatchObject({ receivedAt: now.toISOString() })
  expect(stored).toMatchObject({ status: 'triaging', revision: 2 })
  expect(triageUpdate?.[':entry']).toMatchObject({
    id: 'triage_req-1',
    state: 'pending',
    revision: 3,
    sourcePreview: { commentCount: 1 },
  })
  expect(replyReceipt).toMatchObject({ entryType: 'reply-receipt', recordKey: 'RECEIPT' })
  expect((stored.messages as Array<Record<string, unknown>>).at(-1)).toMatchObject({
    direction: 'requester',
    source: 'web',
    body: 'The order number is 12345.',
  })
  expect(commands[0]?.input.Key).toEqual({
    scopeKey: `THREAD#${expectedDigest}`,
    recordKey: 'LOOKUP',
  })
  expect(JSON.stringify(commands[0]?.input)).not.toContain(threadToken)
  await expect(client.replyToThread(
    threadToken,
    { body: 'The order number is 12345.' },
    { clientKey: 'client-1', idempotencyKey: 'reply-attempt-1' },
  )).resolves.toEqual(receipt)
  await expect(client.replyToThread(
    threadToken,
    { body: 'Changed body.' },
    { clientKey: 'client-1', idempotencyKey: 'reply-attempt-1' },
  )).rejects.toMatchObject({ status: 409, code: 'RequestIdempotencyConflict' })
  expect(stored).toMatchObject({ revision: 2 })
})

test('binds email replies to the original sender and deduplicates Message-ID', async () => {
  const threadDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  let stored = createStoredSubmission({ status: 'needs-more-info' })
  let emailReceipt: Record<string, unknown> | undefined
  let transactionCount = 0
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${threadDigest}`) {
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
        requesterEmail: 'requester@example.com',
      } }
    }
    if (key?.scopeKey?.startsWith('EMAIL#')) return emailReceipt ? { Item: emailReceipt } : {}
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    if (key?.recordKey === 'TRIAGE#triage_req-1') {
      return { Item: createStoredFormTriageEntryRow('needs-information') }
    }
    const items = command.input.TransactItems as Array<{ Put?: { Item?: Record<string, unknown> } }> | undefined
    if (items) {
      transactionCount += 1
      stored = items[0]!.Put!.Item as RequestSubmission & Record<string, unknown>
      expect(items[1]?.Put?.Item).toMatchObject({
        entryType: 'submission-event',
        submissionId: 'req-1',
        type: 'requester-replied',
      })
      emailReceipt = items.at(-1)?.Put?.Item
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const envelope = {
    threadToken,
    messageId: '<message-1@example.com>',
    fromAddress: 'requester@example.com',
    subject: 'Re: more information',
    textBody: 'The order number is 12345.',
    receivedAt: now.toISOString(),
  }

  await expect(client.ingestEmail({
    ...envelope,
    fromAddress: 'attacker@example.com',
  })).rejects.toMatchObject({ status: 403, code: 'RequestEmailSenderDenied' })
  const first = await client.ingestEmail(envelope)
  const replay = await client.ingestEmail({ ...envelope, textBody: 'Changed replay body.' })
  expect(replay).toEqual(first)
  expect(transactionCount).toBe(1)
  expect((stored.messages as Array<Record<string, unknown>>).at(-1)).toMatchObject({
    direction: 'requester',
    source: 'email',
    body: 'The order number is 12345.',
  })
})

test('fails closed without writing a requester reply when the Form Triage entry is missing', async () => {
  const threadDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  const stored = createStoredSubmission({ status: 'needs-more-info' })
  let transactionCount = 0
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${threadDigest}`) {
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
        requesterEmail: 'requester@example.com',
      } }
    }
    if (key?.scopeKey?.startsWith('REPLY#') || key?.scopeKey?.startsWith('EMAIL#')) return {}
    if (command.input.UpdateExpression && command.input.ReturnValues === 'UPDATED_NEW') {
      return { Attributes: { count: 1 } }
    }
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    if (key?.recordKey === 'TRIAGE#triage_req-1') return {}
    if (command.input.TransactItems) {
      transactionCount += 1
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  await expect(client.replyToThread(
    threadToken,
    { body: 'The order number is 12345.' },
    { clientKey: 'client-1', idempotencyKey: 'reply-attempt-1' },
  )).rejects.toMatchObject({ status: 503, code: 'RequestTriageEntryMissing' })
  await expect(client.ingestEmail({
    threadToken,
    messageId: '<message-1@example.com>',
    fromAddress: 'requester@example.com',
    subject: 'Re: more information',
    textBody: 'The order number is 12345.',
    receivedAt: now.toISOString(),
  })).rejects.toMatchObject({ status: 503, code: 'RequestTriageEntryMissing' })
  expect(transactionCount).toBe(0)
})

test('appends signed email activity to terminal Form and Triage records without reopening them', async () => {
  const threadDigest = createHmac('sha256', tokenHashSecret)
    .update(`thread\0${threadToken}`)
    .digest('hex')
  let stored = createStoredSubmission({
    status: 'converted',
    revision: 2,
    workItem: {
      teamId: 'team-core',
      workItemId: 'accepted-work-item',
      projectId: 'project-urgent',
    },
  })
  const triageEntry = {
    schemaVersion: 1,
    id: 'triage_req-1',
    workspaceId: 'workspace-1',
    source: {
      kind: 'form',
      sourceId: 'req-1',
      formId: 'form-1',
      submissionId: 'req-1',
    },
    sourcePreview: {
      title: 'Support request',
      body: 'Alpha outage',
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: 'requester@example.com',
      email: 'requester@example.com',
      guest: true,
    },
    receivedAt: '2026-07-16T08:30:00.000Z',
    lastActivityAt: '2026-07-16T08:30:00.000Z',
    state: 'accepted',
    routing: {
      reason: 'Published Request Form routing selected this destination.',
      candidates: [{
        teamId: 'team-core',
        projectId: 'project-urgent',
        reason: 'Published Request Form routing selected this destination.',
        permitted: true,
      }],
    },
    teamId: 'team-core',
    projectId: 'project-urgent',
    ownerUserId: 'triage@example.com',
    permission: {
      visibility: 'full',
      canReply: true,
      guestVisible: false,
      checkedAt: '2026-07-16T08:30:00.000Z',
    },
    retention: { expiresAt: '2027-07-16T08:30:00.000Z' },
    canonicalWorkItem: {
      teamId: 'team-core',
      workItemId: 'accepted-work-item',
      projectId: 'project-urgent',
    },
    capabilities: {
      canAssign: false,
      canAcceptCreate: false,
      canAcceptLink: false,
      canMarkDuplicate: false,
      canDecline: false,
      canSnooze: false,
      canRequestInformation: false,
      canReply: false,
      canViewInternalContext: true,
    },
    events: [{
      id: 'accepted-1',
      type: 'accepted',
      actorId: 'triager@example.com',
      summary: 'Triage entry was accepted.',
      createdAt: '2026-07-16T08:45:00.000Z',
    }],
    revision: 2,
    createdAt: '2026-07-16T08:30:00.000Z',
    updatedAt: '2026-07-16T08:45:00.000Z',
  } satisfies TriageEntry
  let emailReceipt: Record<string, unknown> | undefined
  let replyTransaction: Array<{
    Put?: { Item?: Record<string, unknown> }
    Update?: {
      ExpressionAttributeValues?: Record<string, unknown>
      Key?: Record<string, unknown>
    }
  }> | undefined
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === `THREAD#${threadDigest}`) {
      return { Item: {
        entryType: 'thread-lookup',
        scopeKey: key.scopeKey,
        recordKey: 'LOOKUP',
        workspaceId: 'workspace-1',
        submissionId: 'req-1',
        expiresAt: 1_815_897_600,
        requesterEmail: 'requester@example.com',
      } }
    }
    if (key?.scopeKey?.startsWith('EMAIL#')) {
      return emailReceipt ? { Item: emailReceipt } : {}
    }
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: stored }
    if (key?.recordKey === 'TRIAGE#triage_req-1') {
      return {
        Item: {
          entryType: 'triage-entry',
          scopeKey: 'WORKSPACE#workspace-1',
          recordKey: 'TRIAGE#triage_req-1',
          entry: triageEntry,
        },
      }
    }
    const items = command.input.TransactItems as typeof replyTransaction
    if (items) {
      replyTransaction = items
      const submissionItem = items.find(({ Put }) =>
        Put?.Item?.entryType === 'submission'
      )?.Put?.Item
      if (submissionItem) stored = { ...stored, ...submissionItem }
      emailReceipt = items.find(({ Put }) =>
        Put?.Item?.entryType === 'email-receipt'
      )?.Put?.Item
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const envelope = {
    threadToken,
    messageId: '<terminal-message-1@example.com>',
    fromAddress: 'requester@example.com',
    subject: 'Re: accepted request',
    textBody: 'One last detail after acceptance.',
    receivedAt: now.toISOString(),
  }

  triageEntry.id = 'triage_other'
  await expect(client.ingestEmail(envelope)).rejects.toMatchObject({
    code: 'InvalidRequestTriageEntry',
    status: 503,
  })
  triageEntry.id = 'triage_req-1'
  await expect(client.ingestEmail(envelope)).resolves.toMatchObject({
    receivedAt: now.toISOString(),
  })

  expect(replyTransaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'submission'
  )?.Put?.Item).toMatchObject({
    revision: 3,
    status: 'converted',
  })
  const triageUpdate = replyTransaction?.find(({ Update }) =>
    Update?.Key?.recordKey === 'TRIAGE#triage_req-1'
  )?.Update
  expect(triageUpdate?.ExpressionAttributeValues?.[':entry']).toMatchObject({
    id: 'triage_req-1',
    revision: 3,
    state: 'accepted',
    sourcePreview: { commentCount: 1 },
    events: expect.arrayContaining([expect.objectContaining({
      actorId: 'requester',
      summary: 'Requester replied by email.',
      type: 'activity-received',
    })]),
  })
  expect(JSON.stringify(triageUpdate?.ExpressionAttributeValues?.[':entry']))
    .not.toContain('resurfaced')
  expect(replyTransaction?.find(({ Put }) =>
    Put?.Item?.entryType === 'triage-entry-event'
  )?.Put?.Item).toMatchObject({
    entryId: 'triage_req-1',
    event: { type: 'activity-received' },
  })
  await expect(client.getRequesterThread(
    threadToken,
    { clientKey: 'client-1' },
  )).resolves.toMatchObject({
    status: 'closed',
    messages: [expect.objectContaining({
      body: 'One last detail after acceptance.',
      direction: 'requester',
    })],
  })
  await expect(client.replyToThread(
    threadToken,
    { body: 'Web reply must remain closed.' },
    { clientKey: 'client-1' },
  )).rejects.toMatchObject({
    code: 'RequestThreadClosed',
    status: 409,
  })
})

test('gates request attachment access on the current malware scan result', async () => {
  const attachmentSubmission = createStoredSubmission({
    attachments: [{
      id: 'attachment-1',
      fieldId: 'files',
      fileName: 'evidence.pdf',
      contentType: 'application/pdf',
      sizeBytes: 100,
      scanStatus: 'pending',
    }],
    attachmentObjectKeys: { 'attachment-1': 'private/evidence.pdf' },
    attachmentObjectVersionIds: { 'attachment-1': 'version-1' },
  })
  let scanStatus: 'pending' | 'available' = 'pending'
  let markedCompleted = 0
  let accessCalls = 0
  const objectClient = createObjectClient({
    async getScanStatus() {
      return scanStatus
    },
    async markCompleted() {
      markedCompleted += 1
    },
    async createAccess() {
      accessCalls += 1
      return {
        url: 'https://download.example.com/evidence',
        expiresAt: '2026-07-16T09:05:00.000Z',
      }
    },
  })
  const client = createClient(createDocumentClient(() => ({ Item: attachmentSubmission })), {
    objectClient,
  })

  await expect(client.createAttachmentAccess(
    'workspace-1',
    'req-1',
    'attachment-1',
  )).rejects.toMatchObject({ status: 409, code: 'RequestAttachmentUnavailable' })
  expect(markedCompleted).toBe(0)
  expect(accessCalls).toBe(0)

  scanStatus = 'available'
  const refreshed = await client.getSubmission('workspace-1', 'req-1')
  expect(refreshed.attachments[0]?.scanStatus).toBe('available')
  expect(markedCompleted).toBe(1)
  attachmentSubmission.attachments[0]!.scanStatus = 'available'
  await client.getSubmission('workspace-1', 'req-1')
  expect(markedCompleted).toBe(2)
  await expect(client.createAttachmentAccess(
    'workspace-1',
    'req-1',
    'attachment-1',
  )).resolves.toEqual({
    url: 'https://download.example.com/evidence',
    expiresAt: '2026-07-16T09:05:00.000Z',
  })
  expect(markedCompleted).toBe(3)
  expect(accessCalls).toBe(1)
})

test('records the signed-in requester and their index row only for an authenticated link', async () => {
  const sessionDigest = createHmac('sha256', tokenHashSecret)
    .update(`session\0${sessionToken}`)
    .digest('hex')
  const session: Record<string, unknown> = {
    entryType: 'submission-session',
    scopeKey: `SESSION#${sessionDigest}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: Math.floor(Date.parse('2026-07-16T09:15:00.000Z') / 1_000),
  }
  const version = createStoredVersion()
  let transactItems: Array<{
    Put?: { Item?: Record<string, unknown> }
    Update?: { ExpressionAttributeValues?: Record<string, unknown> }
  }> = []
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === session.scopeKey) return { Item: session }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    if (key?.scopeKey?.startsWith('DUPLICATE#')) return {}
    if (key?.recordKey?.startsWith('SUBMISSION#')) return {}
    if (command.input.TransactItems) {
      transactItems = command.input.TransactItems as typeof transactItems
      return {}
    }
    if (command.input.UpdateExpression) return {}
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const input = {
    sessionToken,
    locale: 'ja',
    answers: { category: 'general', title: 'Alpha request', email: 'requester@example.com' },
    consentAccepted: true,
  } satisfies SubmitRequestInput

  await expect(client.submit(resolution, input, { clientKey: 'client-1' }, { id: 'member@example.com' }))
    .rejects.toMatchObject({ status: 400 })

  await client.submit(
    { ...resolution, accessMode: 'auth-required' },
    input,
    { clientKey: 'client-1' },
    { id: 'Member@Example.com' },
  )
  const submission = transactItems.find(({ Put }) => Put?.Item?.entryType === 'submission')?.Put?.Item
  expect(submission).toMatchObject({ requesterUserId: 'member@example.com' })
  expect(JSON.stringify(transactItems)).toContain('"requester":{"displayName":"requester@example.com","email":"requester@example.com","guest":false}')
  const indexRow = transactItems.find(({ Put }) => Put?.Item?.entryType === 'requester-submission')?.Put?.Item
  expect(indexRow).toMatchObject({
    scopeKey: 'WORKSPACE#workspace-1',
    workspaceId: 'workspace-1',
    requesterUserId: 'member@example.com',
    submissionId: submission?.id,
  })
  expect(String(indexRow?.recordKey)).toBe(`REQUESTER#member@example.com#SUBMISSION#${String(submission?.id)}`)

  // Another member resending the same answers with this session gets no receipt or thread token.
  const sessionValues = transactItems.find(({ Update }) =>
    Update?.ExpressionAttributeValues?.[':fingerprint'] !== undefined
  )?.Update?.ExpressionAttributeValues ?? {}
  session.usedAt = sessionValues[':usedAt']
  session.inputFingerprint = sessionValues[':fingerprint']
  session.receipt = sessionValues[':receipt']
  expect(session.inputFingerprint).toBeString()
  await expect(client.submit(
    { ...resolution, accessMode: 'auth-required' },
    input,
    { clientKey: 'client-1' },
    { id: 'someone@example.com' },
  )).rejects.toMatchObject({ status: 409, code: 'RequestSessionConsumed' })
})

test('files a Workspace guest\'s signed-in request as a request from outside the Workspace', async () => {
  const sessionDigest = createHmac('sha256', tokenHashSecret)
    .update(`session\0${sessionToken}`)
    .digest('hex')
  const session: Record<string, unknown> = {
    entryType: 'submission-session',
    scopeKey: `SESSION#${sessionDigest}`,
    recordKey: 'LOOKUP',
    workspaceId: 'workspace-1',
    formId: 'form-1',
    formVersion: 1,
    linkDigest: resolution.tokenDigest,
    minimumSubmitAt: '2026-07-16T08:59:00.000Z',
    expiresAtIso: '2026-07-16T09:15:00.000Z',
    expiresAt: Math.floor(Date.parse('2026-07-16T09:15:00.000Z') / 1_000),
  }
  const version = createStoredVersion()
  let transactItems: Array<{
    Put?: { Item?: Record<string, unknown> }
    Update?: { ExpressionAttributeValues?: Record<string, unknown> }
  }> = []
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.scopeKey === session.scopeKey) return { Item: session }
    if (key?.recordKey?.includes('#VERSION#')) return { Item: version }
    if (key?.scopeKey?.startsWith('DUPLICATE#')) return {}
    if (key?.recordKey?.startsWith('SUBMISSION#')) return {}
    if (command.input.TransactItems) {
      transactItems = command.input.TransactItems as typeof transactItems
      return {}
    }
    if (command.input.UpdateExpression) return {}
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const input = {
    sessionToken,
    locale: 'ja',
    answers: { category: 'general', title: 'Alpha request', email: 'requester@example.com' },
    consentAccepted: true,
  } satisfies SubmitRequestInput

  await client.submit(
    { ...resolution, accessMode: 'auth-required' },
    input,
    { clientKey: 'client-1' },
    { id: 'guest@example.com', guest: true },
  )
  expect(JSON.stringify(transactItems)).toContain('"requester":{"displayName":"requester@example.com","email":"requester@example.com","guest":true}')
})

test('notifies the requester about questions, rejection, and conversion without internal text', async () => {
  let stored: Record<string, unknown> = createStoredSubmission({ requesterUserId: 'member@example.com' })
  const transactions: Array<Array<{ Put?: { TableName?: string; Item?: Record<string, unknown> } }>> = []
  const client = createClient(createDocumentClient((command) => {
    if (command.input.Key) return { Item: stored }
    if (command.input.KeyConditionExpression) return { Items: [] }
    const items = command.input.TransactItems as typeof transactions[number] | undefined
    if (items) {
      stored = items[0]!.Put!.Item!
      transactions.push(items)
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))
  const auditEvents = () => transactions.at(-1)!
    .map(({ Put }) => Put?.Item)
    .filter((item) => typeof item?.eventType === 'string' && String(item.eventType).startsWith('request.requester.'))

  await client.applyAction('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    action: 'assign', expectedRevision: 1, assigneeUserId: 'triager@example.com',
  })
  expect(auditEvents()).toHaveLength(0)

  await client.applyAction('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    action: 'request-more-info', expectedRevision: 2, message: 'Secret internal question',
  })
  const [question] = auditEvents()
  expect(question).toMatchObject({
    eventType: 'request.requester.more-info-requested',
    entity: { type: 'request-submission', id: 'req-1' },
    metadata: {
      actorMemberKey: 'manager@example.com',
      notificationTitle: 'お問い合わせ',
      deepLink: '/my-requests?requestId=req-1',
      notificationCandidates: [{ memberKey: 'member@example.com', reason: 'requester' }],
    },
  })
  expect(question?.metadata).not.toHaveProperty('teamId')
  expect(JSON.stringify(question)).not.toContain('Secret internal question')

  await client.applyAction('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    action: 'reject', expectedRevision: 3, reason: 'Private reason',
  })
  const [rejected] = auditEvents()
  expect(rejected).toMatchObject({ eventType: 'request.requester.rejected' })
  expect(JSON.stringify(rejected)).not.toContain('Private reason')

  stored = createStoredSubmission({ requesterUserId: 'member@example.com' })
  await client.completeConversion('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    expectedRevision: 1,
    workItem: { teamId: 'team-core', workItemId: 'wi-1' },
  })
  expect(auditEvents()).toEqual([expect.objectContaining({ eventType: 'request.requester.accepted' })])

  // A duplicate merge through Triage also completes the conversion, but tells the requester so.
  stored = createStoredSubmission({ requesterUserId: 'member@example.com' })
  const duplicate = await client.completeConversion('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    expectedRevision: 1,
    workItem: { teamId: 'team-core', workItemId: 'wi-1' },
    requesterOutcome: 'duplicate',
  })
  expect(auditEvents()).toEqual([expect.objectContaining({ eventType: 'request.requester.duplicate' })])
  // The requester keeps seeing the duplicate resolution, while the Work Item link stays.
  expect(duplicate).toMatchObject({ status: 'converted', requesterOutcome: 'duplicate' })
  expect(createMyRequestView(duplicate).status).toBe('duplicate')

  stored = createStoredSubmission()
  await client.applyAction('workspace-1', 'req-1', { id: 'manager@example.com' }, {
    action: 'reject', expectedRevision: 1, reason: 'Anonymous request',
  })
  expect(auditEvents()).toHaveLength(0)
})

test('lists, reads, and answers only the requests the member sent', async () => {
  const own = createStoredSubmission({ requesterUserId: 'member@example.com', status: 'needs-more-info' })
  const other = createStoredSubmission({
    id: 'req-2',
    recordKey: 'SUBMISSION#req-2',
    requesterUserId: 'someone@example.com',
  })
  const queries: Record<string, unknown>[] = []
  const transactions: unknown[] = []
  let indexRows: Record<string, unknown>[] = [{
    entryType: 'requester-submission',
    recordKey: 'REQUESTER#member@example.com#SUBMISSION#req-1',
    requesterUserId: 'member@example.com',
    submissionId: 'req-1',
  }]
  const client = createClient(createDocumentClient((command) => {
    const key = command.input.Key as { scopeKey?: string; recordKey?: string } | undefined
    if (key?.recordKey === 'SUBMISSION#req-1') return { Item: own }
    if (key?.recordKey === 'SUBMISSION#req-2') return { Item: other }
    if (key?.recordKey === 'TRIAGE_ENTRY#team-core#triage-form-req-1' || key?.recordKey?.startsWith('TRIAGE')) {
      return { Item: createStoredFormTriageEntryRow('needs-information') }
    }
    if (key) return {}
    if (command.input.KeyConditionExpression) {
      queries.push(command.input)
      return {
        Items: indexRows,
        LastEvaluatedKey: { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'REQUESTER#member@example.com#SUBMISSION#req-1' },
      }
    }
    if (command.input.TransactItems) {
      transactions.push(command.input.TransactItems)
      return {}
    }
    throw new Error(`Unexpected command: ${JSON.stringify(command.input)}`)
  }))

  const page = await client.listRequesterSubmissions('workspace-1', 'Member@example.com', { limit: 5 })
  expect(page.submissions.map(({ id }) => id)).toEqual(['req-1'])
  expect(queries[0]).toMatchObject({
    ExpressionAttributeValues: {
      ':scopeKey': 'WORKSPACE#workspace-1',
      ':prefix': 'REQUESTER#member@example.com#SUBMISSION#',
    },
    ScanIndexForward: false,
    Limit: 5,
  })
  expect(page.nextCursor).toBeString()
  await client.listRequesterSubmissions('workspace-1', 'member@example.com', { cursor: page.nextCursor })
  expect(queries[1]).toMatchObject({
    ExclusiveStartKey: { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'REQUESTER#member@example.com#SUBMISSION#req-1' },
  })
  await expect(client.listRequesterSubmissions('workspace-1', 'someone@example.com', { cursor: page.nextCursor }))
    .rejects.toMatchObject({ status: 400 })
  // A row that names another member under this member's prefix is corrupt, not an empty page.
  indexRows = [{
    entryType: 'requester-submission',
    recordKey: 'REQUESTER#member@example.com#SUBMISSION#req-2',
    requesterUserId: 'someone@example.com',
    submissionId: 'req-2',
  }]
  await expect(client.listRequesterSubmissions('workspace-1', 'member@example.com'))
    .rejects.toMatchObject({ status: 503, code: 'InvalidRequesterIndex' })
  indexRows = [{ entryType: 'requester-submission', requesterUserId: 'member@example.com' }]
  await expect(client.listRequesterSubmissions('workspace-1', 'member@example.com'))
    .rejects.toMatchObject({ status: 503, code: 'InvalidRequesterIndex' })

  await expect(client.getRequesterSubmission('workspace-1', 'member@example.com', 'req-1'))
    .resolves.toMatchObject({ id: 'req-1' })
  await expect(client.getRequesterSubmission('workspace-1', 'member@example.com', 'req-2'))
    .rejects.toMatchObject({ status: 404, code: 'RequestSubmissionNotFound' })
  await expect(client.replyAsRequester(
    'workspace-1', 'member@example.com', 'req-2', { body: 'Hi' }, { clientKey: 'client-1' },
  )).rejects.toMatchObject({ status: 404 })
  expect(transactions).toHaveLength(0)
})
