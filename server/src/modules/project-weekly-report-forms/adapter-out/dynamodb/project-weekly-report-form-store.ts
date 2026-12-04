import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  isWeeklyReportDate,
  parseProjectWeeklyReportForm,
  parseWeeklyReportTemplate,
  WEEKLY_REPORT_FORM_MAX_VERSION,
  WEEKLY_REPORT_TEMPLATES_MAX,
  type ProjectWeeklyReportForm,
  type WeeklyReportTemplate,
} from '@mukuroji/contracts'
import { createAuditFieldChanges, createMutationAuditEventPut, type MutationAuditContext } from '../../../audit'
import { ProjectDataError } from '../../../directory'
import {
  corruptForm,
  type CreateWeeklyReportTemplateStoreInput,
  type ProjectWeeklyReportFormHead,
  type ProjectWeeklyReportFormScope,
  type ProjectWeeklyReportFormStore as FormStore,
  type PublishWeeklyReportTemplateStoreInput,
  type SaveProjectWeeklyReportFormStoreInput,
} from '../../application/project-weekly-report-form-use-cases'

/** DynamoDB condition checks that pin the caller's authorization in the same transaction. */
export type WeeklyReportFormCallerAuthorizationCheck = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** The DynamoDB document client calls the store makes: key reads, queries, and transactions. */
export type WeeklyReportFormDocumentClient = {
  /**
   * Sends one key read, query, or transaction.
   *
   * @param command - Command to send.
   * @returns The response fields the store reads.
   */
  send(command: GetCommand | QueryCommand | TransactWriteCommand): Promise<{
    /** Row read by a key read, absent when it does not exist. */
    Item?: Record<string, unknown>
    /** Rows read by a query page. */
    Items?: Record<string, unknown>[]
    /** Key to continue a query from, absent on its last page. */
    LastEvaluatedKey?: Record<string, unknown>
  }>
}

/** Form persistence bound to DynamoDB authorization fences and the request audit context. */
export type ProjectWeeklyReportFormStore = FormStore<WeeklyReportFormCallerAuthorizationCheck, MutationAuditContext>

/** Form save input bound to DynamoDB fences. */
type SaveFormInput = SaveProjectWeeklyReportFormStoreInput<WeeklyReportFormCallerAuthorizationCheck, MutationAuditContext>
/** Template creation input bound to DynamoDB fences. */
type CreateTemplateInput = CreateWeeklyReportTemplateStoreInput<WeeklyReportFormCallerAuthorizationCheck, MutationAuditContext>
/** Template publication input bound to DynamoDB fences. */
type PublishTemplateInput = PublishWeeklyReportTemplateStoreInput<WeeklyReportFormCallerAuthorizationCheck, MutationAuditContext>

/** Planning-table record type of the row holding a Project's latest form version. */
const FORM_HEAD_TYPE = 'project-weekly-report-form'
/** Planning-table record type of one stored form version. */
const FORM_VERSION_TYPE = 'project-weekly-report-form-version'
/** Planning-table record type of one Workspace template at its latest version. */
const TEMPLATE_TYPE = 'weekly-report-template'
/** Planning-table record type of the immutable result of one template creation. */
const TEMPLATE_RECEIPT_TYPE = 'weekly-report-template-receipt'
/** Planning-table record type of the row counting a Workspace's templates. */
const TEMPLATE_COUNT_TYPE = 'weekly-report-template-count'
/** Schema version of the form and template rows. */
const SCHEMA_VERSION = 1
/** Digits a version number is padded to, so record keys sort in version order. */
const VERSION_DIGITS = String(WEEKLY_REPORT_FORM_MAX_VERSION).length
/** Character after every digit and separator used in record keys, so it bounds a key range. */
const KEY_RANGE_END = '~'
/** Fields of a form version whose changes are recorded in audit events. */
const FORM_AUDIT_FIELDS = ['version', 'effectiveFromWeek', 'fields', 'autoItems', 'template']
/** Fields of a template whose changes are recorded in audit events. */
const TEMPLATE_AUDIT_FIELDS = ['version', 'name', 'fields', 'autoItems']
/**
 * Fields whose values are redacted in audit changes: the questions and the template they came
 * from are free text a manager wrote, and the audit event already records who changed them.
 */
const AUDIT_REDACTED_FIELDS = ['fields', 'name', 'template']

/**
 * Builds the record key of the row holding one Project's latest form version.
 *
 * @param scope - Team and Project.
 * @returns The head record key, which also prefixes every version key.
 */
function formHeadKey(scope: Pick<ProjectWeeklyReportFormScope, 'teamId' | 'projectId'>) {
  return `PROJECT_WEEKLY_REPORT_FORM#${encodeURIComponent(scope.teamId)}#${encodeURIComponent(scope.projectId)}`
}

