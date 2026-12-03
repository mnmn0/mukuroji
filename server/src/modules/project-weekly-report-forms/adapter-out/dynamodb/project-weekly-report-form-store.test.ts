import { GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import { WEEKLY_REPORT_TEMPLATES_MAX, type ProjectWeeklyReportForm, type WeeklyReportTemplate } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import { createMutationAuditContext } from '../../../audit'
import { ProjectDataError } from '../../../directory'
import {
  DynamoDbProjectWeeklyReportFormStore,
  InMemoryProjectWeeklyReportFormStore,
  type WeeklyReportFormDocumentClient,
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
type SentCommand = GetCommand | QueryCommand | TransactWriteCommand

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
function fakeClient(options: FakeClientOptions): WeeklyReportFormDocumentClient {
  let queryCount = 0
  return {
    async send(command) {
      options.sent?.push(command)
      if (command instanceof GetCommand) {
        const recordKey = command.input.Key?.recordKey
        return { Item: typeof recordKey === 'string' ? options.rows?.[recordKey] : undefined }
      }
      if (command instanceof QueryCommand) {
        const page = options.pages?.[queryCount]
        queryCount += 1
        return { Items: page ?? [] }
      }
      if (options.writeError) throw options.writeError
      return {}
    },
  }
}

/**
 * Reads the items of the first transaction the fake client received.
 *
 * @param sent - Commands the fake client received.
 * @returns The transaction items, or an empty list when no transaction was sent.
 */
function transactItems(sent: readonly SentCommand[]) {
  const write = sent.find((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
  return write?.input.TransactItems ?? []
}

/**
 * Builds a transaction cancellation as the SDK throws it.
 *
 * @param codes - Cancellation code of each transaction item, in order.
 * @returns The error.
 */
function cancelled(...codes: string[]) {
  return Object.assign(new Error('cancelled'), {
    name: 'TransactionCanceledException',
    CancellationReasons: codes.map((Code) => ({ Code })),
  })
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
    ...stored,
  }
}

/**
 * Builds the receipt row a template creation leaves.
 *
 * @param stored - Template as the creation stored it.
 * @param creationFingerprint - Fingerprint of the creating request.
 * @returns The row.
 */
function receiptRow(stored: WeeklyReportTemplate, creationFingerprint = 'fingerprint') {
  return {
    workspaceId: 'w',
    recordKey: `WEEKLY_REPORT_TEMPLATE_RECEIPT#${stored.templateId}`,
    entryType: 'weekly-report-template-receipt',
    schemaVersion: 1,
    templateId: stored.templateId,
    creationFingerprint,
    template: stored,
  }
}

/**
 * Builds the input of one template creation.
 *
 * @param creationFingerprint - Fingerprint of the creating request.
 * @param created - Template to create.
 * @returns The creation input.
 */
function creation(creationFingerprint: string, created: WeeklyReportTemplate = template()) {
  return {
    workspaceId: 'w',
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    creationFingerprint,
    template: created,
  }
}

test('reads the version in force for a week with one descending query bounded at that week', async () => {
  const sent: SentCommand[] = []
  const stored = form({ version: 2, effectiveFromWeek: '2026-11-30' })
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({ pages: [[versionRow(stored)]], sent }))

  expect(await store.getEffectiveForm(scope, '2026-12-07')).toEqual(stored)
  const [query] = sent
  expect(query).toBeInstanceOf(QueryCommand)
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

  const [versionItem, headItem] = transactItems(sent)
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

  const headItem = transactItems(sent)[1]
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
    writeError: cancelled('None', 'ConditionalCheckFailed', 'None'),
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
    writeError: cancelled('None', 'ThrottlingError', 'None'),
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

  const foreign = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    rows: { 'WEEKLY_REPORT_TEMPLATE#tpl': { ...templateRow(template()), workspaceId: 'other' } },
  }))
  await expect(foreign.getTemplate('w', 'tpl')).rejects.toMatchObject({ status: 502, code: 'WeeklyReportFormCorruptState' })
})

test('fails closed on a head row whose week is not a date', async () => {
  for (const effectiveFromWeek of ['', '2026-13-01', 20261207]) {
    const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
      rows: { 'PROJECT_WEEKLY_REPORT_FORM#t#p': { ...headRow(form()), effectiveFromWeek } },
    }))
    await expect(store.getFormHead(scope)).rejects.toMatchObject({ status: 502, code: 'WeeklyReportFormCorruptState' })
  }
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
  expect(transactItems(sent)[0]).toMatchObject({
    Put: {
      Item: { recordKey: 'WEEKLY_REPORT_TEMPLATE#tpl', version: 2, name: 'Standard 2' },
      ConditionExpression: '#type = :type AND #version = :previousVersion',
      ExpressionAttributeValues: { ':previousVersion': 1 },
    },
  })
})

test('reports a publication that lost the template version race as a template conflict', async () => {
  const input = {
    workspaceId: 'w',
    now: '2026-12-03T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: template(),
    next: template({ version: 2 }),
  }
  const lost = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    writeError: cancelled('ConditionalCheckFailed', 'None'),
  }))
  await expect(lost.publishTemplate(input)).rejects.toMatchObject({ status: 409, code: 'WeeklyReportTemplateConflict' })

  const throttled = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    writeError: cancelled('None', 'ThrottlingError'),
  }))
  await expect(throttled.publishTemplate(input)).rejects.toMatchObject({ status: 503, code: 'WeeklyReportFormRetryable' })
})

