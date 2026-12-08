import {
  createApiTestHarness,
} from './test-support/api-test-harness'
const {
  app,
  configureFakeProjectClients,
  createFakeWorkItemConfigurationClient,
  createTeamIssuesFake,
  createTestWorkItemConfiguration,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()
import { withWorkItemKeyCounter } from './test-support/work-item-key-allocation'
import {
  DynamoDbTeamIssuesClient,
} from '../modules/work-items'
import {
  createProductionAutomationDependencies,
} from '../app/composition/api-dependencies'
import type { TriageCompositionClient } from '../app/composition/app-dependencies'
import {
  resolveRequestClientKey,
} from './api-router'
import type {
  RequestIntakeClient,
} from '../modules/request-intake'
import {
  createFormTriageEntryId,
  RequestIntakeError,
} from '../modules/request-intake'
import {
  createTriageCapabilities,
  TriageError,
} from '../modules/triage'
import type { AutomationEvent } from '../modules/automation'
import { redactExpiredTriageEntry } from '../modules/triage/domain/triage-entry'
import {
  createWorkspaceSearchDocument,
  DynamoDbWorkspaceSearchClient,
} from '../modules/workspace-search/workspace-search'
import type { CreateTeamIssueRequestBody, TeamIssueResponseItem } from '../modules/work-items'
import type {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import type {
  DynamoDBDocumentClient,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import type {
  AutomationExecution,
  AutomationRule,
  AutomationTemplate,
  PublicRequestForm,
  RequestForm,
  RequestFormDraft,
  RequestSubmission,
  RequestSubmissionActionInput,
  RecurringWork,
  TriageEntry,
  WorkItemConfiguration,
} from '@mukuroji/contracts'
import {
  AUTOMATION_SCHEMA_VERSION,
  REQUEST_FORM_SCHEMA_VERSION,
  REQUEST_SUBMISSION_SCHEMA_VERSION,
  TRIAGE_ENTRY_SCHEMA_VERSION,
  DEFAULT_WORK_ITEM_TYPE,
  WORK_ITEM_SCHEMA_VERSION,
  createDefaultUnscheduledWorkItemSchedule,
} from '@mukuroji/contracts'
import {
  afterEach,
  expect,
  test,
} from 'bun:test'

afterEach(() => {
  resetTestApp()
})

/**
 * Creates a rejected operation for a Request Intake capability that a test did not configure.
 *
 * @param operation - Port method that must not be reached by the focused test.
 * @returns A fail-fast async implementation compatible with any Request Intake method.
 */
function createUnexpectedRequestIntakeCall(
  operation: keyof RequestIntakeClient,
): () => Promise<never> {
  return async () => {
    throw new Error(`Unexpected RequestIntakeClient call: ${operation}`)
  }
}

/**
 * Creates a complete Request Intake test port with explicit focused overrides.
 *
 * @param overrides - Capabilities exercised by the focused test.
 * @returns A network-free client that rejects every unconfigured capability.
 */
function createRequestIntakeClient(
  overrides: Readonly<Partial<RequestIntakeClient>>,
): RequestIntakeClient {
  return {
    listForms: createUnexpectedRequestIntakeCall('listForms'),
    listCurrentPublishedFormVersions: createUnexpectedRequestIntakeCall(
      'listCurrentPublishedFormVersions',
    ),
    getForm: createUnexpectedRequestIntakeCall('getForm'),
    createForm: createUnexpectedRequestIntakeCall('createForm'),
    updateForm: createUnexpectedRequestIntakeCall('updateForm'),
    publishForm: createUnexpectedRequestIntakeCall('publishForm'),
    resolveLink: createUnexpectedRequestIntakeCall('resolveLink'),
    getPublicForm: createUnexpectedRequestIntakeCall('getPublicForm'),
    createAttachmentUpload: createUnexpectedRequestIntakeCall(
      'createAttachmentUpload',
    ),
    submit: createUnexpectedRequestIntakeCall('submit'),
    listSubmissions: createUnexpectedRequestIntakeCall('listSubmissions'),
    getSubmission: createUnexpectedRequestIntakeCall('getSubmission'),
    applyAction: createUnexpectedRequestIntakeCall('applyAction'),
    completeConversion: createUnexpectedRequestIntakeCall('completeConversion'),
    getRequesterThread: createUnexpectedRequestIntakeCall('getRequesterThread'),
    replyToThread: createUnexpectedRequestIntakeCall('replyToThread'),
    listRequesterSubmissions: createUnexpectedRequestIntakeCall('listRequesterSubmissions'),
    getRequesterSubmission: createUnexpectedRequestIntakeCall('getRequesterSubmission'),
    replyAsRequester: createUnexpectedRequestIntakeCall('replyAsRequester'),
    ingestEmail: createUnexpectedRequestIntakeCall('ingestEmail'),
    createAttachmentAccess: createUnexpectedRequestIntakeCall(
      'createAttachmentAccess',
    ),
    ...overrides,
  }
}

/**
 * Creates Automation port proxies that expose only the references needed by configuration usage tests.
 *
 * @param recurringWorks - Recurring definitions returned to the API under test.
 * @param templates - Immutable Work Item templates returned to the API under test.
 * @param rules - Automation rules returned to the API under test.
 * @returns Automation ports backed by the production method surface and test-owned reads.
 */
function createAutomationConfigurationUsageDependencies(
  recurringWorks: readonly RecurringWork[],
  templates: readonly AutomationTemplate[],
  rules: readonly AutomationRule[] = [],
  options: {
    /** Immutable rule versions retained by non-terminal execution fixtures. */
    pinnedRules?: readonly AutomationRule[]
    /** Non-terminal executions and their durable trigger events. */
    executions?: readonly {
      execution: AutomationExecution
      event: AutomationEvent
    }[]
    /** Automation definition revision returned for the configuration fence. */
    automationDefinitionRevision?: number
  } = {},
) {
  const production = createProductionAutomationDependencies()
  const pinnedRules = options.pinnedRules ?? []
  const executionEvents = new Map(
    (options.executions ?? []).map(({ execution, event }) => [execution.id, event]),
  )
  const ruleTemplates = new Proxy(production.ruleTemplates, {
    get(target, property, receiver) {
      if (property === 'listRules') {
        return async (_workspaceId: string) => [...rules]
      }
      if (property === 'getTemplateVersion') {
        return async (_workspaceId: string, templateId: string, version: number) =>
          templates.find((template) => template.id === templateId && template.version === version)
      }
      if (property === 'getRuleVersion') {
        return async (_workspaceId: string, ruleId: string, version: number) =>
          pinnedRules.find((rule) => rule.id === ruleId && rule.version === version)
      }
      if (property === 'getAutomationDefinitionRevision') {
        return async () => options.automationDefinitionRevision ?? 0
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const recurringSchedules = new Proxy(production.recurringSchedules, {
    get(target, property, receiver) {
      if (property === 'listRecurringWorks') {
        return async (_workspaceId: string) => [...recurringWorks]
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const executions = new Proxy(production.executions, {
    get(target, property, receiver) {
      if (property === 'listExecutions') {
        return async (query: { status?: AutomationExecution['status'] }) => ({
          executions: (options.executions ?? [])
            .map(({ execution }) => execution)
            .filter((execution) => query.status === undefined || execution.status === query.status),
        })
      }
      if (property === 'getExecutionEvent') {
        return async (_workspaceId: string, executionId: string) => executionEvents.get(executionId)
      }
      return Reflect.get(target, property, receiver)
    },
  })
  return { executions, recurringSchedules, ruleTemplates }
}

/** Creates a valid Work Item Automation template fixture for configuration usage tests. */
function createWorkItemAutomationTemplate(
  templateId: string,
  workItemTypeId: string,
): AutomationTemplate {
  const timestamp = '2026-07-16T00:00:00.000Z'
  return {
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    id: templateId,
    workspaceId: 'workspace-1',
    kind: 'work-item',
    name: 'Incident template',
    enabled: true,
    version: 1,
    revision: 1,
    payload: {
      assigneeUserId: 'demo@example.com',
      schedule: createDefaultUnscheduledWorkItemSchedule(),
      title: 'Incident from Automation',
      teamId: 'core-team',
      workItemTypeId,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

/** Creates an enabled recurring Work fixture pinned to a Work Item template. */
function createRecurringWorkUsageFixture(templateId: string): RecurringWork {
  const timestamp = '2026-07-16T00:00:00.000Z'
  return {
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    id: 'recurring-incident',
    workspaceId: 'workspace-1',
    teamId: 'core-team',
    name: 'Recurring incident',
    enabled: true,
    version: 1,
    revision: 1,
    templateId,
    templateVersion: 1,
    schedule: {
      frequency: 'daily',
      interval: 1,
      timeZone: 'UTC',
      localTime: '09:00',
      startDate: '2026-07-01',
      catchUpPolicy: 'skip',
    },
    nextRunAt: '2026-07-17T09:00:00.000Z',
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

/** Creates an enabled Automation rule with a pinned Work Item create action. */
function createAutomationRuleUsageFixture(templateId: string): AutomationRule {
  const timestamp = '2026-07-16T00:00:00.000Z'
  return {
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    id: 'rule-incident',
    workspaceId: 'workspace-1',
    name: 'Create incident',
    enabled: true,
    version: 1,
    revision: 1,
    trigger: { type: 'status' },
    conditions: [],
    actions: [{ type: 'create', templateId, templateVersion: 1 }],
    retryPolicy: {
      maxAttempts: 3,
      initialDelayMs: 1_000,
      backoffMultiplier: 2,
      maxDelayMs: 60_000,
    },
    rateLimit: { maxExecutions: 10, windowSeconds: 60 },
    allowReentry: false,
    maxChainDepth: 8,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

const draft = {
  definition: {
    defaultLocale: 'ja',
    supportedLocales: ['ja'],
    title: { ja: 'Request' },
    sections: [{
      id: 'main',
      title: { ja: 'Request details' },
      fields: [{
        id: 'title',
        type: 'short-text',
        label: { ja: 'Title' },
        validation: { required: true },
      }],
    }],
    confirmation: {
      message: { ja: 'Request received.' },
    },
  },
  routing: {
    defaultTarget: {
      teamId: 'core-team',
      assigneeUserId: 'demo@example.com',
      priority: 'medium',
      dueDateOffsetDays: 1,
    },
    rules: [],
    mapping: { titleFieldId: 'title' },
  },
} satisfies RequestFormDraft

const requestForm = {
  id: 'form-1',
  name: 'Request',
  scope: { type: 'team', teamId: 'core-team' },
  status: 'draft',
  revision: 1,
  draft,
  publishedVersions: [],
  link: {
    linkId: 'link-1',
    token: 'L'.repeat(43),
    accessMode: 'public',
  },
  createdAt: '2026-07-16T00:00:00.000Z',
  updatedAt: '2026-07-16T00:00:00.000Z',
  capabilities: {
    canEdit: true,
    canPublish: true,
    canManageLink: true,
  },
} satisfies RequestForm

/** Stable instant used by Request/Triage composition fixtures. */
const TRIAGE_NOW = '2026-08-09T00:00:00.000Z'

/**
 * Creates a canonical Request submission for Request action route tests.
 *
 * @param overrides - Submission fields changed for one scenario.
 * @returns A complete Request submission.
 */
function createRequestSubmission(
  overrides: Partial<RequestSubmission> = {},
): RequestSubmission {
  const routingTarget = {
    teamId: 'core-team',
    projectId: 'refero',
    workflowStatusId: 'todo',
    assigneeUserId: 'demo@example.com',
    priority: 'medium' as const,
    dueDateOffsetDays: 1,
  }
  return {
    schemaVersion: REQUEST_SUBMISSION_SCHEMA_VERSION,
    id: 'request-legacy-1',
    receiptId: 'receipt-legacy-1',
    formId: requestForm.id,
    formVersion: 1,
    formSnapshot: {
      schemaVersion: REQUEST_FORM_SCHEMA_VERSION,
      formId: requestForm.id,
      version: 1,
      snapshot: {
        definition: draft.definition,
        routing: {
          defaultTarget: routingTarget,
          rules: [],
          mapping: { titleFieldId: 'title' },
        },
      },
      createdBy: 'demo@example.com',
      createdAt: TRIAGE_NOW,
    },
    status: 'received',
    source: 'web',
    revision: 1,
    locale: 'ja',
    answers: { title: 'Legacy request title' },
    attachments: [],
    routingTarget,
    workItemMapping: { titleFieldId: 'title' },
    duplicateCandidateIds: [],
    messages: [],
    events: [{
      id: 'request-submitted-legacy',
      type: 'submitted',
      actorId: 'requester',
      summary: 'Request was submitted.',
      createdAt: TRIAGE_NOW,
    }],
    createdAt: TRIAGE_NOW,
    updatedAt: TRIAGE_NOW,
    capabilities: {
      canAssign: true,
      canRequestMoreInfo: true,
      canReject: true,
      canMarkDuplicate: true,
      canConvert: true,
    },
    ...overrides,
  }
}

/**
 * Creates the deterministic Form Triage Entry paired with a Request submission.
 *
 * @param submission - Source Request submission.
 * @param overrides - Entry fields changed for one scenario.
 * @returns A canonical pending Form Triage Entry.
 */
function createFormTriageEntry(
  submission: RequestSubmission,
  overrides: Partial<TriageEntry> = {},
): TriageEntry {
  const permission = {
    visibility: 'full',
    canReply: true,
    guestVisible: false,
    checkedAt: TRIAGE_NOW,
  } satisfies TriageEntry['permission']
  return {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id: createFormTriageEntryId(submission.id),
    workspaceId: 'user#demo@example.com',
    source: {
      kind: 'form',
      sourceId: submission.id,
      formId: submission.formId,
      submissionId: submission.id,
    },
    sourcePreview: {
      title: 'Legacy request title',
      body: '',
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: { displayName: 'Requester', guest: true },
    receivedAt: TRIAGE_NOW,
    lastActivityAt: TRIAGE_NOW,
    state: 'pending',
    routing: { reason: 'Form default.', candidates: [] },
    teamId: 'core-team',
    projectId: 'refero',
    ownerUserId: 'demo@example.com',
    permission,
    retention: { expiresAt: '2027-08-09T00:00:00.000Z' },
    capabilities: createTriageCapabilities({ state: 'pending', permission }),
    events: [],
    revision: 1,
    createdAt: TRIAGE_NOW,
    updatedAt: TRIAGE_NOW,
    ...overrides,
  }
}

/**
 * Creates a complete Triage composition fake around one deterministic Form entry.
 *
 * @param entry - Entry returned by strong and ordinary reads.
 * @param overrides - Focused operations changed by the test.
 * @returns A complete Triage composition client.
 */
function createFormTriageClient(
  entry: TriageEntry,
  overrides: Readonly<Partial<TriageCompositionClient>> = {},
): TriageCompositionClient {
  const unsupported = async () => {
    throw new Error('Unexpected Triage client call in Request Intake API test.')
  }
  return {
    listEntries: unsupported,
    getEntry: async () => entry,
    getEntryForMutation: async () => entry,
    applyAction: unsupported,
    getActionReceipt: async () => undefined,
    applyBulkAction: unsupported,
    getConfiguration: unsupported,
    getConfigurationUpdateReceipt: async () => undefined,
    updateConfiguration: unsupported,
    createManualHandoff: unsupported,
    createWebhookEntry: unsupported,
    listWorkItemSources: unsupported,
    ...overrides,
  }
}

/**
 * Creates the canonical Work Item capabilities required by a Request duplicate action.
 *
 * @returns A focused Team Issues fake with duplicate-context transaction support.
 */
function createDuplicateTargetTeamIssuesClient() {
  return createTeamIssuesFake({
    async getTeamIssueDetail() {
      return {
        issue: {
          schemaVersion: WORK_ITEM_SCHEMA_VERSION,
          revision: 1,
          id: 'canonical-duplicate-target',
          teamId: 'core-team',
          assignedProjectId: 'refero',
          title: 'Canonical duplicate target',
          assigneeUserId: 'demo@example.com',
          creatorMemberKey: 'demo@example.com',
          workflowSchemaVersion: 1,
          workflowStatusId: 'todo',
          statusCategory: 'unstarted',
          customFieldValues: {},
          relationIds: [],
          dueDate: '',
          schedule: createDefaultUnscheduledWorkItemSchedule(),
          priority: 'medium',
          createdAt: TRIAGE_NOW,
          updatedAt: TRIAGE_NOW,
          source: 'dynamodb',
        },
        comments: [],
        activity: [],
      }
    },
    createTriageDuplicateContextTransactionItems(input) {
      return {
        snapshot: {
          triageEntryId: input.entry.id,
          sourceKind: input.entry.source.kind,
          visibilityAtMerge: input.entry.permission.visibility,
          availability: 'summary-metadata',
          receivedAt: input.entry.receivedAt,
          lastActivityAt: input.entry.lastActivityAt,
          sourceRetentionExpiresAt: input.entry.retention.expiresAt,
          commentMetadataCount: input.entry.sourcePreview.commentCount,
          attachmentMetadataCount: input.entry.sourcePreview.attachmentCount,
          watcherMetadataCount: input.entry.sourcePreview.watcherCount,
          events: [],
          mergedAt: input.mergedAt,
        },
        transactItems: [{
          ConditionCheck: {
            TableName: 'WorkItemsTable',
            Key: { id: input.workItemId },
            ConditionExpression: '#revision = :expectedRevision',
            ExpressionAttributeValues: {
              ':expectedRevision': input.expectedWorkItemRevision,
            },
          },
        }],
      }
    },
  })
}

test('does not trust forwarded request rate-limit sources without a configured proxy', async () => {
  const clientKeys: string[] = []
  const overrides = {
    async resolveLink() {
      return {
        workspaceId: 'workspace-1',
        formId: 'form-1',
        accessMode: 'public',
        tokenDigest: 'link-digest',
      }
    },
    async getPublicForm(_resolution, context) {
      clientKeys.push(context.clientKey)
      return {
        schemaVersion: 1,
        formId: 'form-1',
        version: 1,
        accessMode: 'public',
        definition: draft.definition,
        submissionSession: {
          token: 'S'.repeat(43),
          expiresAt: '2026-07-16T00:15:00.000Z',
          minimumSubmitAt: '2026-07-16T00:00:01.000Z',
        },
      } satisfies PublicRequestForm
    },
  } satisfies Pick<RequestIntakeClient, 'getPublicForm' | 'resolveLink'>
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient(overrides),
  })

  for (const userAgent of ['agent-one', 'agent-two']) {
    const response = await app.request(`/api/request-intake/${'L'.repeat(43)}`, {
      headers: {
        'User-Agent': userAgent,
        'X-Forwarded-For': '203.0.113.10',
      },
    })
    expect(response.status).toBe(200)
  }

  expect(clientKeys).toEqual(['transport-unavailable', 'transport-unavailable'])
})

test('uses a forwarded request rate-limit source only for a configured trusted proxy', () => {
  expect(resolveRequestClientKey(
    '10.0.0.8',
    '203.0.113.10, 10.0.0.8',
    new Set(['10.0.0.8']),
  )).toBe('203.0.113.10')
  expect(resolveRequestClientKey(
    '198.51.100.20',
    '203.0.113.10',
    new Set(['10.0.0.8']),
  )).toBe('198.51.100.20')
  expect(resolveRequestClientKey(
    undefined,
    '203.0.113.10',
    new Set(['10.0.0.8']),
  )).toBe('transport-unavailable')
})

test('delegates Request Form publish revision checks to the Request Intake client', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  let publishCalls = 0
  let publishGuards: NonNullable<TransactWriteCommandInput['TransactItems']> | undefined
  const conflict = new RequestIntakeError(
    409,
    'RequestRevisionConflict',
    'Request resource revision changed.',
  )
  const overrides = {
    async getForm() {
      return requestForm
    },
    async publishForm(
      _workspaceId,
      _formId,
      _actor,
      _input,
      additionalTransactionItems,
    ) {
      publishCalls += 1
      publishGuards = additionalTransactionItems
      throw conflict
    },
  } satisfies Pick<RequestIntakeClient, 'getForm' | 'publishForm'>
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient(overrides),
  })

  const response = await app.request('/api/request-forms/form-1/publish', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expectedRevision: requestForm.revision }),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({
    code: 'RequestRevisionConflict',
    message: 'Request resource revision changed.',
  })
  expect(publishCalls).toBe(1)
  expect(publishGuards).toHaveLength(4)
  expect(publishGuards?.every((item) => item.ConditionCheck?.TableName === 'mukuroji-work-item-configuration-local'))
    .toBe(true)
})

test('rejects a Request Form mapping that is unavailable to a routed Work Item Type', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  configuration.customFields = [{
    id: 'summary',
    name: 'Summary',
    type: 'text',
    sortOrder: 0,
    required: false,
  }]
  configuration.workItemTypes = [{
    ...DEFAULT_WORK_ITEM_TYPE,
    id: 'incident',
    name: 'Incident',
    defaultWorkflowId: configuration.workflow.id,
    customFieldIds: [],
    requiredCustomFieldIds: [],
    allowedChildTypeIds: ['incident'],
  }]
  const typedDraft: RequestFormDraft = {
    ...draft,
    definition: {
      ...draft.definition,
      sections: draft.definition.sections.map((section, index) => index === 0
        ? {
            ...section,
            fields: [...section.fields, {
              id: 'summary-answer',
              type: 'short-text',
              label: { ja: 'Summary' },
            }],
          }
        : section),
    },
    routing: {
      ...draft.routing,
      defaultTarget: {
        ...draft.routing.defaultTarget,
        workItemTypeId: 'incident',
      },
      mapping: {
        ...draft.routing.mapping,
        customFieldMappings: { 'summary-answer': 'summary' },
      },
    },
  }
  let publishCalls = 0
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async getForm() {
        return { ...requestForm, draft: typedDraft }
      },
      async publishForm() {
        publishCalls += 1
        return requestForm
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
  })

  const response = await app.request('/api/request-forms/form-1/publish', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expectedRevision: 1 }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    code: 'InvalidRequestRouting',
    message: 'Custom field "summary" is not active for Team "core-team".',
  })
  expect(publishCalls).toBe(0)
})

test('validates every Request Form routing target while reusing the Team configuration', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  let configurationReads = 0
  let publishCalls = 0
  const routedDraft: RequestFormDraft = {
    ...draft,
    routing: {
      ...draft.routing,
      rules: [{
        id: 'invalid-project-route',
        name: 'Invalid project route',
        when: {
          mode: 'all',
          conditions: [{ fieldId: 'title', operator: 'equals', value: 'route' }],
        },
        target: {
          ...draft.routing.defaultTarget,
          projectId: 'missing-project',
        },
      }],
    },
  }
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async getForm() {
        return { ...requestForm, draft: routedDraft }
      },
      async publishForm() {
        publishCalls += 1
        return requestForm
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        configurationReads += 1
        return { configuration }
      },
    }),
  })

  const response = await app.request('/api/request-forms/form-1/publish', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expectedRevision: 1 }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    code: 'InvalidRequestRouting',
    message: 'Request routing Project is inactive.',
  })
  expect(configurationReads).toBe(1)
  expect(publishCalls).toBe(0)
})

test('rejects archiving a Work Item Type referenced by a published Request Form', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const typedWorkItemType = {
    ...DEFAULT_WORK_ITEM_TYPE,
    defaultWorkflowId: currentConfiguration.workflow.id,
    id: 'incident',
    name: 'Incident',
    sortOrder: 10,
  } satisfies NonNullable<WorkItemConfiguration['workItemTypes']>[number]
  currentConfiguration.workItemTypes = [typedWorkItemType]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    workItemTypes: [{ ...typedWorkItemType, status: 'archived' }],
  }
  const publishedVersion: RequestSubmission['formSnapshot'] = {
    schemaVersion: REQUEST_FORM_SCHEMA_VERSION,
    formId: 'form-1',
    version: 1,
    snapshot: {
      ...draft,
      routing: {
        ...draft.routing,
        defaultTarget: {
          ...draft.routing.defaultTarget,
          workItemTypeId: 'incident',
        },
      },
    },
    createdBy: 'admin@example.com',
    createdAt: '2026-07-16T00:30:00.000Z',
  }
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return [publishedVersion]
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
  })
  expect(saveCompleted).toBe(false)
})

