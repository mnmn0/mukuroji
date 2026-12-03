import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { ProjectWeeklyReportForm, WeeklyReportTemplate } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import { createMutationAuditContext } from '../../../audit'
import { ProjectDataError } from '../../../directory'
import {
  DynamoDbProjectWeeklyReportFormStore,
  InMemoryProjectWeeklyReportFormStore,
} from './project-weekly-report-form-store'

/** Scope shared by every test. */
const scope = { workspaceId: 'w', teamId: 't', projectId: 'p' }

/** Caller fence included in every write. */
const callerAuthorization = [{
  ConditionCheck: { TableName: 'access', Key: { k: 'v' }, ConditionExpression: 'attribute_exists(k)' },
}]

/** Audit context of the writes. */
const auditContext = createMutationAuditContext({
  workspaceId: 'w',
  actor: { id: 'u', kind: 'user', displayName: 'U' },
  idempotencyKey: 'key',
  request: { method: 'PUT', path: '/x', body: {} },
  source: { kind: 'api' },
})

/**
 * Builds one form version of the test Project.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One form version.
 */
function form(overrides: Partial<ProjectWeeklyReportForm> = {}): ProjectWeeklyReportForm {
  return {
    teamId: 't',
    projectId: 'p',
    version: 1,
    effectiveFromWeek: '2026-12-07',
    fields: [{ fieldId: 'mood', label: 'How was the week?', kind: 'short-text', required: false }],
    autoItems: ['completed-work'],
    updatedAt: '2026-12-03T00:00:00.000Z',
    updatedBy: 'pm@example.com',
    ...overrides,
  }
}

/**
 * Builds one template of the test Workspace.
 *
 * @param overrides - Fields replacing the defaults.
 * @returns One template.
 */
function template(overrides: Partial<WeeklyReportTemplate> = {}): WeeklyReportTemplate {
  return {
    templateId: 'tpl',
    name: 'Standard',
    version: 1,
    fields: [],
    autoItems: ['recorded-time'],
    publishedAt: '2026-12-03T00:00:00.000Z',
    publishedBy: 'admin@example.com',
    ...overrides,
  }
}

/** One command the fake client received. */
type SentCommand = {
  /** Command class, identified by its name. */
  constructor: {
    /** Command class name, such as `TransactWriteCommand`. */
    name: string
  }
  /** Command input as sent to the client. */
  input: Record<string, unknown>
}

/** Stored rows and failures the fake client answers with. */
type FakeClientOptions = {
  /** Rows returned by key reads, keyed by record key. */
  rows?: Record<string, Record<string, unknown>>
  /** Rows returned by every query, in page order. */
  pages?: Record<string, unknown>[][]
  /** Error thrown by every write. */
  writeError?: unknown
  /** List collecting every command. */
  sent?: SentCommand[]
}

/**
 * Builds a document client that answers reads with the given rows and writes with the given error.
 *
 * @param options - Stored rows, query pages, write error, and a list collecting every command.
 * @returns The fake client.
 */
function fakeClient(options: FakeClientOptions): DynamoDBDocumentClient {
  let queryCount = 0
  const client = {
    async send(command: SentCommand) {
      options.sent?.push(command)
      if (command.constructor.name === 'GetCommand') {
        const key = command.input.Key
        const recordKey = typeof key === 'object' && key !== null && 'recordKey' in key ? key.recordKey : undefined
        return { Item: typeof recordKey === 'string' ? options.rows?.[recordKey] : undefined }
      }
      if (command.constructor.name === 'QueryCommand') {
        const page = options.pages?.[queryCount]
        queryCount += 1
        return { Items: page ?? [] }
      }
      if (options.writeError) throw options.writeError
      return {}
    },
  }
  return Object.assign(Object.create(null), client)
}

/**
 * Builds a stored form version row.
 *
 * @param stored - Form version stored in the row.
 * @returns The row.
 */
function versionRow(stored: ProjectWeeklyReportForm) {
  return {
    workspaceId: 'w',
    recordKey: `PROJECT_WEEKLY_REPORT_FORM#t#p#W#${stored.effectiveFromWeek}#V#${String(stored.version).padStart(4, '0')}`,
    entryType: 'project-weekly-report-form-version',
    schemaVersion: 1,
    ...stored,
  }
}

/**
 * Builds the row holding a Project's latest form version.
 *
 * @param stored - Form version the head points at.
 * @returns The row.
 */