test('creates a template with its receipt and a counter bounded by the template limit', async () => {
  const sent: SentCommand[] = []
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({ sent }))

  expect(await store.createTemplate(creation('first'))).toEqual(template())
  const [templateItem, receiptItem, counterItem] = transactItems(sent)
  expect(templateItem).toMatchObject({
    Put: { Item: { recordKey: 'WEEKLY_REPORT_TEMPLATE#tpl', version: 1 }, ConditionExpression: 'attribute_not_exists(recordKey)' },
  })
  expect(receiptItem).toMatchObject({
    Put: {
      Item: {
        recordKey: 'WEEKLY_REPORT_TEMPLATE_RECEIPT#tpl',
        entryType: 'weekly-report-template-receipt',
        creationFingerprint: 'first',
        template: template(),
      },
      ConditionExpression: 'attribute_not_exists(recordKey)',
    },
  })
  expect(counterItem).toMatchObject({
    Update: {
      Key: { workspaceId: 'w', recordKey: 'WEEKLY_REPORT_TEMPLATE_COUNT' },
      UpdateExpression: 'SET #type = :type, #schemaVersion = :schemaVersion ADD #count :one',
      ConditionExpression:
        'attribute_not_exists(recordKey) OR (#type = :type AND #schemaVersion = :schemaVersion AND #count < :max)',
      ExpressionAttributeValues: { ':one': 1, ':max': WEEKLY_REPORT_TEMPLATES_MAX },
    },
  })
})

test('reports a creation refused by the template counter as the template limit', async () => {
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    writeError: cancelled('None', 'None', 'ConditionalCheckFailed', 'None'),
  }))
  await expect(store.createTemplate(creation('first'))).rejects.toMatchObject({ status: 413, code: 'WeeklyReportTemplateLimit' })
})

test('answers a retried creation from its receipt, as created, without writing again', async () => {
  const sent: SentCommand[] = []
  const store = new DynamoDbProjectWeeklyReportFormStore('planning', fakeClient({
    rows: {
      // A later publication moved the template on; the receipt keeps the created version.
      'WEEKLY_REPORT_TEMPLATE#tpl': templateRow(template({ version: 2, name: 'Standard 2' })),
      'WEEKLY_REPORT_TEMPLATE_RECEIPT#tpl': receiptRow(template(), 'first'),
    },
    // The counter is full, which a retry never touches.
    writeError: cancelled('None', 'None', 'ConditionalCheckFailed', 'None'),
    sent,
  }))

  expect(await store.createTemplate(creation('first'))).toEqual(template())
  expect(transactItems(sent)).toEqual([])
  await expect(store.createTemplate(creation('second', template({ name: 'Other' }))))
    .rejects.toMatchObject({ status: 409, code: 'WeeklyReportTemplateIdempotencyConflict' })
  expect(await store.getTemplate('w', 'tpl')).toMatchObject({ version: 2 })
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
  const input = creation('first')

  expect(await store.createTemplate(input)).toEqual(template())
  expect(await store.createTemplate(input)).toEqual(template())
  const failure = store.createTemplate(creation('second', template({ name: 'Other' })))
  await expect(failure).rejects.toMatchObject({ status: 409, code: 'WeeklyReportTemplateIdempotencyConflict' })
  expect(await store.listTemplates('w')).toEqual([template()])
  expect(await store.listTemplates('other')).toEqual([])
})

test('in memory, concurrent creations with the same ID keep the first and refuse the other', async () => {
  const store = new InMemoryProjectWeeklyReportFormStore()

  const [first, second] = await Promise.allSettled([
    store.createTemplate(creation('first')),
    store.createTemplate(creation('second', template({ name: 'Other' }))),
  ])
  expect(first).toEqual({ status: 'fulfilled', value: template() })
  expect(second).toMatchObject({ status: 'rejected', reason: { status: 409, code: 'WeeklyReportTemplateIdempotencyConflict' } })
  expect(await store.listTemplates('w')).toEqual([template()])
})

test('in memory, a retried creation returns the created version after a publication and at the limit', async () => {
  const store = new InMemoryProjectWeeklyReportFormStore()
  await store.createTemplate(creation('first'))
  await store.publishTemplate({
    workspaceId: 'w',
    now: '2026-12-04T00:00:00.000Z',
    callerAuthorization,
    auditContext,
    previous: template(),
    next: template({ version: 2, name: 'Standard 2' }),
  })
  for (let index = 1; index < WEEKLY_REPORT_TEMPLATES_MAX; index += 1) {
    await store.createTemplate(creation(`fill-${index}`, template({ templateId: `tpl-${index}` })))
  }

  await expect(store.createTemplate(creation('over', template({ templateId: 'tpl-over' }))))
    .rejects.toMatchObject({ status: 413, code: 'WeeklyReportTemplateLimit' })
  expect(await store.createTemplate(creation('first'))).toEqual(template())
  expect(await store.getTemplate('w', 'tpl')).toMatchObject({ version: 2, name: 'Standard 2' })
})