test('rejects deleting a Work Item Type referenced by a queued Request submission', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const typedWorkItemType = {
    ...DEFAULT_WORK_ITEM_TYPE,
    defaultWorkflowId: currentConfiguration.workflow.id,
    id: 'incident',
    name: 'Incident',
    sortOrder: 10,
  } satisfies NonNullable<WorkItemConfiguration['workItemTypes']>[number]
  currentConfiguration.workItemTypes = [typedWorkItemType]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    workItemTypes: currentConfiguration.workItemTypes?.filter((type) => type.id !== 'incident'),
  }
  const submission = createRequestSubmission({
    routingTarget: {
      ...createRequestSubmission().routingTarget,
      workItemTypeId: 'incident',
    },
  })
  const requestedStatuses: string[] = []
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions(_workspaceId, options) {
        requestedStatuses.push(options?.status ?? '')
        return options?.status === 'received'
          ? { submissions: [submission] }
          : { submissions: [] }
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
  })
  expect(requestedStatuses).toEqual(['received', 'triaging', 'needs-more-info'])
  expect(saveCompleted).toBe(false)
})

test('rejects archiving a Work Item Type referenced by enabled Recurring Work', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const typedWorkItemType = {
    ...DEFAULT_WORK_ITEM_TYPE,
    defaultWorkflowId: currentConfiguration.workflow.id,
    id: 'incident',
    name: 'Incident',
    sortOrder: 10,
  } satisfies NonNullable<WorkItemConfiguration['workItemTypes']>[number]
  currentConfiguration.workItemTypes = [typedWorkItemType]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    workItemTypes: [{ ...typedWorkItemType, status: 'archived' }],
  }
  const template = createWorkItemAutomationTemplate('template-recurring-incident', 'incident')
  const recurring = createRecurringWorkUsageFixture(template.id)
  const automation = createAutomationConfigurationUsageDependencies([recurring], [template])
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
    message: expect.stringContaining('Recurring Work'),
  })
  expect(saveCompleted).toBe(false)
})