function headRow(stored: ProjectWeeklyReportForm) {
  return {
    workspaceId: 'w',
    recordKey: 'PROJECT_WEEKLY_REPORT_FORM#t#p',
    entryType: 'project-weekly-report-form',
    schemaVersion: 1,
    teamId: 't',
    projectId: 'p',
    version: stored.version,
    effectiveFromWeek: stored.effectiveFromWeek,
  }
}

/**
 * Builds a stored template row.
 *
 * @param stored - Template stored in the row.
 * @returns The row.
 */
function templateRow(stored: WeeklyReportTemplate) {
  return {
    workspaceId: 'w',
    recordKey: `WEEKLY_REPORT_TEMPLATE#${stored.templateId}`,
    entryType: 'weekly-report-template',
    schemaVersion: 1,
    creationFingerprint: 'fingerprint',
    ...stored,
  }
}

test('reads the version in force for a week with one descending query bounded at that week', async () => {
  const sent: SentCommand[] = []
  const stored = form({ version: 2, effectiveFromWeek: '2026-11-30' })
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({ pages: [[versionRow(stored)]], sent }))

  expect(await store.getEffectiveForm(scope, '2026-12-07')).toEqual(stored)
  const [query] = sent
  expect(query?.constructor.name).toBe('QueryCommand')
  expect(query?.input).toMatchObject({
    ScanIndexForward: false,
    Limit: 1,
    ConsistentRead: true,
    ExpressionAttributeValues: {
      ':workspaceId': 'w',
      ':from': 'PROJECT_WEEKLY_REPORT_FORM#t#p#W#',
      ':to': 'PROJECT_WEEKLY_REPORT_FORM#t#p#W#2026-12-07#V#~',
    },
  })
})

test('writes the first version with a head row that must still be missing', async () => {
  const sent: SentCommand[] = []
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({ sent }))
  const next = form()

  await store.saveForm({ ...scope, now: next.updatedAt, callerAuthorization, auditContext, previous: null, next })

  const items = sent[0]?.input.TransactItems
  expect(Array.isArray(items)).toBe(true)
  const [versionItem, headItem] = Array.isArray(items) ? items : []
  expect(versionItem).toMatchObject({
    Put: {
      TableName: 'planning',
      Item: { recordKey: 'PROJECT_WEEKLY_REPORT_FORM#t#p#W#2026-12-07#V#0001' },
      ConditionExpression: 'attribute_not_exists(recordKey)',
    },
  })
  expect(headItem).toMatchObject({
    Update: {
      Key: { workspaceId: 'w', recordKey: 'PROJECT_WEEKLY_REPORT_FORM#t#p' },
      ConditionExpression: 'attribute_not_exists(recordKey)',
    },
  })
})

test('requires the head row to still hold the version that was read', async () => {
  const sent: SentCommand[] = []
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({ sent }))

  await store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: { version: 1, effectiveFromWeek: '2026-11-30' },
    next: form({ version: 2, effectiveFromWeek: '2026-12-07' }),
  })

  const items = sent[0]?.input.TransactItems
  const headItem = Array.isArray(items) ? items[1] : undefined
  expect(headItem).toMatchObject({
    Update: {
      ConditionExpression:
        '#type = :type AND #schemaVersion = :schemaVersion AND #teamId = :teamId AND #projectId = :projectId AND #version = :previousVersion',
      ExpressionAttributeValues: { ':previousVersion': 1, ':version': 2, ':week': '2026-12-07' },
    },
  })
})

test('refuses a write without the caller authorization fences', async () => {
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({}))

  const failure = store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization: [],
    auditContext,
    previous: null,
    next: form(),
  })
  await expect(failure).rejects.toMatchObject({ status: 503, code: 'WeeklyReportFormAuthorizationUnavailable' })
})

test('reports a transaction cancelled only by conditions as a conflict', async () => {
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    writeError: Object.assign(new Error('cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    }),
  }))

  const failure = store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: null,
    next: form(),
  })
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportFormConflict' })
})

test('reports a throttled transaction as retryable', async () => {
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    writeError: Object.assign(new Error('throttled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }, { Code: 'None' }],
    }),
  }))

  const failure = store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: null,
    next: form(),
  })
  await expect(failure).rejects.toMatchObject({ status: 503, code: 'WeeklyReportFormRetryable' })
})

