import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, test } from 'bun:test'
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { S3Client } from '@aws-sdk/client-s3'
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { TenantOperation } from '@mukuroji/contracts'
import {
  createAuditEvent,
  createMutationAuditContext,
  toAuditEventView,
} from '../../../audit'
import {
  TENANT_OPERATION_EXECUTION_JOB_VERSION,
  type TenantOperationExecutionJob,
  type TenantOperationResourceOwnerResult,
} from '../../application/tenant-operation-resource-owner'
import {
  AwsTenantOperationResourceOwner,
  type TenantOperationResourceOwnerConfig,
} from './tenant-operation-resource-owner'

const testCredentials = {
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
}
const testPseudonymKey = '1'.repeat(64)
const inertSecretsManagerClient = new SecretsManagerClient({
  credentials: testCredentials,
  region: 'ap-northeast-1',
})

/** Creates stable test resource names for every tenant-owned store. */
function createConfig(): TenantOperationResourceOwnerConfig {
  return {
    tenantAdministrationTableName: 'tenant-administration',
    tenantExportBucketName: 'tenant-export',
    fileBucketName: 'tenant-files',
    workItemImportBucketName: 'work-item-imports',
    auditExportBucketName: 'audit-exports',
    cognitoUserPoolId: 'user-pool-1',
    workItemsTableName: 'work-items',
    workItemEventsTableName: 'work-item-events',
    workItemConfigurationTableName: 'work-item-configuration',
    automationTableName: 'automation',
    automationWebhookSecretPrefix: 'mukuroji/automation-webhooks',
    automationInboundWebhookSecretPrefix: 'mukuroji/automation-inbound-webhooks',
    planningTableName: 'planning',
    capacityPlanningTableName: 'capacity-planning',
    developerPlatformTableName: 'developer-platform',
    analyticsTableName: 'analytics',
    requestIntakeTableName: 'request-intake',
    customersTableName: 'customers',
    projectDirectoryTableName: 'project-directory',
    auditEventsTableName: 'audit-events',
    workspaceAccessTableName: 'workspace-access',
    enterpriseIdentityTableName: 'enterprise-identity',
    documentsTableName: 'documents',
    collaborationTableName: 'collaboration',
    workspaceSearchTableName: 'workspace-search',
    notificationsTableName: 'notifications',
    focusTableName: 'focus',
    pushSubscriptionsTableName: 'push-subscriptions',
    agentRunsTableName: 'agent-runs',
    realtimeSessionsTableName: 'realtime-sessions',
    fileProofingTableName: 'file-proofing',
  }
}

/** Creates a running closure operation at the data-deletion step. */
function createOperation(workspaceId = 'workspace/one'): TenantOperation {
  return {
    operationId: 'operation-1',
    workspaceId,
    kind: 'closure',
    status: 'running',
    requestedBy: 'owner@example.com',
    requestedAt: '2026-08-02T00:00:00.000Z',
    updatedAt: '2026-08-02T00:04:00.000Z',
    updatedBy: 'executor:tenant-member-anonymization',
    currentStep: 'delete-data',
    completedSteps: [
      'export',
      'revoke-access',
      'anonymize-members',
    ],
    lastEvidenceReference: `evidence:sha256:${'1'.padStart(64, '0')}`,
    revision: 4,
  }
}

/** Query-result boundary row held by {@link createBoundaryDocumentClient}. */
type BoundaryRow = {
  /** Epoch milliseconds of the boundary, when the row exists. */
  notBeforeMs?: number
}

/**
 * Creates a document client that keeps one closure query-result boundary row: it answers GetItem
 * from the row and applies the conditional PutItem that only moves the boundary later.
 *
 * @param row - Row the client reads and writes.
 * @returns Document client.
 */
function createBoundaryDocumentClient(row: BoundaryRow): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(new DynamoDBClient({
    credentials: testCredentials,
    region: 'ap-northeast-1',
    requestHandler: {
      async handle(request: unknown) {
        const target = readHttpHeader(request, 'x-amz-target')
        const body = readJsonRequestBody(request)
        let payload: unknown = {}
        if (target === 'DynamoDB_20120810.GetItem') {
          payload = row.notBeforeMs === undefined ? {} : { Item: { notBeforeMs: { N: String(row.notBeforeMs) } } }
        } else if (target === 'DynamoDB_20120810.PutItem' && isRecord(body) && isRecord(body.Item) && isRecord(body.Item.notBeforeMs)) {
          const next = Number(body.Item.notBeforeMs.N)
          if (row.notBeforeMs !== undefined && row.notBeforeMs >= next) {
            payload = { __type: 'com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException', message: 'later' }
            return { response: { body: new TextEncoder().encode(JSON.stringify(payload)), headers: {}, statusCode: 400 } }
          }
          row.notBeforeMs = next
        } else {
          throw new Error(`Unexpected DynamoDB request ${String(target)}.`)
        }
        return { response: { body: new TextEncoder().encode(JSON.stringify(payload)), headers: {}, statusCode: 200 } }
      },
    },
  }))
}

/** Creates a bounded data-deletion job at one resource target. */
function createDataJob(
  targetIndex: number,
  workspaceId = 'workspace/one',
): TenantOperationExecutionJob {
  return {
    version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
    workspaceId,
    operationId: 'operation-1',
    step: 'delete-data',
    cursor: { targetIndex, processedCount: 0 },
  }
}

/** Reads a serialized Smithy JSON request body without a type assertion. */
function readJsonRequestBody(request: unknown): unknown {
  if (!isRecord(request)) throw new Error('Expected a serialized AWS request.')
  const body = Reflect.get(request, 'body')
  if (typeof body === 'string') return JSON.parse(body)
  if (body instanceof Uint8Array) {
    return JSON.parse(new TextDecoder().decode(body))
  }
  throw new Error('Expected a JSON request body.')
}

/** Reads a string or byte-backed Smithy request body. */
function readTextRequestBody(request: unknown): string {
  if (!isRecord(request)) throw new Error('Expected a serialized AWS request.')
  const body = Reflect.get(request, 'body')
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  throw new Error('Expected a text request body.')
}