test('rejects deleting a Work Item Type referenced by an enabled Automation Rule', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const typedWorkItemType = {
    ...DEFAULT_WORK_ITEM_TYPE,
    defaultWorkflowId: currentConfiguration.workflow.id,
    id: 'incident',
    name: 'Incident',
    sortOrder: 10,
  } satisfies NonNullable<WorkItemConfiguration['workItemTypes']>[number]
  currentConfiguration.workItemTypes = [typedWorkItemType]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    workItemTypes: currentConfiguration.workItemTypes?.filter((type) => type.id !== 'incident'),
  }
  const template = createWorkItemAutomationTemplate('template-rule-incident', 'incident')
  const rule = createAutomationRuleUsageFixture(template.id)
  const automation = createAutomationConfigurationUsageDependencies([], [template], [rule])
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
    message: expect.stringContaining('Automation Rule'),
  })
  expect(saveCompleted).toBe(false)
})

test('validates the complete merged Work Item payload of enabled Automation create actions', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const customField = {
    id: 'severity',
    name: 'Severity',
    type: 'text' as const,
    sortOrder: 0,
    required: false,
    projectIds: ['refero'],
  }
  currentConfiguration.customFields = [customField]
  currentConfiguration.workItemTypes = [{
    ...DEFAULT_WORK_ITEM_TYPE,
    id: 'incident',
    name: 'Incident',
    defaultWorkflowId: currentConfiguration.workflow.id,
    customFieldIds: [customField.id],
    sortOrder: 10,
  }]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    customFields: [{ ...customField, required: true }],
  }
  const template = createWorkItemAutomationTemplate('template-required-field', 'incident')
  template.payload = {
    ...template.payload,
    assignedProjectId: 'refero',
  }
  const recurring = createRecurringWorkUsageFixture(template.id)
  const automation = createAutomationConfigurationUsageDependencies([recurring], [template])
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
    message: expect.stringContaining('Recurring Work'),
  })
  expect(saveCompleted).toBe(false)
})