test('fails closed on a head row, a version row, or a template row of another scope', async () => {
  const broken = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    rows: { 'PROJECT_WEEKLY_REPORT_FORM#t#p': { ...headRow(form()), projectId: 'other' } },
  }))
  await expect(broken.getFormHead(scope)).rejects.toMatchObject({ status: 502, code: 'WeeklyReportFormCorruptState' })

  const unknownType = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    pages: [[{ ...versionRow(form()), entryType: 'something-else' }]],
  }))
  await expect(unknownType.getEffectiveForm(scope, '2026-12-07'))
    .rejects.toMatchObject({ status: 502, code: 'WeeklyReportFormCorruptState' })

  const unsigned = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    rows: { 'WEEKLY_REPORT_TEMPLATE#tpl': { ...templateRow(template()), creationFingerprint: undefined } },
  }))
  await expect(unsigned.getTemplate('w', 'tpl')).rejects.toMatchObject({ status: 502, code: 'WeeklyReportFormCorruptState' })
})

test('publishes the next template version only while the previous one is stored', async () => {
  const sent: SentCommand[] = []
  const previous = template()
  const store = new DynamoDbProjectWeeklyReportFormStore(
    'planning',
    fakeClient({ rows: { 'WEEKLY_REPORT_TEMPLATE#tpl': templateRow(previous) }, sent }),
  )

  const next = template({ version: 2, name: 'Standard 2' })
  expect(await store.publishTemplate({
    workspaceId: 'w',
    now: next.publishedAt,
    callerAuthorization,
    auditContext,
    previous,
    next,
  })).toEqual(next)
  const write = sent.find((command) => command.constructor.name === 'TransactWriteCommand')
  const items = write?.input.TransactItems
  expect(Array.isArray(items) ? items[0] : undefined).toMatchObject({
    Put: {
      Item: { recordKey: 'WEEKLY_REPORT_TEMPLATE#tpl', creationFingerprint: 'fingerprint' },
      ConditionExpression: '#type = :type AND #version = :previousVersion',
      ExpressionAttributeValues: { ':previousVersion': 1 },
    },
  })
})

test('in memory, the newest applicable week and its highest version are in force', async () => {
  const store = new InMemoryProjectWeeklyReportFormStore()
  const save = async (previous: number, next: ProjectWeeklyReportForm) => {
    await store.saveForm({
      ...scope,
      now: next.updatedAt,
      callerAuthorization,
      auditContext,
      previous: previous === 0 ? null : { version: previous, effectiveFromWeek: '2026-11-30' },
      next,
    })
  }

  await save(0, form({ version: 1, effectiveFromWeek: '2026-11-30' }))
  await save(1, form({ version: 2, effectiveFromWeek: '2026-11-30', autoItems: ['started-work'] }))
  await save(2, form({ version: 3, effectiveFromWeek: '2026-12-14' }))

  expect(await store.getEffectiveForm(scope, '2026-12-07')).toMatchObject({ version: 2, autoItems: ['started-work'] })
  expect(await store.getEffectiveForm(scope, '2026-12-14')).toMatchObject({ version: 3 })
  expect(await store.getEffectiveForm(scope, '2026-11-23')).toBeNull()
  expect(await store.getFormHead(scope)).toEqual({ version: 3, effectiveFromWeek: '2026-12-14' })
  expect(await store.getFormVersion(scope, '2026-11-30', 1)).toMatchObject({ version: 1 })
})

test('in memory, a stale version refuses the save', async () => {
  const store = new InMemoryProjectWeeklyReportFormStore()
  await store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: null,
    next: form(),
  })

  const failure = store.saveForm({
    ...scope,
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: null,
    next: form({ version: 1, effectiveFromWeek: '2026-12-14' }),
  })
  await expect(failure).rejects.toBeInstanceOf(ProjectDataError)
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportFormConflict' })
})

test('in memory, a retried template creation returns the first template and a reused key conflicts', async () => {
  const store = new InMemoryProjectWeeklyReportFormStore()
  const input = {
    workspaceId: 'w',
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    creationFingerprint: 'first',
    template: template(),
  }

  expect(await store.createTemplate(input)).toEqual(template())
  expect(await store.createTemplate(input)).toEqual(template())
  const failure = store.createTemplate({ ...input, creationFingerprint: 'second', template: template({ name: 'Other' }) })
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportTemplateIdempotencyConflict' })
  expect(await store.listTemplates('w')).toEqual([template()])
  expect(await store.listTemplates('other')).toEqual([])
})