/**
 * Builds the record key prefix of every stored version of one Project's form.
 *
 * @param scope - Team and Project.
 * @returns The prefix, which ends with the separator before the first week.
 */
function formVersionPrefix(scope: Pick<ProjectWeeklyReportFormScope, 'teamId' | 'projectId'>) {
  return `${formHeadKey(scope)}#W#`
}

/**
 * Builds the record key of one stored form version.
 *
 * The week comes before the padded version, so one descending query bounded at a week finds the
 * version in force for it.
 *
 * @param scope - Team and Project.
 * @param effectiveFromWeek - First week the version applies to.
 * @param version - Version number.
 * @returns The version record key.
 */
function formVersionKey(
  scope: Pick<ProjectWeeklyReportFormScope, 'teamId' | 'projectId'>,
  effectiveFromWeek: string,
  version: number,
) {
  return `${formVersionPrefix(scope)}${effectiveFromWeek}#V#${String(version).padStart(VERSION_DIGITS, '0')}`
}

/** Record key prefix shared by every Workspace weekly report template. */
const TEMPLATE_PREFIX = 'WEEKLY_REPORT_TEMPLATE#'

/**
 * Builds the record key of one Workspace template.
 *
 * @param templateId - Template ID.
 * @returns The template record key.
 */
function templateKey(templateId: string) {
  return `${TEMPLATE_PREFIX}${encodeURIComponent(templateId)}`
}

/**
 * Builds the record key of the receipt one template creation leaves. The prefix differs from
 * {@link TEMPLATE_PREFIX} after `TEMPLATE`, so listing the templates never reads a receipt.
 *
 * @param templateId - Template ID.
 * @returns The receipt record key.
 */
function templateReceiptKey(templateId: string) {
  return `WEEKLY_REPORT_TEMPLATE_RECEIPT#${encodeURIComponent(templateId)}`
}

/** Record key of the row counting a Workspace's templates, which bounds creation atomically. */
const TEMPLATE_COUNT_KEY = 'WEEKLY_REPORT_TEMPLATE_COUNT'

/** Items of a creation transaction before the caller fences: template, receipt, and counter. */
const CREATION_ITEMS = 3

/**
 * Stores each form version as one Planning-table row next to a head row, and each template as
 * one row at its latest version (ADR 0131).
 */
export class DynamoDbProjectWeeklyReportFormStore implements ProjectWeeklyReportFormStore {
  /** Existing Planning table name. */
  private readonly tableName: string
  /** Injected document client. */
  private readonly client: WeeklyReportFormDocumentClient
  /** Audit event table, when audit is configured. */
  private readonly auditTableName: string | undefined

  /**
   * Creates the store.
   *
   * @param tableName - Existing Planning table.
   * @param client - Configured document client.
   * @param auditTableName - Audit event table written in the same transaction, when configured.
   */
  constructor(tableName: string, client: WeeklyReportFormDocumentClient, auditTableName?: string) {
    this.tableName = tableName
    this.client = client
    this.auditTableName = auditTableName
  }

  /**
   * Reads the row holding one Project's latest form version.
   *
   * @param scope - Team and Project.
   * @returns The latest version, or `null` when the Project has no form.
   */
  async getFormHead(scope: ProjectWeeklyReportFormScope): Promise<ProjectWeeklyReportFormHead | null> {
    const row = await this.readRow(scope.workspaceId, formHeadKey(scope))
    if (!row) return null
    return readFormHead(row, scope)
  }

  /**
   * Reads the version of one Project's form that applies to a week.
   *
   * @param scope - Team and Project.
   * @param weekStart - First day of the week.
   * @returns The version in force, or `null` when no version applies yet.
   */
  async getEffectiveForm(
    scope: ProjectWeeklyReportFormScope,
    weekStart: string,
  ): Promise<ProjectWeeklyReportForm | null> {
    const prefix = formVersionPrefix(scope)
    const row = await this.readNewestRow(scope.workspaceId, prefix, `${prefix}${weekStart}#V#${KEY_RANGE_END}`)
    return row ? parseStoredForm(row, scope) : null
  }

  /**
   * Reads one stored version of a Project's form.
   *
   * @param scope - Team and Project.
   * @param effectiveFromWeek - First week the version applies to.
   * @param version - Version number.
   * @returns The version, or `null` when it does not exist.
   */
  async getFormVersion(
    scope: ProjectWeeklyReportFormScope,
    effectiveFromWeek: string,
    version: number,
  ): Promise<ProjectWeeklyReportForm | null> {
    const row = await this.readRow(scope.workspaceId, formVersionKey(scope, effectiveFromWeek, version))
    return row ? parseStoredForm(row, scope) : null
  }