test('rejects enabled Automation creates assigned to an inactive Workspace member', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    inactiveWorkspaceMemberKeys: ['former@example.com'],
  })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  const template = createWorkItemAutomationTemplate('template-inactive-assignee', 'default')
  template.payload = {
    ...template.payload,
    assigneeUserId: 'former@example.com',
  }
  const recurring = createRecurringWorkUsageFixture(template.id)
  const automation = createAutomationConfigurationUsageDependencies([recurring], [template])
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, nextConfiguration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration: nextConfiguration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(configuration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
    message: expect.stringContaining('Only active non-guest Workspace members can be assigned.'),
  })
  expect(saveCompleted).toBe(false)
})

test('protects a Work Item Type referenced only by a retryable pinned Automation execution', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const currentConfiguration: WorkItemConfiguration = createTestWorkItemConfiguration('team', 'core-team')
  const typedWorkItemType = {
    ...DEFAULT_WORK_ITEM_TYPE,
    defaultWorkflowId: currentConfiguration.workflow.id,
    id: 'incident',
    name: 'Incident',
    sortOrder: 10,
  } satisfies NonNullable<WorkItemConfiguration['workItemTypes']>[number]
  currentConfiguration.workItemTypes = [typedWorkItemType]
  const candidateConfiguration: WorkItemConfiguration = {
    ...currentConfiguration,
    workItemTypes: currentConfiguration.workItemTypes?.filter((type) => type.id !== 'incident'),
  }
  const template = createWorkItemAutomationTemplate('template-pinned-execution', 'incident')
  const rule = createAutomationRuleUsageFixture(template.id)
  const execution: AutomationExecution = {
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    id: 'execution-pinned-incident',
    workspaceId: 'user#demo@example.com',
    ruleId: rule.id,
    ruleVersion: rule.version,
    triggerEventId: 'event-pinned-incident',
    status: 'failed',
    attempts: 1,
    actions: [],
    startedAt: '2026-07-16T00:00:00.000Z',
    retryable: true,
  }
  const event: AutomationEvent = {
    eventId: execution.triggerEventId,
    eventType: 'work-item.updated',
    workspaceId: execution.workspaceId,
    occurredAt: execution.startedAt,
    changes: [],
    metadata: { teamId: 'core-team' },
  }
  const automation = createAutomationConfigurationUsageDependencies([], [template], [], {
    pinnedRules: [rule],
    executions: [{ execution, event }],
  })
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    executions: automation.executions,
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration: currentConfiguration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, configuration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(candidateConfiguration),
  })

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationInUse',
    message: expect.stringContaining('Automation execution'),
  })
  expect(saveCompleted).toBe(false)
})

test('adds an Automation definition revision fence to Work Item configuration saves', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  const automation = createAutomationConfigurationUsageDependencies([], [], [], {
    automationDefinitionRevision: 7,
  })
  let usageConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']> | undefined
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: automation.recurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, nextConfiguration, compatibilityCheck) {
        const checks = await compatibilityCheck()
        if (checks !== undefined) usageConditionChecks = checks
        return { configuration: nextConfiguration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(configuration),
  })

  expect(response.status).toBe(200)
  expect(usageConditionChecks).toHaveLength(1)
  expect(usageConditionChecks?.[0]).toMatchObject({
    ConditionCheck: {
      Key: {
        recordKey: 'AUTOMATION_DEFINITION_REVISION',
        scopeKey: 'user%23demo%40example.com#automation',
      },
      ExpressionAttributeValues: {
        ':revision': 7,
      },
    },
  })
})