/** Reads one serialized Smithy HTTP query value. */
function readHttpQueryValue(
  request: unknown,
  name: string,
): string | undefined {
  if (!isRecord(request)) throw new Error('Expected a serialized AWS request.')
  const query = Reflect.get(request, 'query')
  if (!isRecord(query)) return undefined
  const value = Reflect.get(query, name)
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

/** Reads one serialized Smithy HTTP header value. */
function readHttpHeader(
  request: unknown,
  name: string,
): string | undefined {
  if (!isRecord(request)) throw new Error('Expected a serialized AWS request.')
  const headers = Reflect.get(request, 'headers')
  if (!isRecord(headers)) return undefined
  const value = Reflect.get(headers, name.toLowerCase())
  return typeof value === 'string' ? value : undefined
}

/** Creates one successful XML response for the AWS SDK test transport. */
function createS3XmlResponse(body: string) {
  return {
    response: {
      body: new TextEncoder().encode(body),
      headers: { 'content-type': 'application/xml' },
      statusCode: 200,
    },
  }
}

/** Returns true for a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

describe('AwsTenantOperationResourceOwner', () => {
  test('uses delimiter-safe and encoded selectors for every scanned tenant key family', async () => {
    const requests: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          requests.push(readJsonRequestBody(request))
          return {
            response: {
              body: new TextEncoder().encode('{"Items":[]}'),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation = createOperation()

    try {
      await owner.execute(createDataJob(0), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'work-items',
        FilterExpression: '(begins_with(#tenant0, :tenant0))',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one#' },
        },
      })

      await owner.execute(createDataJob(2), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'work-item-configuration',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace%2Fone#work-item-configuration' },
          ':tenant1': { S: 'workspace%2Fone#team#' },
        },
      })

      await owner.execute(createDataJob(3), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'automation',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
          ':tenant1': { S: 'workspace%2Fone#automation' },
          ':tenant2': { S: 'workspace%2Fone#automation#' },
        },
      })

      await owner.execute(createDataJob(5), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'capacity-planning',
        KeyConditionExpression: '#partitionKey = :tenantValue',
        ExpressionAttributeValues: {
          ':tenantValue': { S: 'workspace/one' },
        },
      })

      await owner.execute(createDataJob(8), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'request-intake',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
          ':tenant1': { S: 'WORKSPACE#workspace/one' },
        },
      })

      await owner.execute(createDataJob(10), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'documents',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
          ':tenant1': { S: 'workspace/one' },
        },
      })

      await owner.execute(createDataJob(11), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'collaboration',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one#' },
        },
      })

      await owner.execute(createDataJob(13), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'notifications',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one#' },
        },
      })

      await owner.execute(createDataJob(14), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'focus',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'WORKSPACE#workspace%2Fone#' },
        },
      })

      await owner.execute(createDataJob(15), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'realtime-sessions',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
        },
      })

      await owner.execute(createDataJob(16), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'file-proofing',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'WORKSPACE#workspace/one#' },
        },
      })

      // Tables added after cursors existed run after every file namespace, so queued jobs keep
      // their indexes; with 17 data tables and 4 file namespaces the push table is index 21.
      await owner.execute(createDataJob(21), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'push-subscriptions',
        FilterExpression: '(#tenant0 = :tenant0)',
        // Every Workspace's devices share the table, so a job evaluates a wide window.
        Limit: 1_000,
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
        },
      })

      // Agent Runs follow push subscriptions as the next trailing table.
      await owner.execute(createDataJob(22), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'agent-runs',
        FilterExpression: '(#tenant0 = :tenant0)',
        Limit: 1_000,
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
        },
      })

      // Project code and Project ID reservations are one encoded sidecar partition each.
      await owner.execute(createDataJob(23), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'project-directory',
        KeyConditionExpression: '#partitionKey = :tenantValue',
        ExpressionAttributeValues: {
          ':tenantValue': { S: 'PROJECT_CODE#workspace%2Fone' },
        },
      })
      await owner.execute(createDataJob(24), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'project-directory',
        KeyConditionExpression: '#partitionKey = :tenantValue',
        ExpressionAttributeValues: {
          ':tenantValue': { S: 'PROJECT_ID#workspace%2Fone' },
        },
      })

      // Per-member and per-Team sidecars are prefix-matched and must still be owned by the
      // Workspace, because the raw Webhook prefixes can overlap a Workspace ID containing `#`.
      await owner.execute(createDataJob(25), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'project-directory',
        FilterExpression: '(begins_with(#tenant0, :tenant0) OR begins_with(#tenant1, :tenant1) OR ' +
          'begins_with(#tenant2, :tenant2) OR begins_with(#tenant3, :tenant3)) AND ' +
          '#tenantOwner = :tenantOwner',
        Limit: 1_000,
        ExpressionAttributeNames: { '#tenantOwner': 'workspaceId' },
        ExpressionAttributeValues: {
          ':tenant0': { S: 'PROJECT_QUICK_ACCESS#workspace%2Fone#' },
          ':tenant1': { S: 'MEMBER_PREFERENCES#workspace%2Fone#' },
          ':tenant2': { S: 'WEBHOOK_TEAM_GRANT#workspace/one#' },
          ':tenant3': { S: 'WEBHOOK_GRANT_CLEANUP#workspace/one#' },
          ':tenantOwner': { S: 'workspace/one' },
        },
      })

      // The Planning revision fence lives outside the Workspace's graph partition.
      await owner.execute(createDataJob(26), operation)
      expect(requests.at(-1)).toMatchObject({
        TableName: 'planning',
        KeyConditionExpression: '#partitionKey = :tenantValue',
        ExpressionAttributeValues: {
          ':tenantValue': { S: 'FENCE#workspace/one' },
        },
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('deletes push rows only while they still belong to the closing Workspace', async () => {
    const operations: Array<{ target: string | undefined, body: unknown }> = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const target = readHttpHeader(request, 'x-amz-target')
          const body = readJsonRequestBody(request)
          operations.push({ target, body })
          if (target === 'DynamoDB_20120810.Scan') {
            return {
              response: {
                body: new TextEncoder().encode(JSON.stringify({
                  Items: [
                    { pk: { S: 'endpoint#device-1' }, sk: { S: 'owner' } },
                    { pk: { S: 'member#workspace/one#ada' }, sk: { S: 'subscription#device-1' } },
                  ],
                })),
                headers: {},
                statusCode: 200,
              },
            }
          }
          // Another Workspace took the endpoint over after the scan.
          const takenOver = isRecord(body) && isRecord(body.Key) && isRecord(body.Key.sk) && body.Key.sk.S === 'owner'
          return {
            response: {
              body: new TextEncoder().encode(takenOver
                ? JSON.stringify({ __type: 'com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException', message: 'taken over' })
                : '{}'),
              headers: {},
              statusCode: takenOver ? 400 : 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({ credentials: testCredentials, region: 'ap-northeast-1' })
    const cognitoClient = new CognitoIdentityProviderClient({ credentials: testCredentials, region: 'ap-northeast-1' })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })

    try {
      const result = await owner.execute(createDataJob(21), createOperation())
      // The row another Workspace took over is kept and not counted as deleted.
      expect(result).toMatchObject({ status: 'continuing', nextJob: { cursor: { processedCount: 1 } } })
      const deletes = operations.filter((operation) => operation.target === 'DynamoDB_20120810.DeleteItem')
      // Endpoint owner rows are keyed globally, so each delete is fenced on the Workspace ID and
      // a row another Workspace took over is kept instead of failing the page.
      expect(operations.some((operation) => operation.target === 'DynamoDB_20120810.BatchWriteItem')).toBe(false)
      expect(deletes).toHaveLength(2)
      for (const { body } of deletes) {
        expect(body).toMatchObject({
          TableName: 'push-subscriptions',
          ConditionExpression: '#owner = :workspaceId',
          ExpressionAttributeNames: { '#owner': 'workspaceId' },
          ExpressionAttributeValues: { ':workspaceId': { S: 'workspace/one' } },
        })
      }
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('selects credential-auth locator partitions by nested target Workspace', async () => {
    const requests: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          requests.push(readJsonRequestBody(request))
          return {
            response: {
              body: new TextEncoder().encode('{"Items":[]}'),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'secrets',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })

    try {
      await owner.execute({
        ...createDataJob(0),
        step: 'delete-secrets',
      }, {
        ...createOperation(),
        currentStep: 'delete-secrets',
      })
      expect(requests[0]).toMatchObject({
        TableName: 'developer-platform',
        FilterExpression: '(#tenant0 = :tenant0 OR #tenant1.#tenant1_1 = :tenant1)',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'workspace/one' },
          ':tenant1': { S: 'workspace/one' },
        },
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('encrypts scan cursors and rejects tampering or cross-operation replay', async () => {
    const requests: unknown[] = []
    let requestCount = 0
    const otherTenantKey = {
      directoryTeamId: 'workspace-other#team-1',
      issueId: 'private-issue-1',
    }
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          requests.push(readJsonRequestBody(request))
          requestCount += 1
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify(requestCount === 1
                ? {
                    Items: [],
                    LastEvaluatedKey: {
                      directoryTeamId: { S: otherTenantKey.directoryTeamId },
                      issueId: { S: otherTenantKey.issueId },
                    },
                  }
                : { Items: [] })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation = createOperation()

    try {
      const first = await owner.execute(createDataJob(0), operation)
      if (first.status !== 'continuing' || !first.nextJob.cursor?.position) {
        throw new Error('Expected an encrypted continuation cursor.')
      }
      const serialized = JSON.stringify(first.nextJob)
      expect(serialized).not.toContain(otherTenantKey.directoryTeamId)
      expect(serialized).not.toContain(otherTenantKey.issueId)

      await owner.execute(first.nextJob, operation)
      expect(requests[1]).toMatchObject({
        ExclusiveStartKey: {
          directoryTeamId: { S: otherTenantKey.directoryTeamId },
          issueId: { S: otherTenantKey.issueId },
        },
      })

      const position = first.nextJob.cursor.position
      const originalBytes = Buffer.from(position, 'base64url')
      const tamperedBytes = Buffer.from(originalBytes)
      const lastByte = tamperedBytes.at(-1)
      if (lastByte === undefined) throw new Error('Expected a nonempty encrypted cursor.')
      tamperedBytes[tamperedBytes.length - 1] = lastByte ^ 1
      expect(tamperedBytes.equals(originalBytes)).toBe(false)
      const tamperedJob: TenantOperationExecutionJob = {
        ...first.nextJob,
        cursor: {
          ...first.nextJob.cursor,
          position: tamperedBytes.toString('base64url'),
        },
      }
      await expect(owner.execute(tamperedJob, operation)).rejects.toMatchObject({
        code: 'TenantOperationCursorInvalid',
      })

      const crossOperation = { ...operation, operationId: 'operation-2' }
      await expect(owner.execute({
        ...first.nextJob,
        operationId: 'operation-2',
      }, crossOperation)).rejects.toMatchObject({
        code: 'TenantOperationCursorInvalid',
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('verifies filtered scan targets a bounded page per job instead of one evaluated row', async () => {
    const requests: Array<{ target: string | undefined, body: unknown }> = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          requests.push({ target: readHttpHeader(request, 'x-amz-target'), body: readJsonRequestBody(request) })
          return {
            response: { body: new TextEncoder().encode('{"Items":[]}'), headers: {}, statusCode: 200 },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({ credentials: testCredentials, region: 'ap-northeast-1' })
    const cognitoClient = new CognitoIdentityProviderClient({ credentials: testCredentials, region: 'ap-northeast-1' })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(),
      currentStep: 'verify',
      completedSteps: ['export', 'revoke-access', 'anonymize-members', 'delete-data', 'delete-secrets'],
      revision: 6,
    }
    let job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: operation.workspaceId,
      operationId: operation.operationId,
      step: 'verify',
    }

    try {
      for (let step = 0; step < 60; step += 1) {
        if (requests.some(({ body }) => isRecord(body) && body.TableName === 'push-subscriptions')) break
        const result = await owner.execute(job, operation)
        if (result.status !== 'continuing') break
        job = result.nextJob
      }
      const pushScan = requests.find(({ body }) => isRecord(body) && body.TableName === 'push-subscriptions')
      expect(pushScan?.target).toBe('DynamoDB_20120810.Scan')
      expect(pushScan?.body).toMatchObject({ Limit: 1_000 })
      // A target read by its partition key still stops at the first residual row.
      const partitionQuery = requests.find(({ target }) => target === 'DynamoDB_20120810.Query')
      expect(partitionQuery?.body).toMatchObject({ Limit: 1 })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('continues filtered verification scans and repairs a discovered residual row', async () => {
    let requestCount = 0
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle() {
          requestCount += 1
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify(requestCount === 1
                ? {
                    Items: [],
                    LastEvaluatedKey: {
                      directoryProjectId: { S: 'workspace-other#project-1' },
                      taskId: { S: 'task-other' },
                    },
                  }
                : {
                    Items: [{
                      directoryProjectId: { S: 'workspace/one#project-1' },
                      taskId: { S: 'residual-task' },
                    }],
                  })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(),
      currentStep: 'verify',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
        'delete-secrets',
      ],
      revision: 6,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: operation.workspaceId,
      operationId: operation.operationId,
      step: 'verify',
    }

    try {
      const first = await owner.execute(job, operation)
      expect(first).toMatchObject({
        status: 'continuing',
        nextJob: { cursor: { targetIndex: 0 } },
      })
      if (first.status !== 'continuing') {
        throw new Error('Expected a verification continuation.')
      }
      expect(await owner.execute(first.nextJob, operation)).toEqual({
        status: 'repair',
        step: 'delete-data',
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('delays the first closure export snapshot until writers quiesce', async () => {
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
      clock: () => new Date('2026-08-02T00:01:00.000Z'),
    })
    const operation: TenantOperation = {
      ...createOperation(),
      currentStep: 'export',
      completedSteps: [],
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: operation.workspaceId,
      operationId: operation.operationId,
      step: 'export',
    }

    try {
      expect(await owner.execute(job, operation)).toEqual({
        status: 'continuing',
        nextJob: {
          ...job,
          cursor: {
            targetIndex: 0,
            phase: 'snapshot',
            processedCount: 0,
          },
        },
        delaySeconds: 900,
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('extends the closure quiescence while Firehose may still deliver analytics rows', async () => {
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
      // 24 hours 20 minutes after the request: past the 16-minute barrier, inside the
      // 24.5-hour one that outlasts Firehose's S3 delivery retries.
      clock: () => new Date('2026-08-03T00:20:00.000Z'),
    })
    const operation: TenantOperation = {
      ...createOperation(),
      currentStep: 'export',
      completedSteps: [],
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: operation.workspaceId,
      operationId: operation.operationId,
      step: 'export',
    }

    try {
      const result = await owner.execute(job, operation)
      expect(result.status).toBe('continuing')
      if (result.status !== 'continuing') throw new Error('Expected a delayed continuation.')
      expect(result.delaySeconds).toBe(600)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test.each([
    [32, 'agent-analytics-errors/', 'agent-analytics-errors/events/processing-failed/dt=2026-08-01/part-1'],
    [33, 'athena-results/', 'athena-results/query-1.csv'],
  ])('deletes the shared analytics prefix at index %i on closure', async (targetIndex, prefix, errorObjectKey) => {
    const workspaceId = 'workspace-1'
    let now = Date.parse('2026-08-03T00:00:00.000Z')
    const listedPrefixes: string[] = []
    const deletionBodies: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (listedPrefix) {
            listedPrefixes.push(listedPrefix)
            return createS3XmlResponse(
              `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
              `<Name>agent-analytics</Name><Prefix>${listedPrefix}</Prefix>` +
              `<MaxKeys>20</MaxKeys><IsTruncated>false</IsTruncated>` +
              `<Version><Key>${errorObjectKey}</Key><VersionId>version-1</VersionId>` +
              '<IsLatest>true</IsLatest><Size>7</Size></Version></ListVersionsResult>',
            )
          }
          deletionBodies.push(readTextRequestBody(request))
          return createS3XmlResponse(
            '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>',
          )
        },
      },
    })
    const boundary: BoundaryRow = {}
    const documentClient = createBoundaryDocumentClient(boundary)
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
      clock: () => new Date(now),
    })

    try {
      // The analytics namespaces come after the four file namespaces (17-20) and the eight trailing
      // tables (21-28), so enabling analytics moves no persisted index: the three tables are 29-31,
      // then the delivery errors (32) and the Athena query results (33).
      let job = createDataJob(targetIndex, workspaceId)
      if (targetIndex === 33) {
        // A query that read the Workspace's rows before their deletion may still write its result,
        // so the query results wait 35 minutes, longer than the Athena DML query timeout. The first
        // job sets the boundary because no analytics object was deleted.
        for (const elapsedMinutes of [0, 20, 34]) {
          now = Date.parse('2026-08-03T00:00:00.000Z') + elapsedMinutes * 60_000
          const waiting = await owner.execute(job, createOperation(workspaceId))
          if (waiting.status !== 'continuing') throw new Error('Expected a delayed continuation.')
          expect(waiting.delaySeconds).toBe(Math.min(900, (35 - elapsedMinutes) * 60))
          expect(waiting.nextJob.cursor?.targetIndex).toBe(33)
          job = waiting.nextJob
        }
        expect(listedPrefixes).toEqual([])
        expect(boundary.notBeforeMs).toBe(Date.parse('2026-08-03T00:35:00.000Z'))
        now = Date.parse('2026-08-03T00:35:00.000Z')
      }
      await owner.execute(job, createOperation(workspaceId))
      expect(listedPrefixes).toEqual([prefix])
      // The delivery errors are not read by Athena, so deleting them leaves the boundary alone.
      if (targetIndex === 32) expect(boundary.notBeforeMs).toBeUndefined()
      expect(deletionBodies).toHaveLength(1)
      expect(deletionBodies[0]).toContain(errorObjectKey)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('moves the query-result boundary when it deletes a Workspace analytics table object', async () => {
    const workspaceId = 'workspace-1'
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (!listedPrefix) {
            return createS3XmlResponse('<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>')
          }
          return createS3XmlResponse(
            `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Name>agent-analytics</Name><Prefix>${listedPrefix}</Prefix>` +
            `<MaxKeys>20</MaxKeys><IsTruncated>false</IsTruncated>` +
            `<Version><Key>${listedPrefix}dt=2026-08-01/part-1.parquet</Key><VersionId>version-1</VersionId>` +
            '<IsLatest>true</IsLatest><Size>7</Size></Version></ListVersionsResult>',
          )
        },
      },
    })
    // A repair pass that finds a late object moves an earlier boundary later.
    const boundary: BoundaryRow = { notBeforeMs: Date.parse('2026-08-02T00:00:00.000Z') }
    const documentClient = createBoundaryDocumentClient(boundary)
    const cognitoClient = new CognitoIdentityProviderClient({ credentials: testCredentials, region: 'ap-northeast-1' })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
      clock: () => new Date('2026-08-03T00:00:00.000Z'),
    })

    try {
      // Index 31 is the Work Item table of the analytics store.
      const result = await owner.execute(createDataJob(31, workspaceId), createOperation(workspaceId))
      expect(result).toMatchObject({ status: 'continuing', nextJob: { cursor: { targetIndex: 32 } } })
      expect(boundary.notBeforeMs).toBe(Date.parse('2026-08-03T00:35:00.000Z'))
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test.each<[string, string, string, TenantOperationResourceOwnerResult['status']]>([
    ['a query result newer than the boundary', 'athena-results/', '2026-08-03T00:36:00.000Z', 'completed'],
    ['a query result from before the boundary', 'athena-results/', '2026-08-03T00:20:00.000Z', 'repair'],
    // The closure was requested at 2026-08-02T00:00Z, so its quiescence ended at 2026-08-03T00:30Z.
    ['a delivery error after the quiescence', 'agent-analytics-errors/', '2026-08-03T00:40:00.000Z', 'completed'],
    ['a delivery error from before the quiescence ended', 'agent-analytics-errors/', '2026-08-02T12:00:00.000Z', 'repair'],
  ])('verifies the shared analytics prefixes with %s', async (_label, sharedPrefix, resultModifiedAt, expected) => {
    const workspaceId = 'workspace-1'
    const secretsManagerClient = new SecretsManagerClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle() {
          return { response: { body: new TextEncoder().encode('{"SecretList":[]}'), headers: {}, statusCode: 200 } }
        },
      },
    })
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix') ?? ''
          // Another Workspace wrote an object after the deletion; every other namespace is empty.
          const version = listedPrefix === sharedPrefix
            ? `<Version><Key>${sharedPrefix}object-2</Key><VersionId>version-1</VersionId>` +
              `<IsLatest>true</IsLatest><LastModified>${resultModifiedAt}</LastModified><Size>7</Size></Version>`
            : ''
          return createS3XmlResponse(
            `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Name>bucket</Name><Prefix>${listedPrefix}</Prefix>` +
            `<MaxKeys>1</MaxKeys><IsTruncated>false</IsTruncated>${version}</ListVersionsResult>`,
          )
        },
      },
    })
    const boundary: BoundaryRow = { notBeforeMs: Date.parse('2026-08-03T00:35:00.000Z') }
    const evidenceWrites: unknown[] = []
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          const recordKey = isRecord(body) && isRecord(body.Key) && isRecord(body.Key.recordKey) ? body.Key.recordKey.S : undefined
          if (typeof recordKey === 'string' && recordKey.startsWith('CLOSURE_QUERY_RESULT_BOUNDARY#')) {
            const payload = { Item: { notBeforeMs: { N: String(boundary.notBeforeMs) } } }
            return { response: { body: new TextEncoder().encode(JSON.stringify(payload)), headers: {}, statusCode: 200 } }
          }
          // The evidence record of the completed verification.
          evidenceWrites.push(body)
          return { response: { body: new TextEncoder().encode('{}'), headers: {}, statusCode: 200 } }
        },
      },
    }))
    const cognitoClient = new CognitoIdentityProviderClient({ credentials: testCredentials, region: 'ap-northeast-1' })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
      clock: () => new Date('2026-08-03T01:00:00.000Z'),
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      currentStep: 'verify',
      completedSteps: ['export', 'revoke-access', 'anonymize-members', 'delete-data', 'delete-secrets'],
      revision: 6,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'verify',
      cursor: { targetIndex: 27, processedCount: 25 },
    }

    try {
      const result = await owner.execute(job, operation)
      expect(result.status).toBe(expected)
      if (expected === 'repair') expect(result).toEqual({ status: 'repair', step: 'delete-data' })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
      secretsManagerClient.destroy()
    }
  })

  test('continues verifying a long listing of the shared query results in the next job', async () => {
    const resultModifiedAt = '2026-08-03T00:36:00.000Z'
    const workspaceId = 'workspace-1'
    const secretsManagerClient = new SecretsManagerClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle() {
          return { response: { body: new TextEncoder().encode('{"SecretList":[]}'), headers: {}, statusCode: 200 } }
        },
      },
    })
    const queryResultPages: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix') ?? ''
          const keyMarker = readHttpQueryValue(request, 'key-marker')
          if (listedPrefix === 'athena-results/') queryResultPages.push(keyMarker ?? '')
          // The first page of newer results is truncated; the second, read from its marker, ends.
          const firstPage = listedPrefix === 'athena-results/' && !keyMarker
          const version = listedPrefix === 'athena-results/'
            ? `<Version><Key>athena-results/query-${firstPage ? 1 : 2}.csv</Key><VersionId>version-1</VersionId>` +
              `<IsLatest>true</IsLatest><LastModified>${resultModifiedAt}</LastModified><Size>7</Size></Version>`
            : ''
          return createS3XmlResponse(
            `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Name>bucket</Name><Prefix>${listedPrefix}</Prefix>` +
            `<MaxKeys>1</MaxKeys><IsTruncated>${firstPage}</IsTruncated>` +
            `${firstPage ? '<NextKeyMarker>athena-results/query-1.csv</NextKeyMarker><NextVersionIdMarker>version-1</NextVersionIdMarker>' : ''}` +
            `${version}</ListVersionsResult>`,
          )
        },
      },
    })
    const boundary: BoundaryRow = { notBeforeMs: Date.parse('2026-08-03T00:35:00.000Z') }
    const evidenceWrites: unknown[] = []
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          const recordKey = isRecord(body) && isRecord(body.Key) && isRecord(body.Key.recordKey) ? body.Key.recordKey.S : undefined
          if (typeof recordKey === 'string' && recordKey.startsWith('CLOSURE_QUERY_RESULT_BOUNDARY#')) {
            const payload = { Item: { notBeforeMs: { N: String(boundary.notBeforeMs) } } }
            return { response: { body: new TextEncoder().encode(JSON.stringify(payload)), headers: {}, statusCode: 200 } }
          }
          // The evidence record of the completed verification.
          evidenceWrites.push(body)
          return { response: { body: new TextEncoder().encode('{}'), headers: {}, statusCode: 200 } }
        },
      },
    }))
    const cognitoClient = new CognitoIdentityProviderClient({ credentials: testCredentials, region: 'ap-northeast-1' })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
      clock: () => new Date('2026-08-03T01:00:00.000Z'),
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      currentStep: 'verify',
      completedSteps: ['export', 'revoke-access', 'anonymize-members', 'delete-data', 'delete-secrets'],
      revision: 6,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'verify',
      cursor: { targetIndex: 27, processedCount: 25 },
    }

    try {
      const first = await owner.execute(job, operation)
      if (first.status !== 'continuing') throw new Error('Expected a continuation.')
      expect(first.nextJob.cursor?.targetIndex).toBe(27)
      expect(first.nextJob.cursor?.position).toEqual(expect.any(String))
      const second = await owner.execute(first.nextJob, operation)
      expect(second.status).toBe('completed')
      expect(queryResultPages).toEqual(['', 'athena-results/query-1.csv'])
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
      secretsManagerClient.destroy()
    }
  })

  test.each([37, 38])('skips the shared analytics namespace at export index %i without listing it', async (targetIndex) => {
    const s3Requests: unknown[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          s3Requests.push(request)
          return createS3XmlResponse('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>')
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: { ...createConfig(), agentAnalyticsBucketName: 'agent-analytics' },
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: 'workspace-1',
      operationId: 'operation-1',
      step: 'snapshot',
      // 22 export tables, 4 file namespaces, 8 trailing tables, and the 3 analytics tables come first.
      cursor: { targetIndex, phase: 'snapshot', processedCount: 0, snapshotRunId: 'a'.repeat(32) },
    }

    try {
      const result = await owner.execute(job, operation)
      expect(s3Requests).toEqual([])
      expect(result).toMatchObject({ status: 'continuing', nextJob: { cursor: { targetIndex: targetIndex + 1 } } })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('redacts reusable credentials before writing an export page', async () => {
    const dynamoRequests: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          dynamoRequests.push(readJsonRequestBody(request))
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify({
                Items: [{
                  scopeKey: { S: 'WORKSPACE#workspace-1#USER#member-1' },
                  recordKey: { S: 'SNOOZE#team-1#work-item-1' },
                  title: { S: 'Visible title' },
                  apiToken: { S: 'reusable-secret' },
                  tokenHash: { S: 'capability-digest' },
                  auth: { S: 'push-auth-secret' },
                }],
              })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const exportBodies: string[] = []
    const exportPaths: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          exportBodies.push(readTextRequestBody(request))
          if (isRecord(request)) {
            const path = Reflect.get(request, 'path')
            if (typeof path === 'string') exportPaths.push(path)
          }
          return {
            response: {
              body: new Uint8Array(),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: 'workspace-1',
      operationId: 'operation-1',
      step: 'snapshot',
      cursor: {
        targetIndex: 18,
        phase: 'snapshot',
        processedCount: 0,
        snapshotRunId: 'a'.repeat(32),
      },
    }

    try {
      const result = await owner.execute(job, operation)

      expect(result).toMatchObject({ status: 'continuing' })
      expect(exportBodies).toHaveLength(1)
      expect(exportBodies[0]).toContain('Visible title')
      expect(exportBodies[0]).toContain('[REDACTED]')
      expect(exportBodies[0]).not.toContain('reusable-secret')
      expect(exportBodies[0]).not.toContain('capability-digest')
      expect(exportBodies[0]).not.toContain('push-auth-secret')
      expect(dynamoRequests[0]).toMatchObject({
        TableName: 'focus',
        ExpressionAttributeValues: {
          ':tenant0': { S: 'WORKSPACE#workspace-1#' },
        },
      })
      expect(exportPaths[0]).toContain(`/snapshot-runs/${'a'.repeat(32)}/data/focus/`)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  for (const includeMalformedRow of [false, true]) test(includeMalformedRow
    ? 'fails the export page instead of skipping a malformed audit event'
    : 'exports audit events only through the public audit event view', async () => {
    const auditEvent = createAuditEvent({
      context: createMutationAuditContext({
        workspaceId: 'workspace-1',
        actor: { id: 'member-1', kind: 'user' },
        idempotencyKey: 'audit-export-redaction',
        request: { method: 'POST', path: '/api/projects', body: { name: 'Visible' } },
        source: {
          kind: 'api',
          route: '/api/projects',
          ipAddress: '198.51.100.23',
          userAgent: 'SecretAgent/1.0',
        },
      }),
      eventType: 'project.created',
      entity: { type: 'project', id: 'project-1' },
      summary: 'Visible audit summary',
      expiresAt: 1_900_000_000,
    })
    const storedRow = {
      ...auditEvent,
      directoryId: 'workspace-1',
      actorKey: 'workspace-1#user#member-1',
    }
    const dynamoRequests: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          dynamoRequests.push(readJsonRequestBody(request))
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify({
                Items: includeMalformedRow
                  ? [
                      toDynamoAttributeMap(storedRow),
                      toDynamoAttributeMap({ directoryId: 'workspace-1', eventId: 'malformed-1', ipAddress: '203.0.113.9' }),
                    ]
                  : [toDynamoAttributeMap(storedRow)],
              })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const exportBodies: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          exportBodies.push(readTextRequestBody(request))
          return {
            response: {
              body: new Uint8Array(),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: 'workspace-1',
      operationId: 'operation-1',
      step: 'snapshot',
      cursor: {
        targetIndex: 11,
        phase: 'snapshot',
        processedCount: 0,
        snapshotRunId: 'a'.repeat(32),
      },
    }

    try {
      if (includeMalformedRow) {
        await expect(owner.execute(job, operation)).rejects.toMatchObject({
          status: 503,
          code: 'TenantExportAuditEventInvalid',
        })
        expect(exportBodies).toEqual([])
        return
      }
      await owner.execute(job, operation)

      expect(dynamoRequests[0]).toMatchObject({ TableName: 'audit-events' })
      expect(exportBodies).toHaveLength(1)
      const records = exportBodies[0]!.trim().split('\n').map((line) => JSON.parse(line))
      expect(records).toEqual([
        { resource: 'audit-events', record: JSON.parse(JSON.stringify(toAuditEventView(auditEvent))) },
      ])
      for (const hidden of [
        '198.51.100.23',
        'SecretAgent/1.0',
        auditEvent.requestFingerprint,
        'actorKey',
      ]) {
        expect(exportBodies[0]).not.toContain(hidden)
      }
      expect(exportBodies[0]).toContain('Visible audit summary')
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('exports only the NDJSON parts of asynchronous audit export jobs', async () => {
    const workspaceId = 'workspace/one'
    const auditPrefix = `audit-exports/${createHash('sha256').update(workspaceId).digest('hex')}/`
    const exportId = 'c'.repeat(32)
    const partKey = `${auditPrefix}${exportId}/part-00001-${'d'.repeat(64)}.ndjson`
    const listedKeys = [
      `${auditPrefix}${exportId}/job.json`,
      `${auditPrefix}index/0000000000001-${exportId}`,
      partKey,
    ]
    const listedPrefixes: string[] = []
    const copiedSources: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (readHttpQueryValue(request, 'list-type') === '2' && listedPrefix) {
            listedPrefixes.push(listedPrefix)
            const contents = listedKeys
              .map((key) => `<Contents><Key>${key}</Key><Size>7</Size></Contents>`)
              .join('')
            return createS3XmlResponse(
              `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
              `<Name>audit-exports</Name><Prefix>${listedPrefix}</Prefix>` +
              `<KeyCount>${listedKeys.length}</KeyCount><MaxKeys>20</MaxKeys>` +
              `<IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
            )
          }
          const copySource = readHttpHeader(request, 'x-amz-copy-source')
          if (copySource) {
            copiedSources.push(decodeURIComponent(copySource))
            return createS3XmlResponse(
              '<CopyObjectResult><ETag>"etag-1"</ETag></CopyObjectResult>',
            )
          }
          throw new Error('Unexpected S3 export request.')
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'snapshot',
      cursor: {
        targetIndex: 25,
        phase: 'snapshot',
        processedCount: 0,
        snapshotRunId: 'b'.repeat(32),
      },
    }

    try {
      const result = await owner.execute(job, operation)

      expect(result).toMatchObject({ status: 'continuing' })
      expect(listedPrefixes).toEqual([auditPrefix])
      expect(copiedSources).toEqual([`audit-exports/${partKey}`])
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('exports regular, Request Intake, and Work Item import objects', async () => {
    const workspaceId = 'workspace/one'
    const requestWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
      .slice(0, 32)
    const requestObjectKey =
      `workspaces/${requestWorkspaceDigest}/request-submissions/attachment-1/content`
    const importWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
    const importObjectKey =
      `work-item-imports/${importWorkspaceDigest}/job-1/source.source`
    const listedPrefixes: string[] = []
    const copiedSources: string[] = []
    const copiedPaths: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (readHttpQueryValue(request, 'list-type') === '2' && listedPrefix) {
            listedPrefixes.push(listedPrefix)
            const objectKey = listedPrefixes.length === 2
              ? requestObjectKey
              : listedPrefixes.length === 3
                ? importObjectKey
                : undefined
            const contents = objectKey
              ? `<Contents><Key>${objectKey}</Key><Size>7</Size></Contents>`
              : ''
            return createS3XmlResponse(
              `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
              `<Name>tenant-files</Name><Prefix>${listedPrefix}</Prefix>` +
              `<KeyCount>${contents ? '1' : '0'}</KeyCount><MaxKeys>20</MaxKeys>` +
              `<IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
            )
          }
          const copySource = readHttpHeader(request, 'x-amz-copy-source')
          if (copySource) {
            copiedSources.push(copySource)
            if (isRecord(request)) {
              const path = Reflect.get(request, 'path')
              if (typeof path === 'string') copiedPaths.push(path)
            }
            return createS3XmlResponse(
              '<CopyObjectResult><ETag>"etag-1"</ETag></CopyObjectResult>',
            )
          }
          throw new Error('Unexpected S3 export request.')
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'snapshot',
      cursor: {
        targetIndex: 22,
        phase: 'snapshot',
        processedCount: 0,
        snapshotRunId: 'b'.repeat(32),
      },
    }

    try {
      const regularFiles = await owner.execute(job, operation)
      if (regularFiles.status !== 'continuing') {
        throw new Error('Expected the Request Intake namespace continuation.')
      }
      const requestAttachments = await owner.execute(
        regularFiles.nextJob,
        operation,
      )
      if (requestAttachments.status !== 'continuing') {
        throw new Error('Expected the Work Item import namespace continuation.')
      }
      const importSources = await owner.execute(
        requestAttachments.nextJob,
        operation,
      )
      if (importSources.status !== 'continuing') {
        throw new Error('Expected the export snapshot completion continuation.')
      }

      expect(listedPrefixes).toEqual([
        `workspaces/${encodeURIComponent(workspaceId)}/files/`,
        `workspaces/${requestWorkspaceDigest}/request-submissions/`,
        `work-item-imports/${importWorkspaceDigest}/`,
      ])
      expect(copiedSources).toHaveLength(2)
      expect(copiedSources[0]).toContain(requestWorkspaceDigest)
      expect(copiedSources[1]).toContain(importObjectKey)
      expect(copiedPaths).toHaveLength(2)
      expect(copiedPaths[0]).toContain(
        '/snapshot/request-intake-attachments/attachment-1/content',
      )
      expect(copiedPaths[1]).toContain(
        '/snapshot/work-item-import-sources/job-1/source.source',
      )
      expect(importSources.nextJob.cursor?.targetIndex).toBe(25)
      expect(importSources.nextJob.cursor?.snapshotRunId).toBe('b'.repeat(32))
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('keeps restarted and redelivered export snapshots from duplicating data pages', async () => {
    const dynamoRequests: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          dynamoRequests.push(body)
          const hasStartKey = isRecord(body) && body.ExclusiveStartKey !== undefined
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify(hasStartKey
                ? { Items: [{ issueId: { S: 'issue-2' } }] }
                : {
                    Items: [{ issueId: { S: 'issue-1' } }],
                    LastEvaluatedKey: {
                      issueId: { S: 'issue-1' },
                      directoryTeamId: { S: 'workspace-1#team-1' },
                    },
                  })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const exportPaths: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          if (isRecord(request)) {
            const path = Reflect.get(request, 'path')
            if (typeof path === 'string') exportPaths.push(path)
          }
          return {
            response: { body: new Uint8Array(), headers: {}, statusCode: 200 },
          }
        },
      },
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      kind: 'export',
      currentStep: 'snapshot',
      completedSteps: [],
      exportFormat: 'jsonl',
      revision: 1,
    }
    const freshJob: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: 'workspace-1',
      operationId: 'operation-1',
      step: 'snapshot',
    }

    try {
      const firstRun = await owner.execute(freshJob, operation)
      const resumedRun = await owner.execute(freshJob, operation)
      if (firstRun.status !== 'continuing' || resumedRun.status !== 'continuing') {
        throw new Error('Expected snapshot continuations.')
      }
      const firstRunId = firstRun.nextJob.cursor?.snapshotRunId
      const resumedRunId = resumedRun.nextJob.cursor?.snapshotRunId
      expect(firstRunId).toMatch(/^[a-f0-9]{32}$/u)
      expect(resumedRunId).toMatch(/^[a-f0-9]{32}$/u)
      expect(resumedRunId).not.toBe(firstRunId)
      expect(exportPaths[0]).toContain(`/snapshot-runs/${firstRunId}/data/work-items/`)
      expect(exportPaths[1]).toContain(`/snapshot-runs/${resumedRunId}/data/work-items/`)

      // A redelivered page message sends a second continuation with a fresh ciphertext. Both
      // branches must write the next page to the same object instead of a second copy.
      const pageJob: TenantOperationExecutionJob = {
        ...freshJob,
        cursor: {
          targetIndex: 0,
          phase: 'snapshot',
          processedCount: 0,
          snapshotRunId: 'c'.repeat(32),
        },
      }
      const original = await owner.execute(pageJob, operation)
      const redelivered = await owner.execute(pageJob, operation)
      if (original.status !== 'continuing' || redelivered.status !== 'continuing') {
        throw new Error('Expected snapshot continuations.')
      }
      expect(exportPaths[2]).toBe(exportPaths[3])
      expect(redelivered.nextJob.cursor?.position)
        .not.toBe(original.nextJob.cursor?.position)
      await owner.execute(original.nextJob, operation)
      await owner.execute(redelivered.nextJob, operation)
      expect(exportPaths[4]).toContain(`/snapshot-runs/${'c'.repeat(32)}/data/work-items/`)
      expect(exportPaths[5]).toBe(exportPaths[4])
      expect(exportPaths[4]).not.toBe(exportPaths[2])

      // A continuation queued before snapshot runs existed restarts from the first target.
      const legacy = await owner.execute({
        ...freshJob,
        cursor: { targetIndex: 5, phase: 'snapshot', processedCount: 40 },
      }, operation)
      if (legacy.status !== 'continuing') throw new Error('Expected a restarted run.')
      expect(dynamoRequests.at(-1)).toMatchObject({ TableName: 'work-items' })
      expect(dynamoRequests.at(-1)).not.toHaveProperty('ExclusiveStartKey')
      expect(legacy.nextJob.cursor).toMatchObject({ targetIndex: 0, processedCount: 1 })
      expect(legacy.nextJob.cursor?.snapshotRunId).toMatch(/^[a-f0-9]{32}$/u)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('records the completed snapshot run in the marker and the manifest', async () => {
    const objects = new Map<string, string>()
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          if (!isRecord(request)) throw new Error('Expected an S3 request.')
          const path = Reflect.get(request, 'path')
          const method = Reflect.get(request, 'method')
          if (typeof path !== 'string') throw new Error('Expected an S3 path.')
          if (method === 'PUT') {
            objects.set(path, readTextRequestBody(request))
            return {
              response: { body: new Uint8Array(), headers: { etag: '"etag-1"' }, statusCode: 200 },
            }
          }
          const stored = objects.get(path)
          if (method === 'GET' && stored !== undefined) {
            return {
              response: {
                body: Readable.from([Buffer.from(stored)]),
                headers: { etag: '"marker-etag"' },
                statusCode: 200,
              },
            }
          }
          throw new Error(`Unexpected S3 request ${String(method)} ${path}`)
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'export',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      currentStep: 'export',
      completedSteps: [],
      revision: 1,
    }
    const runId = 'd'.repeat(32)

    try {
      const snapshotDone = await owner.execute({
        version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
        workspaceId: 'workspace-1',
        operationId: 'operation-1',
        step: 'export',
        cursor: {
          // 22 tables, 4 file namespaces, and 8 trailing tables precede the completion index.
          targetIndex: 34,
          phase: 'snapshot',
          processedCount: 12,
          snapshotRunId: runId,
        },
      }, operation)
      if (snapshotDone.status !== 'continuing') {
        throw new Error('Expected the prepare continuation.')
      }
      expect(snapshotDone.nextJob.cursor).toEqual({
        targetIndex: 0,
        phase: 'prepare',
        processedCount: 12,
      })
      const markerEntry = [...objects].find(([path]) => path.endsWith('/snapshot-complete.json'))
      expect(JSON.parse(markerEntry?.[1] ?? '{}')).toMatchObject({
        snapshotRunId: runId,
        processedCount: 12,
      })

      await owner.execute(snapshotDone.nextJob, operation)
      const manifestEntry = [...objects].find(([path]) => path.endsWith('/manifest.json'))
      const manifest: unknown = JSON.parse(manifestEntry?.[1] ?? '{}')
      expect(manifest).toMatchObject({
        schemaVersion: 2,
        snapshotRunId: runId,
        snapshotMarkerEtag: 'marker-etag',
      })
      expect(isRecord(manifest) && String(manifest.snapshotDataPrefix))
        .toEndWith(`/snapshot-runs/${runId}/data/`)

      // A marker written before snapshot runs existed still prepares, in the legacy layout.
      if (!markerEntry) throw new Error('Expected the snapshot marker.')
      objects.set(markerEntry[0], JSON.stringify({ schemaVersion: 1, processedCount: 12 }))
      const legacyPrepared = await owner.execute(snapshotDone.nextJob, operation)
      expect(legacyPrepared.status).toBe('continuing')
      const legacyManifest: unknown = JSON.parse(
        [...objects].find(([path]) => path.endsWith('/manifest.json'))?.[1] ?? '{}',
      )
      expect(legacyManifest).toMatchObject({ schemaVersion: 2 })
      expect(legacyManifest).not.toHaveProperty('snapshotRunId')

      objects.set(markerEntry[0], JSON.stringify({ schemaVersion: 2, snapshotRunId: '../x' }))
      await expect(owner.execute(snapshotDone.nextJob, operation)).rejects.toMatchObject({
        code: 'TenantExportSnapshotMarkerInvalid',
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('deletes every version from all tenant object namespaces', async () => {
    const workspaceId = 'workspace-1'
    const requestWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
      .slice(0, 32)
    const requestObjectKey =
      `workspaces/${requestWorkspaceDigest}/request-submissions/attachment-1/content`
    const importWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
    const importObjectKey =
      `work-item-imports/${importWorkspaceDigest}/job-1/source.source`
    const listedPrefixes: string[] = []
    const deletionBodies: string[] = []
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (listedPrefix) {
            listedPrefixes.push(listedPrefix)
            const objectKey = listedPrefixes.length === 2
              ? requestObjectKey
              : listedPrefixes.length === 3
                ? importObjectKey
                : undefined
            const version = objectKey
              ? `<Version><Key>${objectKey}</Key>` +
                `<VersionId>version-${listedPrefixes.length}</VersionId>` +
                '<IsLatest>true</IsLatest><Size>7</Size></Version>'
              : ''
            return createS3XmlResponse(
              `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
              `<Name>tenant-files</Name><Prefix>${listedPrefix}</Prefix>` +
              `<MaxKeys>20</MaxKeys><IsTruncated>false</IsTruncated>` +
              `${version}</ListVersionsResult>`,
            )
          }
          const body = readTextRequestBody(request)
          deletionBodies.push(body)
          return createS3XmlResponse(
            '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>',
          )
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'data',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation = createOperation(workspaceId)

    try {
      const regularFiles = await owner.execute(
        createDataJob(17, workspaceId),
        operation,
      )
      if (regularFiles.status !== 'continuing') {
        throw new Error('Expected the Request Intake deletion continuation.')
      }
      const requestAttachments = await owner.execute(
        regularFiles.nextJob,
        operation,
      )
      if (requestAttachments.status !== 'continuing') {
        throw new Error('Expected the Work Item import deletion continuation.')
      }
      const importSources = await owner.execute(
        requestAttachments.nextJob,
        operation,
      )
      if (importSources.status !== 'continuing') {
        throw new Error('Expected the data-deletion evidence continuation.')
      }

      expect(listedPrefixes).toEqual([
        `workspaces/${workspaceId}/files/`,
        `workspaces/${requestWorkspaceDigest}/request-submissions/`,
        `work-item-imports/${importWorkspaceDigest}/`,
      ])
      expect(deletionBodies).toHaveLength(2)
      expect(deletionBodies[0]).toContain(requestObjectKey)
      expect(deletionBodies[0]).toContain('version-2')
      expect(deletionBodies[1]).toContain(importObjectKey)
      expect(deletionBodies[1]).toContain('version-3')
      expect(importSources.nextJob.cursor?.targetIndex).toBe(20)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })

  test('repairs closure when a Work Item import source version remains', async () => {
    const workspaceId = 'workspace-1'
    const requestWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
      .slice(0, 32)
    const importWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
    const importObjectKey =
      `work-item-imports/${importWorkspaceDigest}/job-1/source.source`
    const listedPrefixes: string[] = []
    const secretsManagerClient = new SecretsManagerClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle() {
          return {
            response: {
              body: new TextEncoder().encode('{"SecretList":[]}'),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const listedPrefix = readHttpQueryValue(request, 'prefix')
          if (!listedPrefix) throw new Error('Expected an S3 list request.')
          listedPrefixes.push(listedPrefix)
          const version = listedPrefixes.length === 3
            ? `<Version><Key>${importObjectKey}</Key>` +
              '<VersionId>version-1</VersionId><IsLatest>true</IsLatest>' +
              '<Size>7</Size></Version>'
            : ''
          return createS3XmlResponse(
            `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Name>tenant-files</Name><Prefix>${listedPrefix}</Prefix>` +
            `<MaxKeys>1</MaxKeys><IsTruncated>false</IsTruncated>` +
            `${version}</ListVersionsResult>`,
          )
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      currentStep: 'verify',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
        'delete-secrets',
      ],
      revision: 6,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'verify',
      cursor: { targetIndex: 27, processedCount: 25 },
    }

    try {
      expect(await owner.execute(job, operation)).toEqual({
        status: 'repair',
        step: 'delete-data',
      })
      expect(listedPrefixes).toEqual([
        `workspaces/${workspaceId}/files/`,
        `workspaces/${requestWorkspaceDigest}/request-submissions/`,
        `work-item-imports/${importWorkspaceDigest}/`,
      ])
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
      secretsManagerClient.destroy()
    }
  })

  test('deletes both Automation secret namespaces with encrypted pagination', async () => {
    const workspaceId = 'workspace/one'
    const workspaceHash = createHash('sha256').update(workspaceId).digest('hex')
    const outboundSecret = `mukuroji/automation-webhooks/${workspaceHash}/partner-primary`
    const inboundSecret = `mukuroji/automation-inbound-webhooks/${workspaceHash}/endpoint-1`
    const secretRequests: unknown[] = []
    let listRequestCount = 0
    const secretsManagerClient = new SecretsManagerClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          secretRequests.push(body)
          const isListRequest = isRecord(body) && Array.isArray(body.Filters)
          let responseBody: Record<string, unknown> = {}
          if (isListRequest) {
            listRequestCount += 1
            responseBody = listRequestCount === 1
              ? {
                  SecretList: [{ Name: outboundSecret }],
                  NextToken: 'provider-secret-token',
                }
              : listRequestCount === 3
                ? { SecretList: [{ Name: inboundSecret }] }
                : { SecretList: [] }
          }
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify(responseBody)),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle() {
          return {
            response: {
              body: new TextEncoder().encode('{}'),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    }))
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'secrets',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      currentStep: 'delete-secrets',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
      ],
      revision: 5,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'delete-secrets',
      cursor: { targetIndex: 2, processedCount: 0 },
    }

    try {
      const outboundPage = await owner.execute(job, operation)
      if (outboundPage.status !== 'continuing') {
        throw new Error('Expected an outbound secret continuation.')
      }
      expect(JSON.stringify(outboundPage.nextJob)).not.toContain(
        'provider-secret-token',
      )
      const outboundComplete = await owner.execute(outboundPage.nextJob, operation)
      if (outboundComplete.status !== 'continuing') {
        throw new Error('Expected an inbound namespace continuation.')
      }
      const inboundComplete = await owner.execute(outboundComplete.nextJob, operation)
      if (inboundComplete.status !== 'continuing') {
        throw new Error('Expected an evidence continuation.')
      }
      expect(await owner.execute(inboundComplete.nextJob, operation)).toMatchObject({
        status: 'completed',
        evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })

      const serializedRequests = JSON.stringify(secretRequests)
      expect(serializedRequests).toContain(
        `mukuroji/automation-webhooks/${workspaceHash}/`,
      )
      expect(serializedRequests).toContain(
        `mukuroji/automation-inbound-webhooks/${workspaceHash}/`,
      )
      const deletedSecretIds = secretRequests.flatMap((request) =>
        isRecord(request) && typeof request.SecretId === 'string'
          ? [request.SecretId]
          : []
      )
      expect(deletedSecretIds).toEqual([outboundSecret, inboundSecret])
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
      secretsManagerClient.destroy()
    }
  })

  test('repairs closure when an Automation secret remains after table deletion', async () => {
    const workspaceId = 'workspace/one'
    const workspaceHash = createHash('sha256').update(workspaceId).digest('hex')
    const inboundPrefix = `mukuroji/automation-inbound-webhooks/${workspaceHash}/`
    const secretsManagerClient = new SecretsManagerClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          const serialized = JSON.stringify(body)
          return {
            response: {
              body: new TextEncoder().encode(JSON.stringify({
                SecretList: serialized.includes(inboundPrefix)
                  ? [{ Name: `${inboundPrefix}endpoint-1` }]
                  : [],
              })),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    }))
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'verification',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
    })
    const operation: TenantOperation = {
      ...createOperation(workspaceId),
      currentStep: 'verify',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
        'delete-secrets',
      ],
      revision: 6,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId,
      operationId: operation.operationId,
      step: 'verify',
      cursor: { targetIndex: 27, processedCount: 25 },
    }

    try {
      expect(await owner.execute(job, operation)).toEqual({
        status: 'repair',
        step: 'delete-secrets',
      })
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
      secretsManagerClient.destroy()
    }
  })

  test('pseudonymizes retained control-plane member fields before deletion', async () => {
    const writtenItems: unknown[] = []
    const lowLevelClient = new DynamoDBClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
      requestHandler: {
        async handle(request: unknown) {
          const body = readJsonRequestBody(request)
          if (!isRecord(body)) throw new Error('Expected a DynamoDB request body.')
          if (typeof body.KeyConditionExpression === 'string') {
            return {
              response: {
                body: new TextEncoder().encode(JSON.stringify({
                  Items: [
                    {
                      workspaceId: { S: 'workspace-1' },
                      recordKey: { S: 'PROFILE' },
                      kind: { S: 'profile' },
                      payload: {
                        S: JSON.stringify({
                          ownerMemberKey: 'owner@example.com',
                          status: 'closing',
                        }),
                      },
                    },
                    {
                      workspaceId: { S: 'workspace-1' },
                      recordKey: { S: 'OPERATION#older-export' },
                      kind: { S: 'operation' },
                      payload: {
                        S: JSON.stringify({
                          requestedBy: 'admin@example.com',
                          updatedBy: 'executor:tenant-export',
                        }),
                      },
                    },
                    {
                      workspaceId: { S: 'workspace-1' },
                      recordKey: { S: 'OPERATION#operation-1' },
                      kind: { S: 'operation' },
                      payload: {
                        S: JSON.stringify({
                          operationId: 'operation-1',
                          requestedBy: 'owner@example.com',
                          updatedBy: 'executor:tenant-access-revocation',
                        }),
                      },
                    },
                    {
                      workspaceId: { S: 'workspace-1' },
                      recordKey: { S: 'WORK_CALENDAR#TEAM#core-team#' },
                      entryType: { S: 'work-calendar' },
                      revision: { N: '2' },
                      updatedBy: { S: 'user#calendar@example.com' },
                    },
                  ],
                })),
                headers: {},
                statusCode: 200,
              },
            }
          }
          if (isRecord(body.Item)) writtenItems.push(body.Item)
          return {
            response: {
              body: new TextEncoder().encode('{}'),
              headers: {},
              statusCode: 200,
            },
          }
        },
      },
    })
    const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
    const s3Client = new S3Client({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const cognitoClient = new CognitoIdentityProviderClient({
      credentials: testCredentials,
      region: 'ap-northeast-1',
    })
    const owner = new AwsTenantOperationResourceOwner({
      owner: 'identity',
      documentClient,
      s3Client,
      cognitoClient,
      secretsManagerClient: inertSecretsManagerClient,
      config: createConfig(),
      pseudonymKey: testPseudonymKey,
      clock: () => new Date('2026-08-02T00:05:00.000Z'),
    })
    const operation: TenantOperation = {
      ...createOperation('workspace-1'),
      currentStep: 'anonymize-members',
      completedSteps: ['export', 'revoke-access'],
      revision: 3,
    }
    const job: TenantOperationExecutionJob = {
      version: TENANT_OPERATION_EXECUTION_JOB_VERSION,
      workspaceId: 'workspace-1',
      operationId: 'operation-1',
      step: 'anonymize-members',
      cursor: { targetIndex: 1, processedCount: 2 },
    }

    try {
      const result = await owner.execute(job, operation)
      const serializedWrites = JSON.stringify(writtenItems)

      expect(result).toMatchObject({
        status: 'completed',
        evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })
      expect(serializedWrites).toContain('deleted+')
      expect(serializedWrites).not.toContain('owner@example.com')
      expect(serializedWrites).not.toContain('admin@example.com')
      // A work calendar row keeps its actor on the row rather than in a payload.
      expect(serializedWrites).not.toContain('calendar@example.com')
      expect(serializedWrites).toContain('executor:tenant-export')
      expect(writtenItems).toHaveLength(4)
    } finally {
      documentClient.destroy()
      s3Client.destroy()
      cognitoClient.destroy()
    }
  })
})

/**
 * Encodes a plain value as a DynamoDB JSON attribute value for fake low-level responses.
 *
 * @param value - Plain JSON-compatible value.
 * @returns The DynamoDB attribute value.
 */
function toDynamoAttributeValue(value: unknown): unknown {
  if (value === null || value === undefined) return { NULL: true }
  if (typeof value === 'string') return { S: value }
  if (typeof value === 'number') return { N: String(value) }
  if (typeof value === 'boolean') return { BOOL: value }
  if (Array.isArray(value)) return { L: value.map(toDynamoAttributeValue) }
  if (isRecord(value)) return { M: toDynamoAttributeMap(value) }
  throw new TypeError('Unsupported DynamoDB test value.')
}

/**
 * Encodes a plain record as a DynamoDB JSON item for fake low-level responses.
 *
 * @param record - Plain JSON-compatible record.
 * @returns The DynamoDB item.
 */
function toDynamoAttributeMap(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, toDynamoAttributeValue(entry)]),
  )
}