  /**
   * Adds one form version and advances the Project's head row in one transaction.
   *
   * @param input - Save input.
   */
  async saveForm(input: SaveFormInput): Promise<void> {
    requireCallerAuthorization(input.callerAuthorization)
    const audit = createMutationAuditEventPut(this.auditTableName, input.auditContext, {
      directoryId: input.workspaceId,
      eventType: 'project.weekly_report_form_updated',
      entityType: 'project',
      entityId: input.projectId,
      target: { type: FORM_HEAD_TYPE, id: input.projectId },
      action: 'weekly_report_form_updated',
      occurredAt: input.now,
      changes: createAuditFieldChanges(
        input.previous ? { ...input.previous } : undefined,
        { ...input.next },
        FORM_AUDIT_FIELDS,
        AUDIT_REDACTED_FIELDS,
      ),
      metadata: { projectId: input.projectId, teamId: input.teamId, effectiveFromWeek: input.next.effectiveFromWeek },
    })
    const transactionSize = 2 + input.callerAuthorization.length + (audit ? 1 : 0)
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...rowIdentity(input.workspaceId, formVersionKey(input, input.next.effectiveFromWeek, input.next.version), FORM_VERSION_TYPE),
                ...input.next,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { workspaceId: input.workspaceId, recordKey: formHeadKey(input) },
              UpdateExpression: 'SET #version = :version, #week = :week, #type = :type, #schemaVersion = :schemaVersion, #teamId = :teamId, #projectId = :projectId',
              // The head must still be missing, or still be this Project's at the version read above.
              ConditionExpression: input.previous === null
                ? 'attribute_not_exists(recordKey)'
                : '#type = :type AND #schemaVersion = :schemaVersion AND #teamId = :teamId AND #projectId = :projectId AND #version = :previousVersion',
              ExpressionAttributeNames: {
                '#version': 'version',
                '#week': 'effectiveFromWeek',
                '#type': 'entryType',
                '#schemaVersion': 'schemaVersion',
                '#teamId': 'teamId',
                '#projectId': 'projectId',
              },
              ExpressionAttributeValues: {
                ...(input.previous === null ? {} : { ':previousVersion': input.previous.version }),
                ':version': input.next.version,
                ':week': input.next.effectiveFromWeek,
                ':type': FORM_HEAD_TYPE,
                ':schemaVersion': SCHEMA_VERSION,
                ':teamId': input.teamId,
                ':projectId': input.projectId,
              },
            },
          },
          ...input.callerAuthorization,
          ...(audit ? [audit] : []),
        ],
      }))
    } catch (error) {
      return storageFailure(error, transactionSize)
    }
  }

  /**
   * Reads every template of the Workspace, following every page.
   *
   * @param workspaceId - Workspace directory ID.
   * @returns Every validated template.
   * @throws ProjectDataError 502 when a row is malformed.
   */
  async listTemplates(workspaceId: string): Promise<WeeklyReportTemplate[]> {
    const templates: WeeklyReportTemplate[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const page = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: '#workspaceId = :workspaceId AND begins_with(#recordKey, :prefix)',
        ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': TEMPLATE_PREFIX },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })).catch((error: unknown) => storageFailure(error))
      for (const row of page.Items ?? []) {
        templates.push(parseStoredTemplate(row, workspaceId))
      }
      exclusiveStartKey = page.LastEvaluatedKey
    } while (exclusiveStartKey)
    return templates
  }

  /**
   * Reads one template at its latest version.
   *
   * @param workspaceId - Workspace directory ID.
   * @param templateId - Template ID.
   * @returns The template, or `null` when it does not exist.
   */
  async getTemplate(workspaceId: string, templateId: string): Promise<WeeklyReportTemplate | null> {
    const row = await this.readRow(workspaceId, templateKey(templateId))
    return row ? parseStoredTemplate(row, workspaceId) : null
  }

  /**
   * Stores a new template at version 1, with its creation receipt, while the Workspace holds
   * fewer templates than the limit.
   *
   * The template row, the receipt, and the Workspace's template counter are written in one
   * transaction, and the counter only increases while it is below the limit, so concurrent
   * creations can never exceed it. A retried request finds its receipt first and gets the
   * template as it was created, even after the limit was reached or a later version published.
   *
   * @param input - Creation input.
   * @returns The stored template, or the template an earlier identical request stored.
   * @throws ProjectDataError 409 when the derived ID was used for other content, and 413 when
   *   the Workspace reached its template limit.
   */
  async createTemplate(input: CreateTemplateInput): Promise<WeeklyReportTemplate> {
    requireCallerAuthorization(input.callerAuthorization)
    const receipt = await this.readRow(input.workspaceId, templateReceiptKey(input.template.templateId))
    if (receipt) return readCreationReceipt(receipt, input)
    const audit = createMutationAuditEventPut(this.auditTableName, input.auditContext, {
      directoryId: input.workspaceId,
      eventType: 'workspace.weekly_report_template_published',
      entityType: 'workspace',
      entityId: input.workspaceId,
      target: { type: TEMPLATE_TYPE, id: input.template.templateId },
      action: 'weekly_report_template_published',
      occurredAt: input.now,
      changes: createAuditFieldChanges(undefined, { ...input.template }, TEMPLATE_AUDIT_FIELDS, AUDIT_REDACTED_FIELDS),
      metadata: { templateId: input.template.templateId },
    })
    const transactionSize = CREATION_ITEMS + input.callerAuthorization.length + (audit ? 1 : 0)
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...rowIdentity(input.workspaceId, templateKey(input.template.templateId), TEMPLATE_TYPE),
                ...input.template,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...rowIdentity(input.workspaceId, templateReceiptKey(input.template.templateId), TEMPLATE_RECEIPT_TYPE),
                templateId: input.template.templateId,
                creationFingerprint: input.creationFingerprint,
                template: input.template,
              },
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
          {
            Update: {
              TableName: this.tableName,
              Key: { workspaceId: input.workspaceId, recordKey: TEMPLATE_COUNT_KEY },
              UpdateExpression: 'SET #type = :type, #schemaVersion = :schemaVersion ADD #count :one',
              // A missing counter starts at zero; an existing one must be below the limit.
              ConditionExpression:
                'attribute_not_exists(recordKey) OR (#type = :type AND #schemaVersion = :schemaVersion AND #count < :max)',
              ExpressionAttributeNames: { '#type': 'entryType', '#schemaVersion': 'schemaVersion', '#count': 'count' },
              ExpressionAttributeValues: {
                ':type': TEMPLATE_COUNT_TYPE,
                ':schemaVersion': SCHEMA_VERSION,
                ':one': 1,
                ':max': WEEKLY_REPORT_TEMPLATES_MAX,
              },
            },
          },
          ...input.callerAuthorization,
          ...(audit ? [audit] : []),
        ],
      }))
    } catch (error) {
      const reasons = readCancellationCodes(error)
      if (
        reasons?.length === transactionSize &&
        callerFencesPassed(reasons, CREATION_ITEMS, input.callerAuthorization.length)
      ) {
        if (reasons[0] === 'ConditionalCheckFailed' || reasons[1] === 'ConditionalCheckFailed') {
          // The ID comes from the request's idempotency key, so an existing row means this same
          // request was already applied, unless it carried other content.
          return this.readCreationRetry(input)
        }
        if (reasons[2] === 'ConditionalCheckFailed' && reasons.every(isConditionOrNone)) throw templatesFull()
      }
      return storageFailure(error, transactionSize)
    }
    return input.template
  }

  /**
   * Replaces a template with its next version when it still has the previous version.
   *
   * @param input - Publication input.
   * @returns The stored template.
   * @throws ProjectDataError 409 when the template is missing or no longer at the previous version.
   */
  async publishTemplate(input: PublishTemplateInput): Promise<WeeklyReportTemplate> {
    requireCallerAuthorization(input.callerAuthorization)
    const audit = createMutationAuditEventPut(this.auditTableName, input.auditContext, {
      directoryId: input.workspaceId,
      eventType: 'workspace.weekly_report_template_published',
      entityType: 'workspace',
      entityId: input.workspaceId,
      target: { type: TEMPLATE_TYPE, id: input.next.templateId },
      action: 'weekly_report_template_published',
      occurredAt: input.now,
      changes: createAuditFieldChanges(
        { ...input.previous },
        { ...input.next },
        TEMPLATE_AUDIT_FIELDS,
        AUDIT_REDACTED_FIELDS,
      ),
      metadata: { templateId: input.next.templateId },
    })
    const transactionSize = 1 + input.callerAuthorization.length + (audit ? 1 : 0)
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                ...rowIdentity(input.workspaceId, templateKey(input.next.templateId), TEMPLATE_TYPE),
                ...input.next,
              },
              ConditionExpression: '#type = :type AND #version = :previousVersion',
              ExpressionAttributeNames: { '#type': 'entryType', '#version': 'version' },
              ExpressionAttributeValues: { ':type': TEMPLATE_TYPE, ':previousVersion': input.previous.version },
            },
          },
          ...input.callerAuthorization,
          ...(audit ? [audit] : []),
        ],
      }))
    } catch (error) {
      const reasons = readCancellationCodes(error)
      if (reasons?.length === transactionSize && reasons[0] === 'ConditionalCheckFailed' && reasons.every(isConditionOrNone)) {
        // The template row's version condition failed: another publication won the race.
        throw templateConflict()
      }
      return storageFailure(error, transactionSize)
    }
    return input.next
  }

  /**
   * Reads the receipt of a template a retried creation request already stored.
   *
   * @param input - Creation input.
   * @returns The template as the creation stored it.
   * @throws ProjectDataError 409 when the receipt came from other content, and 502 when the
   *   template exists without a receipt.
   */
  private async readCreationRetry(input: CreateTemplateInput): Promise<WeeklyReportTemplate> {
    const receipt = await this.readRow(input.workspaceId, templateReceiptKey(input.template.templateId))
    if (!receipt) throw corruptForm()
    return readCreationReceipt(receipt, input)
  }

  /**
   * Reads one row by its record key with a strongly consistent read.
   *
   * @param workspaceId - Workspace directory ID.
   * @param recordKey - Record key.
   * @returns The raw row, or `undefined`.
   */
  private async readRow(workspaceId: string, recordKey: string): Promise<Record<string, unknown> | undefined> {
    const { Item: row } = await this.client
      .send(new GetCommand({
        TableName: this.tableName,
        Key: { workspaceId, recordKey },
        ConsistentRead: true,
      }))
      .catch((error: unknown) => storageFailure(error))
    return row
  }

  /**
   * Reads the row with the highest record key in a range.
   *
   * The query has no filter, so one descending page of one item holds that row; an empty page
   * with a continuation token is followed, which a filterless query never returns.
   *
   * @param workspaceId - Workspace directory ID.
   * @param from - Lowest record key of the range, inclusive.
   * @param to - Highest record key of the range, inclusive.
   * @returns The raw row, or `undefined` when the range is empty.
   */
  private async readNewestRow(
    workspaceId: string,
    from: string,
    to: string,
  ): Promise<Record<string, unknown> | undefined> {
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const page = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: '#workspaceId = :workspaceId AND #recordKey BETWEEN :from AND :to',
        ExpressionAttributeNames: { '#workspaceId': 'workspaceId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':from': from, ':to': to },
        ScanIndexForward: false,
        Limit: 1,
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })).catch((error: unknown) => storageFailure(error))
      const [row] = page.Items ?? []
      if (row) return row
      exclusiveStartKey = page.LastEvaluatedKey
    } while (exclusiveStartKey)
    return undefined
  }
}