test('returns dependency unavailable when published Request Forms cannot be inspected', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        throw new RequestIntakeError(
          503,
          'RequestRoutingUnavailable',
          'Request Intake storage is unavailable.',
        )
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, nextConfiguration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration: nextConfiguration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(configuration),
  })

  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationDependencyUnavailable',
  })
  expect(saveCompleted).toBe(false)
})

test('returns dependency unavailable without exposing Automation storage errors', async () => {
  configureFakeProjectClients(true, { workspaceRole: 'owner' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  const automation = createAutomationConfigurationUsageDependencies([], [])
  const unavailableRecurringSchedules = new Proxy(automation.recurringSchedules, {
    get(target, property, receiver) {
      if (property === 'listRecurringWorks') {
        return async () => {
          throw new Error('raw automation storage failure')
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
  let saveCompleted = false
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({
      async listCurrentPublishedFormVersions() {
        return []
      },
      async listSubmissions() {
        return { submissions: [] }
      },
    }),
    recurringSchedules: unavailableRecurringSchedules,
    ruleTemplates: automation.ruleTemplates,
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async saveTeamConfiguration(_workspaceId, _teamId, nextConfiguration, compatibilityCheck) {
        await compatibilityCheck()
        saveCompleted = true
        return { configuration: nextConfiguration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async getTeamIssues() {
        return { teamId: 'core-team', issues: [] }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/work-item-configuration', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(configuration),
  })

  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({
    code: 'WorkItemConfigurationDependencyUnavailable',
    message: 'Automation definitions could not be inspected is incompatible with this configuration: Automation references could not be inspected.',
  })
  expect(saveCompleted).toBe(false)
})

test('commits a Request conversion pointer in the same transaction as its canonical Work Item', async () => {
  let transactionItems: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      // The deterministic Request conversion ID is checked before a key is allocated.
      if (command.constructor.name === 'GetCommand') return {}
      if (command.constructor.name === 'TransactWriteCommand') {
        transactionItems = command.input.TransactItems as Array<Record<string, unknown>>
        return {}
      }
      throw new Error(`Unexpected command: ${command.constructor.name}`)
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'work-items-table',
    'events-table',
    withWorkItemKeyCounter(documentClient),
    { send: async () => ({}) } as unknown as DynamoDBClient,
    false,
  )

  const response = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Request-created Work Item',
      assigneeUserId: 'member@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: {
        calendarPolicy: {
          holidays: [],
          timeZone: 'UTC',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        },
        dueDate: '2026-07-31',
        mode: 'due-date',
      },
      priority: 'medium',
    },
    'admin@example.com',
    undefined,
    {
      tableName: 'request-intake-table',
      scopeKey: 'WORKSPACE#workspace-1',
      recordKey: 'SUBMISSION#req_20260716_atomic',
      expectedRevision: 3,
      actorId: 'admin@example.com',
      submissionId: 'req_20260716_atomic',
      events: [],
    },
  )

  expect(response.issue.sourceRequestId).toBe('req_20260716_atomic')
  expect(response.issue.id).toBe('request-req-20260716-atomic')
  expect(response.issue.key).toBe('CT-1')
  expect(transactionItems).toHaveLength(6)
  expect(transactionItems[5]).toMatchObject({
    Put: {
      TableName: 'work-items-table',
      Item: {
        entryType: 'work-item-member-index',
        memberKey: 'member@example.com',
        workItemId: 'request-req-20260716-atomic',
      },
    },
  })
  expect(transactionItems[0]).toMatchObject({
    Put: {
      TableName: 'work-items-table',
      Item: { sourceRequestId: 'req_20260716_atomic', key: 'CT-1' },
    },
  })
  expect(transactionItems[4]).toMatchObject({
    Put: {
      TableName: 'work-items-table',
      Item: {
        entryType: 'work-item-key',
        key: 'CT-1',
        teamId: 'core-team',
        workItemId: 'request-req-20260716-atomic',
      },
      ConditionExpression: 'attribute_not_exists(issueId)',
    },
  })
  expect(transactionItems[2]).toMatchObject({
    Update: {
      TableName: 'request-intake-table',
      Key: {
        scopeKey: 'WORKSPACE#workspace-1',
        recordKey: 'SUBMISSION#req_20260716_atomic',
      },
      ConditionExpression:
        '#revision = :expectedRevision AND (#status = :received OR #status = :triaging OR #status = :needsMoreInfo)',
      ExpressionAttributeValues: {
        ':expectedRevision': 3,
        ':converted': 'converted',
        ':workItem': {
          teamId: 'core-team',
          workItemId: response.issue.id,
        },
      },
    },
  })
  expect(transactionItems[3]).toMatchObject({
    Put: {
      TableName: 'request-intake-table',
      Item: {
        entryType: 'submission-event',
        scopeKey: 'WORKSPACE#workspace-1',
        recordKey: expect.stringMatching(
          /^SUBMISSION_EVENT#req_20260716_atomic#/u,
        ),
        submissionId: 'req_20260716_atomic',
        type: 'converted',
        actorId: 'admin@example.com',
      },
      ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
    },
  })
})

test('does not copy expired Form answers during Request conversion', async () => {
  const submission = createRequestSubmission({
    answers: { title: 'Expired source answer' },
  })
  const entry = redactExpiredTriageEntry(
    createFormTriageEntry(submission, {
      retention: { expiresAt: '2026-08-08T00:00:00.000Z' },
    }),
    TRIAGE_NOW,
  )
  let createdInput: CreateTeamIssueRequestBody | undefined
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => submission,
      completeConversion: async () => ({
        ...submission,
        status: 'converted',
        revision: submission.revision + 1,
        workItem: {
          teamId: 'core-team',
          workItemId: 'retained-work-item',
          projectId: 'refero',
        },
      }),
    }),
    teamIssues: createTeamIssuesFake({
      async createTeamIssue(
        _directoryId,
        teamId,
        input,
        actorUserId,
        _auditContext,
        _requestConversion,
        _triageAcceptance,
      ) {
        createdInput = input
        const statusCategory = input.statusCategory === 'backlog' ||
          input.statusCategory === 'unstarted' ||
          input.statusCategory === 'started' ||
          input.statusCategory === 'completed' ||
          input.statusCategory === 'canceled'
          ? input.statusCategory
          : 'unstarted'
        const priority = input.priority === 'low' || input.priority === 'medium' || input.priority === 'high'
          ? input.priority
          : 'medium'
        return {
          issue: {
            schemaVersion: WORK_ITEM_SCHEMA_VERSION,
            revision: 1,
            id: 'retained-work-item',
            teamId,
            ...(typeof input.assignedProjectId === 'string'
              ? { assignedProjectId: input.assignedProjectId }
              : {}),
            title: String(input.title),
            assigneeUserId: String(input.assigneeUserId),
            creatorMemberKey: actorUserId,
            workflowSchemaVersion: 1,
            workflowStatusId: typeof input.workflowStatusId === 'string'
              ? input.workflowStatusId
              : 'todo',
            statusCategory,
            customFieldValues: {},
            relationIds: [],
            dueDate: '',
            schedule: createDefaultUnscheduledWorkItemSchedule(),
            priority,
            createdAt: TRIAGE_NOW,
            updatedAt: TRIAGE_NOW,
            source: 'dynamodb',
          },
        }
      },
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'legacy-expired-conversion',
      },
      body: JSON.stringify({ action: 'convert', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(createdInput).toMatchObject({
    title: 'Retained source',
    customFieldValues: {},
  })
  expect(createdInput?.description).toBeUndefined()
  expect(createdInput?.title).not.toBe('Expired source answer')
})

test('projects a replayed conversion with the relations stored now instead of none', async () => {
  for (const idempotentReplay of [false, true]) {
    const submission = createRequestSubmission()
    const entry = createFormTriageEntry(submission)
    const projected: string[] = []
    let storedIssue: TeamIssueResponseItem | undefined
    configureFakeProjectClients(true, {
      workspaceRole: 'owner',
      projectAccesses: [{ projectId: 'refero', role: 'manager' }],
    })
    setTestAppDependencies({
      triage: createFormTriageClient(entry),
      requestIntake: createRequestIntakeClient({
        getSubmission: async () => submission,
        completeConversion: async () => ({
          ...submission,
          status: 'converted',
          revision: submission.revision + 1,
          workItem: { teamId: 'core-team', workItemId: 'converted-work-item', projectId: 'refero' },
        }),
      }),
      teamIssues: createTeamIssuesFake({
        async createTeamIssue(_directoryId, teamId, input, actorUserId) {
          storedIssue = {
            schemaVersion: WORK_ITEM_SCHEMA_VERSION,
            revision: 1,
            id: 'converted-work-item',
            teamId,
            assignedProjectId: 'refero',
            title: String(input.title),
            assigneeUserId: String(input.assigneeUserId),
            creatorMemberKey: actorUserId,
            workflowSchemaVersion: 1,
            workflowStatusId: 'todo',
            statusCategory: 'unstarted',
            customFieldValues: {},
            relationIds: [],
            dueDate: '',
            schedule: createDefaultUnscheduledWorkItemSchedule(),
            priority: 'medium',
            createdAt: TRIAGE_NOW,
            updatedAt: TRIAGE_NOW,
            source: 'dynamodb',
          }
          return { issue: storedIssue, idempotentReplay }
        },
        // A replay is repaired from the Work Item as stored now.
        async getTeamIssueDetail() {
          if (!storedIssue) throw new Error('The Work Item was not stored.')
          return { issue: storedIssue, activity: [] }
        },
      }),
      workItemConfigurations: createFakeWorkItemConfigurationClient({
        async listRelations(_workspaceId, _teamId, workItemId) {
          return {
            relations: [{ sourceWorkItemId: workItemId, targetWorkItemId: 'related-work-item', type: 'blocks' }],
            graphRevision: 2,
          }
        },
      }),
      workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    })

    const response = await app.request(
      `/api/request-submissions/${submission.id}/actions`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'Idempotency-Key': `conversion-projection-${idempotentReplay}`,
        },
        body: JSON.stringify({ action: 'convert', expectedRevision: 1 }),
      },
    )

    expect(response.status).toBe(200)
    // A new Work Item has no relations yet; a replay reads the relations stored since.
    expect(projected).toEqual([
      `team/core-team/issue/converted-work-item ${idempotentReplay ? 'blocks:related-work-item' : ''}`,
    ])
  }
})

test('restores the projection of an already converted Request without converting it again', async () => {
  const submission = {
    ...createRequestSubmission(),
    status: 'converted' as const,
    workItem: { teamId: 'core-team', workItemId: 'converted-work-item', projectId: 'refero' },
  }
  const projected: string[] = []
  const creates: string[] = []
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    requestIntake: createRequestIntakeClient({ getSubmission: async () => submission }),
    teamIssues: createTeamIssuesFake({
      async createTeamIssue(_directoryId, teamId) {
        creates.push(teamId)
        throw new Error('A converted Request must not be converted again.')
      },
      async getTeamIssueDetail(_directoryId, teamId, issueId) {
        return {
          issue: {
            schemaVersion: WORK_ITEM_SCHEMA_VERSION,
            revision: 2,
            id: issueId,
            teamId,
            assignedProjectId: 'refero',
            title: 'Converted request',
            assigneeUserId: 'demo@example.com',
            creatorMemberKey: 'demo@example.com',
            workflowSchemaVersion: 1,
            workflowStatusId: 'todo',
            statusCategory: 'unstarted',
            customFieldValues: {},
            relationIds: [],
            dueDate: '',
            schedule: createDefaultUnscheduledWorkItemSchedule(),
            priority: 'medium',
            createdAt: TRIAGE_NOW,
            updatedAt: TRIAGE_NOW,
            source: 'dynamodb',
          },
          activity: [],
        }
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async listRelations(_workspaceId, _teamId, workItemId) {
        return {
          relations: [{ sourceWorkItemId: workItemId, targetWorkItemId: 'related-work-item', type: 'blocks' }],
          graphRevision: 2,
        }
      },
    }),
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'converted-projection',
      },
      body: JSON.stringify({ action: 'convert', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(creates).toEqual([])
  expect(projected).toEqual(['team/core-team/issue/converted-work-item blocks:related-work-item'])
})

/** Workspace Search client that records which documents a request projects. */
class RecordingWorkspaceSearchClient extends DynamoDbWorkspaceSearchClient {
  /** Entity ID and relation IDs of each document projected so far. */
  private readonly projected: string[]

  /**
   * Creates a client that never touches a table.
   *
   * @param projected - List that receives each projected document's entity and relation IDs.
   */
  constructor(projected: string[]) {
    super('recording-workspace-search', undefined, undefined, false)
    this.projected = projected
  }

  /**
   * Records the projected document instead of writing it.
   *
   * @param input - Document to project.
   * @returns The document as it would be stored.
   */
  override async upsertDocument(input: Parameters<DynamoDbWorkspaceSearchClient['upsertDocument']>[0]) {
    const document = createWorkspaceSearchDocument(input)
    this.projected.push(`${document.entityId} ${(document.relationIds ?? []).join(',')}`)
    return document
  }
}

test('uses the selected Work Item Type initial status when routing status is not in its workflow', async () => {
  const submission = createRequestSubmission()
  const entry = createFormTriageEntry(submission)
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  configuration.workflows = [{
    id: 'incident-workflow',
    name: 'Incident workflow',
    initialStatusId: 'incident-open',
    statuses: [{
      id: 'incident-open',
      name: 'Open',
      category: 'unstarted',
      sortOrder: 10,
    }],
    transitions: [],
  }]
  configuration.workItemTypes = [{
    ...DEFAULT_WORK_ITEM_TYPE,
    id: 'incident',
    name: 'Incident',
    defaultWorkflowId: 'incident-workflow',
    allowedChildTypeIds: ['incident'],
    sortOrder: 10,
  }]
  let createdInput: CreateTeamIssueRequestBody | undefined
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => submission,
      completeConversion: async () => ({
        ...submission,
        status: 'converted',
        revision: submission.revision + 1,
        workItem: {
          teamId: 'core-team',
          workItemId: 'incident-work-item',
          projectId: 'refero',
        },
      }),
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
    teamIssues: createTeamIssuesFake({
      async createTeamIssue(
        _directoryId,
        teamId,
        input,
        actorUserId,
      ) {
        createdInput = input
        return {
          issue: {
            schemaVersion: WORK_ITEM_SCHEMA_VERSION,
            revision: 1,
            id: 'incident-work-item',
            teamId,
            assignedProjectId: 'refero',
            title: String(input.title),
            assigneeUserId: String(input.assigneeUserId),
            creatorMemberKey: actorUserId,
            workflowSchemaVersion: 1,
            workflowStatusId: String(input.workflowStatusId),
            statusCategory: 'unstarted',
            customFieldValues: {},
            relationIds: [],
            dueDate: '',
            schedule: createDefaultUnscheduledWorkItemSchedule(),
            priority: 'medium',
            createdAt: TRIAGE_NOW,
            updatedAt: TRIAGE_NOW,
            source: 'dynamodb',
          },
        }
      },
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'typed-workflow-conversion',
      },
      body: JSON.stringify({
        action: 'convert',
        expectedRevision: 1,
        workItemTypeId: 'incident',
      }),
    },
  )

  expect(response.status).toBe(200)
  expect(createdInput).toMatchObject({
    workItemTypeId: 'incident',
    workflowStatusId: 'incident-open',
  })

  const explicitStatusResponse = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'typed-workflow-explicit-status-conversion',
      },
      body: JSON.stringify({
        action: 'convert',
        expectedRevision: 1,
        workItemTypeId: 'incident',
        target: { workflowStatusId: 'incident-open' },
      }),
    },
  )

  expect(explicitStatusResponse.status).toBe(200)
  expect(createdInput?.workflowStatusId).toBe('incident-open')
})

test.each([
  {
    name: 'assign',
    body: {
      action: 'assign' as const,
      expectedRevision: 1,
      assigneeUserId: 'sato@example.com',
    },
    expectedTriageState: 'pending',
    expectedTransactionItems: 7,
  },
  {
    name: 'unassign',
    body: {
      action: 'assign' as const,
      expectedRevision: 1,
      assigneeUserId: null,
    },
    expectedTriageState: 'pending',
    expectedTransactionItems: 6,
  },
  {
    name: 'request-more-info',
    body: {
      action: 'request-more-info' as const,
      expectedRevision: 1,
      message: 'Please provide an exact timestamp.',
    },
    expectedTriageState: 'needs-information',
    expectedTransactionItems: 3,
  },
  {
    name: 'reject',
    body: {
      action: 'reject' as const,
      expectedRevision: 1,
      reason: 'This request is outside our support scope.',
    },
    expectedTriageState: 'declined',
    expectedTransactionItems: 3,
  },
])('commits Request $name and matching Triage transition together', async ({
  body,
  expectedTriageState,
  expectedTransactionItems,
}) => {
  const submission = createRequestSubmission()
  const entry = createFormTriageEntry(submission)
  let receivedAction: unknown
  let receivedTransactionItems:
    NonNullable<TransactWriteCommandInput['TransactItems']> | undefined
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => submission,
      applyAction: async (
        _workspaceId,
        _submissionId,
        _actor,
        input,
        additionalTransactionItems,
      ) => {
        receivedAction = input
        receivedTransactionItems = additionalTransactionItems
        return submission
      },
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': `legacy-${body.action}`,
        'X-Correlation-Id': `legacy-${body.action}-correlation`,
      },
      body: JSON.stringify(body),
    },
  )

  const responseCorrelationId = response.headers.get('X-Correlation-Id')
  expect(response.status).toBe(200)
  expect(responseCorrelationId).toBeString()
  expect(receivedAction).toEqual(body)
  expect(receivedTransactionItems).toHaveLength(expectedTransactionItems)
  const triageUpdate = receivedTransactionItems?.find((item) =>
    item.Update?.ConditionExpression === '#revision = :expectedRevision AND teamId = :teamId'
  )
  expect(triageUpdate?.Update).toMatchObject({
    ConditionExpression: '#revision = :expectedRevision AND teamId = :teamId',
    ExpressionAttributeValues: {
      ':expectedRevision': 1,
      ':state': expectedTriageState,
      ':entry': {
        id: entry.id,
        state: expectedTriageState,
        revision: 2,
      },
    },
  })
  const triageReceipt = receivedTransactionItems?.find((item) =>
    item.Put?.Item?.entryType === 'triage-operation-receipt'
  )
  expect(triageReceipt?.Put?.Item).toMatchObject({
    entryType: 'triage-operation-receipt',
    entryId: entry.id,
    resultRevision: 2,
  })
  if (body.action === 'assign') {
    const assignmentAudit = receivedTransactionItems?.find((item) =>
      item.Put?.Item?.eventType === 'triage.assigned'
    )
    expect(assignmentAudit?.Put?.Item).toMatchObject({
      correlationId: responseCorrelationId,
      eventType: 'triage.assigned',
      entity: { type: 'triage-entry', id: entry.id },
      metadata: {
        teamId: entry.teamId,
        triageEntryId: entry.id,
        notificationCandidates: body.assigneeUserId
          ? [{
              memberKey: body.assigneeUserId,
              reason: 'triage-assignment',
            }]
          : [],
      },
      outboxStatus: 'pending',
      sourceDetails: {
        method: 'POST',
        route: `/api/request-submissions/${submission.id}/actions`,
      },
    })
  }
})

test('commits a Request duplicate and canonical Triage source association together', async () => {
  const submission = createRequestSubmission()
  const duplicateTarget = createRequestSubmission({
    id: 'request-duplicate-target',
    receiptId: 'receipt-duplicate-target',
    status: 'converted',
    revision: 2,
    workItem: {
      teamId: 'core-team',
      workItemId: 'canonical-duplicate-target',
      projectId: 'refero',
    },
  })
  const entry = createFormTriageEntry(submission)
  let receivedTransactionItems:
    NonNullable<TransactWriteCommandInput['TransactItems']> | undefined
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    teamIssues: createDuplicateTargetTeamIssuesClient(),
    requestIntake: createRequestIntakeClient({
      getSubmission: async (_workspaceId, submissionId) =>
        submissionId === duplicateTarget.id ? duplicateTarget : submission,
      applyAction: async (
        _workspaceId,
        _submissionId,
        _actor,
        _input,
        additionalTransactionItems,
      ) => {
        receivedTransactionItems = additionalTransactionItems
        return submission
      },
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'legacy-mark-duplicate',
      },
      body: JSON.stringify({
        action: 'mark-duplicate',
        expectedRevision: 1,
        duplicateOfSubmissionId: duplicateTarget.id,
      }),
    },
  )

  expect(response.status).toBe(200)
  expect(receivedTransactionItems).toHaveLength(5)
  expect(receivedTransactionItems?.[0]?.ConditionCheck).toMatchObject({
    TableName: 'WorkItemsTable',
    ExpressionAttributeValues: { ':expectedRevision': 1 },
  })
  expect(receivedTransactionItems?.[1]?.Update?.ExpressionAttributeValues).toMatchObject({
    ':expectedRevision': 1,
    ':state': 'duplicate',
    ':entry': {
      state: 'duplicate',
      canonicalWorkItem: {
        teamId: 'core-team',
        workItemId: 'canonical-duplicate-target',
      },
      revision: 2,
    },
  })
  expect(receivedTransactionItems?.[3]?.Put?.Item).toMatchObject({
    entryType: 'triage-work-item-source',
    entryId: entry.id,
    workItemId: 'canonical-duplicate-target',
  })
  expect(receivedTransactionItems?.[4]?.Put?.Item).toMatchObject({
    entryType: 'triage-operation-receipt',
    entryId: entry.id,
    resultRevision: 2,
  })
})