/** Isolated store for route and application tests. */
export class InMemoryProjectWeeklyReportFormStore implements ProjectWeeklyReportFormStore {
  /** Stored form versions keyed as the DynamoDB rows are. */
  private readonly forms = new Map<string, {
    /** Workspace, Team, and Project the version belongs to. */
    scope: ProjectWeeklyReportFormScope
    /** The stored version. */
    form: ProjectWeeklyReportForm
  }>()

  /** Latest version of each Project's form, keyed by Workspace, Team, and Project. */
  private readonly formHeads = new Map<string, ProjectWeeklyReportFormHead>()

  /** Templates at their latest version, keyed by Workspace and template ID. */
  private readonly templates = new Map<string, {
    /** Workspace the template belongs to. */
    workspaceId: string
    /** The stored template at its latest version. */
    template: WeeklyReportTemplate
  }>()

  /** Creation receipts, keyed as the templates are and never changed after creation. */
  private readonly creationReceipts = new Map<string, {
    /** Fingerprint of the creating request. */
    creationFingerprint: string
    /** The template as the creation stored it. */
    template: WeeklyReportTemplate
  }>()

  /**
   * Reads one Project's latest form version.
   *
   * @param scope - Team and Project.
   * @returns The latest version, or `null`.
   */
  async getFormHead(scope: ProjectWeeklyReportFormScope): Promise<ProjectWeeklyReportFormHead | null> {
    const head = this.formHeads.get(projectKey(scope))
    return head ? { ...head } : null
  }