const requestActionReplayCases = [
  {
    name: 'assign',
    body: {
      action: 'assign',
      expectedRevision: 1,
      assigneeUserId: 'sato@example.com',
    },
    resultingTriageState: 'pending',
  },
  {
    name: 'request-more-info',
    body: {
      action: 'request-more-info',
      expectedRevision: 1,
      message: 'Please provide an exact timestamp.',
    },
    resultingTriageState: 'needs-information',
  },
  {
    name: 'reject',
    body: {
      action: 'reject',
      expectedRevision: 1,
      reason: 'This request is outside our support scope.',
    },
    resultingTriageState: 'declined',
  },
  {
    name: 'mark-duplicate',
    body: {
      action: 'mark-duplicate',
      expectedRevision: 1,
      duplicateOfSubmissionId: 'request-duplicate-target',
    },
    resultingTriageState: 'duplicate',
  },
] satisfies ReadonlyArray<{
  name: string
  body: Exclude<RequestSubmissionActionInput, { action: 'convert' }>
  resultingTriageState: TriageEntry['state']
}>

test.each(requestActionReplayCases)(
  'replays Request $name after response loss without a second write',
  async ({ body, resultingTriageState }) => {
    let currentSubmission = createRequestSubmission()
    let currentEntry = createFormTriageEntry(currentSubmission)
    const duplicateTarget = createRequestSubmission({
      id: 'request-duplicate-target',
      receiptId: 'receipt-duplicate-target',
      status: 'converted',
      revision: 2,
      workItem: {
        teamId: 'core-team',
        workItemId: 'canonical-duplicate-target',
        projectId: 'refero',
      },
    })
    let committedFingerprint: string | undefined
    let requestWriteCount = 0
    configureFakeProjectClients(true, {
      workspaceRole: 'owner',
      projectAccesses: [{ projectId: 'refero', role: 'manager' }],
    })
    setTestAppDependencies({
      triage: createFormTriageClient(currentEntry, {
        getEntry: async () => currentEntry,
        getEntryForMutation: async () => currentEntry,
        getActionReceipt: async (_workspaceId, _teamId, _entryId, idempotency) => {
          if (committedFingerprint === undefined) {
            committedFingerprint = idempotency.fingerprint
            return undefined
          }
          expect(idempotency.fingerprint).toBe(committedFingerprint)
          return { entry: currentEntry, replayed: true }
        },
      }),
      teamIssues: createDuplicateTargetTeamIssuesClient(),
      requestIntake: createRequestIntakeClient({
        getSubmission: async (_workspaceId, submissionId) =>
          submissionId === duplicateTarget.id ? duplicateTarget : currentSubmission,
        applyAction: async () => {
          requestWriteCount += 1
          currentEntry = {
            ...currentEntry,
            state: resultingTriageState,
            revision: currentEntry.revision + 1,
          }
          currentSubmission = {
            ...currentSubmission,
            revision: currentSubmission.revision + 1,
          }
          return currentSubmission
        },
      }),
    })

    const request = () => app.request(
      `/api/request-submissions/${currentSubmission.id}/actions`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'Idempotency-Key': `legacy-response-loss-${body.action}`,
        },
        body: JSON.stringify(body),
      },
    )

    const firstResponse = await request()
    const replayResponse = await request()

    expect(firstResponse.status).toBe(200)
    expect(replayResponse.status).toBe(200)
    expect(requestWriteCount).toBe(1)
    expect(await replayResponse.json()).toMatchObject({
      id: currentSubmission.id,
      revision: 2,
    })
  },
)