  /**
   * Reads the version of one Project's form that applies to a week.
   *
   * @param scope - Team and Project.
   * @param weekStart - First day of the week.
   * @returns The version in force, or `null`.
   */
  async getEffectiveForm(
    scope: ProjectWeeklyReportFormScope,
    weekStart: string,
  ): Promise<ProjectWeeklyReportForm | null> {
    const applicable = this.versionsOf(scope)
      .filter((form) => form.effectiveFromWeek <= weekStart)
      .sort((left, right) =>
        left.effectiveFromWeek.localeCompare(right.effectiveFromWeek) || left.version - right.version)
    const form = applicable.at(-1)
    return form ? structuredClone(form) : null
  }

  /**
   * Reads one stored version of a Project's form.
   *
   * @param scope - Team and Project.
   * @param effectiveFromWeek - First week the version applies to.
   * @param version - Version number.
   * @returns The version, or `null`.
   */
  async getFormVersion(
    scope: ProjectWeeklyReportFormScope,
    effectiveFromWeek: string,
    version: number,
  ): Promise<ProjectWeeklyReportForm | null> {
    const row = this.forms.get(versionKey(scope, effectiveFromWeek, version))
    return row ? structuredClone(row.form) : null
  }

  /**
   * Adds one form version and advances the Project's latest version.
   *
   * @param input - Save input.
   */
  async saveForm(input: SaveFormInput): Promise<void> {
    requireCallerAuthorization(input.callerAuthorization)
    const head = this.formHeads.get(projectKey(input))
    // Reading and writing happen without an await in between, so two concurrent saves cannot
    // both pass the version check.
    if ((head?.version ?? 0) !== (input.previous?.version ?? 0)) throw formConflict()
    const key = versionKey(input, input.next.effectiveFromWeek, input.next.version)
    if (this.forms.has(key)) throw formConflict()
    this.forms.set(key, {
      scope: { workspaceId: input.workspaceId, teamId: input.teamId, projectId: input.projectId },
      form: structuredClone(input.next),
    })
    this.formHeads.set(projectKey(input), {
      version: input.next.version,
      effectiveFromWeek: input.next.effectiveFromWeek,
    })
  }