test('rejects a Request conversion that overrides its Triage owning Team', async () => {
  const submission = createRequestSubmission()
  const entry = createFormTriageEntry(submission)
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [
      { projectId: 'refero', role: 'manager', teamId: 'core-team' },
      { projectId: 'design-project', role: 'manager', teamId: 'design-team' },
    ],
    additionalTeams: [{
      id: 'design-team',
      name: 'Design Team',
      projects: [{
        id: 'design-project',
        name: 'Design Project',
        tone: 'purple',
      }],
    }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => submission,
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'legacy-cross-team-conversion',
      },
      body: JSON.stringify({
        action: 'convert',
        expectedRevision: 1,
        target: {
          teamId: 'design-team',
          projectId: 'design-project',
        },
      }),
    },
  )

  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({
    code: 'RequestTriageTeamConflict',
    message: 'A Triage-backed Request must be accepted in its current Team.',
  })
})

test('returns the converted Request on a response-loss conversion retry without another write', async () => {
  const converted = createRequestSubmission({
    status: 'converted',
    revision: 2,
    workItem: {
      teamId: 'core-team',
      workItemId: 'triage-deterministic-work-item',
      projectId: 'refero',
    },
  })
  const pendingEntry = createFormTriageEntry(converted)
  const entry = createFormTriageEntry(converted, {
    state: 'accepted',
    revision: 2,
    canonicalWorkItem: converted.workItem,
    capabilities: createTriageCapabilities({
      state: 'accepted',
      permission: pendingEntry.permission,
    }),
  })
  let triageReadCount = 0
  let triageWriteCount = 0
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry, {
      getEntryForMutation: async () => {
        triageReadCount += 1
        return entry
      },
      applyAction: async () => {
        triageWriteCount += 1
        return { entry, replayed: false }
      },
    }),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => converted,
    }),
  })

  const response = await app.request(
    `/api/request-submissions/${converted.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'legacy-response-loss-retry',
      },
      body: JSON.stringify({ action: 'convert', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    status: 'converted',
    revision: 2,
    workItem: {
      teamId: 'core-team',
      workItemId: 'triage-deterministic-work-item',
      projectId: 'refero',
    },
  })
  expect(triageReadCount).toBe(0)
  expect(triageWriteCount).toBe(0)
})

test.each([
  {
    name: 'assign',
    body: { action: 'assign', expectedRevision: 1, assigneeUserId: null },
  },
  {
    name: 'convert',
    body: { action: 'convert', expectedRevision: 1 },
  },
] satisfies ReadonlyArray<{ name: string; body: RequestSubmissionActionInput }>)(
  'fails closed when a Request $name has no paired Triage entry',
  async ({ body }) => {
    const submission = createRequestSubmission()
    let requestWriteCount = 0
    let workItemCreateCount = 0
    configureFakeProjectClients(true, {
      workspaceRole: 'owner',
      projectAccesses: [{ projectId: 'refero', role: 'manager' }],
    })
    setTestAppDependencies({
      triage: createFormTriageClient(createFormTriageEntry(submission), {
        getEntryForMutation: async () => {
          throw new TriageError(404, 'TriageEntryNotFound', 'The triage entry was not found.')
        },
      }),
      requestIntake: createRequestIntakeClient({
        getSubmission: async () => submission,
        applyAction: async () => {
          requestWriteCount += 1
          return submission
        },
      }),
      teamIssues: createTeamIssuesFake({
        async createTeamIssue() {
          workItemCreateCount += 1
          throw new Error('A Request without its Triage entry must not create a Work Item.')
        },
      }),
    })

    const response = await app.request(
      `/api/request-submissions/${submission.id}/actions`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
          'Idempotency-Key': `missing-triage-${body.action}`,
        },
        body: JSON.stringify(body),
      },
    )

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      code: 'RequestTriageEntryMissing',
      message: 'Stored request Triage entry is missing.',
    })
    expect(requestWriteCount).toBe(0)
    expect(workItemCreateCount).toBe(0)
  },
)

test('binds Request conversion idempotency to custom field overrides', async () => {
  const submission = createRequestSubmission()
  const entry = createFormTriageEntry(submission)
  let firstDigest: string | undefined
  let createCount = 0
  configureFakeProjectClients(true, {
    workspaceRole: 'owner',
    projectAccesses: [{ projectId: 'refero', role: 'manager' }],
  })
  setTestAppDependencies({
    triage: createFormTriageClient(entry),
    requestIntake: createRequestIntakeClient({
      getSubmission: async () => submission,
      completeConversion: async () => ({
        ...submission,
        status: 'converted',
        revision: submission.revision + 1,
        workItem: {
          teamId: 'core-team',
          workItemId: 'converted-work-item',
          projectId: 'refero',
        },
      }),
    }),
    teamIssues: createTeamIssuesFake({
      async createTeamIssue(_directoryId, teamId, input, actorUserId) {
        createCount += 1
        const digest = input.idempotentRequestDigest
        if (typeof digest !== 'string') {
          throw new Error('Expected a deterministic conversion digest.')
        }
        if (firstDigest !== undefined && firstDigest !== digest) {
          throw new RequestIntakeError(
            409,
            'RequestConversionIdempotencyConflict',
            'The conversion idempotency key was reused with different custom fields.',
          )
        }
        firstDigest = digest
        return {
          issue: {
            schemaVersion: WORK_ITEM_SCHEMA_VERSION,
            revision: 1,
            id: input.idempotentIssueId ?? 'converted-work-item',
            teamId,
            assignedProjectId: 'refero',
            title: String(input.title),
            assigneeUserId: String(input.assigneeUserId),
            creatorMemberKey: actorUserId,
            workflowSchemaVersion: 1,
            workflowStatusId: typeof input.workflowStatusId === 'string'
              ? input.workflowStatusId
              : 'todo',
            statusCategory: 'unstarted',
            customFieldValues: {},
            relationIds: [],
            dueDate: '',
            schedule: createDefaultUnscheduledWorkItemSchedule(),
            priority: 'medium',
            createdAt: TRIAGE_NOW,
            updatedAt: TRIAGE_NOW,
            source: 'dynamodb',
          },
        }
      },
    }),
  })

  /** Sends one conversion request with the supplied custom-field overrides. */
  const request = (customFieldValues: Record<string, string>) => app.request(
    `/api/request-submissions/${submission.id}/actions`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'legacy-conversion-custom-fields',
      },
      body: JSON.stringify({
        action: 'convert',
        expectedRevision: 1,
        customFieldValues,
      }),
    },
  )

  const firstResponse = await request({ priority: 'high' })
  const conflictingResponse = await request({ priority: 'low' })

  expect(firstResponse.status).toBe(200)
  expect(conflictingResponse.status).toBe(409)
  expect(await conflictingResponse.json()).toEqual({
    code: 'RequestConversionIdempotencyConflict',
    message: 'The conversion idempotency key was reused with different custom fields.',
  })
  expect(createCount).toBe(2)
})