  /**
   * Reads copies of every template of the Workspace.
   *
   * @param workspaceId - Workspace directory ID.
   * @returns The templates.
   */
  async listTemplates(workspaceId: string): Promise<WeeklyReportTemplate[]> {
    return [...this.templates.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => structuredClone(row.template))
  }

  /**
   * Reads a copy of one template.
   *
   * @param workspaceId - Workspace directory ID.
   * @param templateId - Template ID.
   * @returns The template, or `null`.
   */
  async getTemplate(workspaceId: string, templateId: string): Promise<WeeklyReportTemplate | null> {
    const row = this.templates.get(memoryTemplateKey(workspaceId, templateId))
    return row ? structuredClone(row.template) : null
  }

  /**
   * Stores a new template at version 1 while the Workspace holds fewer templates than the limit.
   *
   * The receipt check, the count, and both writes run without an await in between, so two
   * concurrent creations with the same ID cannot both store theirs, as the DynamoDB transaction
   * guarantees.
   *
   * @param input - Creation input.
   * @returns The stored template, or the template an earlier identical request stored.
   */
  async createTemplate(input: CreateTemplateInput): Promise<WeeklyReportTemplate> {
    requireCallerAuthorization(input.callerAuthorization)
    const key = memoryTemplateKey(input.workspaceId, input.template.templateId)
    const receipt = this.creationReceipts.get(key)
    if (receipt) {
      if (receipt.creationFingerprint === input.creationFingerprint) return structuredClone(receipt.template)
      throw creationKeyConflict()
    }
    const count = [...this.templates.values()].filter((row) => row.workspaceId === input.workspaceId).length
    if (count >= WEEKLY_REPORT_TEMPLATES_MAX) throw templatesFull()
    this.templates.set(key, { workspaceId: input.workspaceId, template: structuredClone(input.template) })
    this.creationReceipts.set(key, {
      creationFingerprint: input.creationFingerprint,
      template: structuredClone(input.template),
    })
    return structuredClone(input.template)
  }

  /**
   * Replaces a template with its next version when it still has the previous version.
   *
   * @param input - Publication input.
   * @returns The stored template.
   */
  async publishTemplate(input: PublishTemplateInput): Promise<WeeklyReportTemplate> {
    requireCallerAuthorization(input.callerAuthorization)
    const key = memoryTemplateKey(input.workspaceId, input.next.templateId)
    const existing = this.templates.get(key)
    if (!existing || existing.template.version !== input.previous.version) throw templateConflict()
    this.templates.set(key, { workspaceId: existing.workspaceId, template: structuredClone(input.next) })
    return input.next
  }

  /**
   * Selects the stored versions of one Project's form.
   *
   * @param scope - Team and Project.
   * @returns The versions, not copied.
   */
  private versionsOf(scope: ProjectWeeklyReportFormScope) {
    return [...this.forms.values()]
      .filter((row) =>
        row.scope.workspaceId === scope.workspaceId &&
        row.scope.teamId === scope.teamId &&
        row.scope.projectId === scope.projectId)
      .map((row) => row.form)
  }
}

/**
 * Builds the in-memory key of one Project's head row.
 *
 * @param scope - Team and Project.
 * @returns The key.
 */
function projectKey(scope: ProjectWeeklyReportFormScope) {
  return JSON.stringify([scope.workspaceId, scope.teamId, scope.projectId])
}

/**
 * Builds the in-memory key of one stored form version.
 *
 * @param scope - Team and Project.
 * @param effectiveFromWeek - First week the version applies to.
 * @param version - Version number.
 * @returns The key.
 */
function versionKey(scope: ProjectWeeklyReportFormScope, effectiveFromWeek: string, version: number) {
  return JSON.stringify([scope.workspaceId, scope.teamId, scope.projectId, effectiveFromWeek, version])
}

/**
 * Builds the in-memory key of one template.
 *
 * @param workspaceId - Workspace directory ID.
 * @param templateId - Template ID.
 * @returns The key.
 */
function memoryTemplateKey(workspaceId: string, templateId: string) {
  return JSON.stringify([workspaceId, templateId])
}

/**
 * Builds the identity attributes of one stored row.
 *
 * @param workspaceId - Workspace directory ID.
 * @param recordKey - Record key.
 * @param entryType - Record type.
 * @returns The key, record type, and schema version.
 */
function rowIdentity(workspaceId: string, recordKey: string, entryType: string) {
  return { workspaceId, recordKey, entryType, schemaVersion: SCHEMA_VERSION }
}

/**
 * Refuses a write without the caller's commit-time authorization fences.
 *
 * @param checks - Caller authorization checks.
 */
function requireCallerAuthorization(checks: readonly unknown[]) {
  if (checks.length === 0) {
    throw new ProjectDataError(
      503,
      'WeeklyReportFormAuthorizationUnavailable',
      'Caller authorization is unavailable.',
    )
  }
}

/**
 * Reads the latest version from a head row that belongs to the Project and has the known schema.
 *
 * @param row - Raw head row.
 * @param scope - Team and Project the head must belong to.
 * @returns The latest version.
 * @throws ProjectDataError 502 when the row is malformed or belongs to another scope.
 */
function readFormHead(row: Record<string, unknown>, scope: ProjectWeeklyReportFormScope): ProjectWeeklyReportFormHead {
  const { version, effectiveFromWeek } = row
  if (
    row.workspaceId !== scope.workspaceId ||
    row.recordKey !== formHeadKey(scope) ||
    row.entryType !== FORM_HEAD_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION ||
    row.teamId !== scope.teamId ||
    row.projectId !== scope.projectId ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > WEEKLY_REPORT_FORM_MAX_VERSION ||
    !isWeeklyReportDate(effectiveFromWeek)
  ) {
    throw corruptForm()
  }
  return { version, effectiveFromWeek }
}

/**
 * Validates a stored form version row.
 *
 * @param row - Raw DynamoDB item.
 * @param scope - Expected Workspace, Team, and Project.
 * @returns The form version.
 * @throws ProjectDataError 502 when the row is malformed or belongs to another scope.
 */
function parseStoredForm(row: Record<string, unknown>, scope: ProjectWeeklyReportFormScope): ProjectWeeklyReportForm {
  const form = parseProjectWeeklyReportForm(row)
  if (
    !form ||
    row.workspaceId !== scope.workspaceId ||
    row.recordKey !== formVersionKey(scope, form.effectiveFromWeek, form.version) ||
    row.entryType !== FORM_VERSION_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION ||
    form.teamId !== scope.teamId ||
    form.projectId !== scope.projectId
  ) {
    throw corruptForm()
  }
  return form
}

/**
 * Validates a stored template row.
 *
 * @param row - Raw DynamoDB item.
 * @param workspaceId - Expected Workspace directory ID.
 * @returns The template.
 * @throws ProjectDataError 502 when the row is malformed or belongs to another Workspace.
 */
function parseStoredTemplate(row: Record<string, unknown>, workspaceId: string): WeeklyReportTemplate {
  const template = parseWeeklyReportTemplate(row)
  if (
    !template ||
    row.workspaceId !== workspaceId ||
    row.recordKey !== templateKey(template.templateId) ||
    row.entryType !== TEMPLATE_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION
  ) {
    throw corruptForm()
  }
  return template
}

/**
 * Validates the receipt of a template creation and returns the template it recorded, when it
 * was created by the same request.
 *
 * @param row - Raw receipt row.
 * @param input - Creation input of the retried request.
 * @returns The template as the creation stored it.
 * @throws ProjectDataError 409 when the receipt came from other content, and 502 when the row is
 *   malformed or belongs to another template.
 */
function readCreationReceipt(row: Record<string, unknown>, input: CreateTemplateInput): WeeklyReportTemplate {
  const template = parseWeeklyReportTemplate(row.template)
  if (
    !template ||
    row.workspaceId !== input.workspaceId ||
    row.recordKey !== templateReceiptKey(input.template.templateId) ||
    row.entryType !== TEMPLATE_RECEIPT_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION ||
    row.templateId !== input.template.templateId ||
    template.templateId !== input.template.templateId ||
    template.version !== 1 ||
    typeof row.creationFingerprint !== 'string'
  ) {
    throw corruptForm()
  }
  if (row.creationFingerprint !== input.creationFingerprint) throw creationKeyConflict()
  return template
}

/**
 * Tells whether every caller authorization fence of a cancelled transaction passed.
 *
 * @param reasons - Cancellation codes in transaction order, or `undefined` when unknown.
 * @param start - Index of the first fence.
 * @param count - Number of fences.
 * @returns Whether each fence reported `None`; unknown or other codes count as not passed.
 */
function callerFencesPassed(reasons: readonly (string | undefined)[] | undefined, start: number, count: number): boolean {
  if (!reasons || reasons.length < start + count) return false
  return reasons.slice(start, start + count).every((reason) => reason === 'None')
}

/**
 * Creates the error for a form changed since it was read.
 *
 * @returns The error.
 */
function formConflict() {
  return new ProjectDataError(
    409,
    'WeeklyReportFormConflict',
    'The weekly report form changed. Reload and try again.',
  )
}

/**
 * Creates the error for a template changed since it was read.
 *
 * @returns The error.
 */
function templateConflict() {
  return new ProjectDataError(
    409,
    'WeeklyReportTemplateConflict',
    'The weekly report template changed. Reload and try again.',
  )
}

/**
 * Creates the error for an Idempotency-Key that already created a different template.
 *
 * @returns The error.
 */
function creationKeyConflict() {
  return new ProjectDataError(
    409,
    'WeeklyReportTemplateIdempotencyConflict',
    'This Idempotency-Key was already used for another template.',
  )
}

/**
 * Creates the error for a Workspace that holds the most templates allowed.
 *
 * @returns The error.
 */
function templatesFull() {
  return new ProjectDataError(
    413,
    'WeeklyReportTemplateLimit',
    `A Workspace can hold at most ${WEEKLY_REPORT_TEMPLATES_MAX} weekly report templates.`,
  )
}

/**
 * Reads the cancellation reason codes of a cancelled transaction.
 *
 * @param error - Thrown SDK error.
 * @returns The codes in transaction order, or `undefined` for any other error.
 */
function readCancellationCodes(error: unknown): (string | undefined)[] | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('name' in error) ||
    error.name !== 'TransactionCanceledException' ||
    !('CancellationReasons' in error) ||
    !Array.isArray(error.CancellationReasons)
  ) {
    return undefined
  }
  return error.CancellationReasons.map((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason ? String(reason.Code) : undefined)
}

/**
 * Tells whether a transaction item passed or failed only its condition.
 *
 * @param code - Cancellation code of one item.
 * @returns Whether the code is `None` or `ConditionalCheckFailed`.
 */
function isConditionOrNone(code: string | undefined): boolean {
  return code === 'None' || code === 'ConditionalCheckFailed'
}

/** DynamoDB cancellation codes that mean the request may succeed if retried. */
const TRANSIENT_CANCELLATION_CODES = ['TransactionConflict', 'ProvisionedThroughputExceeded', 'ThrottlingError']

/**
 * Maps a DynamoDB failure to a Project data error.
 *
 * A transaction cancelled only by failed conditions is a conflict, because the form, the
 * template, or the caller's access changed after it was read. One cancelled by throttling or a
 * competing transaction is retryable, and any other cancellation is a storage failure.
 *
 * @param error - Thrown SDK error.
 * @param transactionSize - Number of items in the cancelled transaction, or 0 for a plain read.
 * @returns Never; always throws.
 */
function storageFailure(error: unknown, transactionSize = 0): never {
  if (error instanceof ProjectDataError) throw error
  const codes = readCancellationCodes(error)
  if (codes && transactionSize > 0 && codes.length === transactionSize) {
    if (codes.includes('ConditionalCheckFailed') && codes.every(isConditionOrNone)) throw formConflict()
    if (
      codes.some((code) => code !== undefined && TRANSIENT_CANCELLATION_CODES.includes(code)) &&
      codes.every((code) => isConditionOrNone(code) || (code !== undefined && TRANSIENT_CANCELLATION_CODES.includes(code)))
    ) {
      throw retryableFailure()
    }
  }
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
  if (
    typeof name === 'string' &&
    ['ProvisionedThroughputExceededException', 'ThrottlingException', 'RequestLimitExceeded', 'InternalServerError', 'TransactionInProgressException', 'TimeoutError'].includes(name)
  ) {
    throw retryableFailure()
  }
  throw new ProjectDataError(502, 'WeeklyReportFormStorageFailure', 'Weekly report form storage request failed.')
}

/**
 * Creates the error for a storage failure that may succeed when retried.
 *
 * @returns The error.
 */
function retryableFailure() {
  return new ProjectDataError(
    503,
    'WeeklyReportFormRetryable',
    'Weekly report form storage is temporarily unavailable.',
  )
}
