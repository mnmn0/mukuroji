import { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } from '@aws-sdk/client-cognito-identity-provider'
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb'
import { GetBucketVersioningCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs'
import { createAwsSdkClient } from '../../infrastructure/aws/aws-sdk-client'
import { createDynamoDbClient } from '../../infrastructure/aws/dynamodb-client'
import { createSqsClient } from '../../infrastructure/aws/sqs-client'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { prepareOnpremPlatform, requireChangeStream } from '../../infrastructure/onprem/onprem-platform'
import { assertWorkerSchemaCompatible, migrateWorkerSchema } from '../../infrastructure/onprem/worker/worker-schema'
import type { FlociTablesInput } from './floci-tables'

/** What the initialization reads and changes. Every step can run again. */
export interface OnpremInitializationSteps {
  /** Fails when this release cannot use the database, without changing it. */
  readonly assertSchemaCompatible: () => Promise<unknown>
  /** Fails when a bucket cannot be reached; returns its versioning status, `undefined` before it was ever set. */
  readonly readBucketVersioning: (bucket: string) => Promise<string | undefined>
  /** Fails when a queue does not exist. */
  readonly checkQueue: (queueUrl: string) => Promise<unknown>
  /** Fails when a user pool has no such client. */
  readonly checkUserPoolClient: (userPoolId: string, clientId: string) => Promise<unknown>
  /** Fails when a table does not exist; returns the ARN of its change stream, if it has one. */
  readonly readTableStream: (tableName: string) => Promise<string | undefined>
  /** Creates the tables that are missing. */
  readonly ensureTables: (input: FlociTablesInput) => Promise<void>
  /**
   * Brings the worker schema up to date; returns the versions it applied.
   *
   * @param allowIncompatible - Whether the operator allowed migrations that end support for older releases.
   */
  readonly migrateSchema: (allowIncompatible: boolean) => Promise<readonly number[]>
}

/**
 * Checks what a release needs, then creates missing tables, then migrates the worker schema.
 *
 * Read-only checks come first and the schema migration last, so a dependency that is not ready
 * leaves the database as the running release needs it.
 *
 * @param environment - Process environment.
 * @param steps - Reads and changes to run.
 * @throws Error naming the dependency that is not ready.
 */
export async function initializeOnprem(
  environment: Readonly<Record<string, string | undefined>>,
  steps: OnpremInitializationSteps,
): Promise<void> {
  /**
   * Reads a variable the installation cannot work without.
   *
   * @param name - Variable name.
   * @returns The value.
   */
  function requireEnvironment(name: string): string {
    const value = environment[name]?.trim()
    if (!value) throw new Error(`${name} is required by the onprem initialization.`)
    return value
  }

  await steps.assertSchemaCompatible()
  for (const variable of ['FILE_BUCKET_NAME', 'WORK_ITEM_IMPORT_BUCKET_NAME']) {
    const bucket = requireEnvironment(variable)
    await check(`bucket ${bucket}`, async () => {
      // Attachments and imports name one object version, which only an enabled bucket keeps.
      const status = await steps.readBucketVersioning(bucket)
      if (status !== 'Enabled') throw new Error(`Versioning must be Enabled but is ${status ?? 'not set'}.`)
    })
  }
  for (const variable of ['WORK_ITEM_IMPORT_QUEUE_URL', 'WEBHOOK_DELIVERY_QUEUE_URL', 'CONNECTOR_SYNC_QUEUE_URL']) {
    const queueUrl = requireEnvironment(variable)
    await check(`queue ${variable}`, () => steps.checkQueue(queueUrl))
  }
  const userPoolId = requireEnvironment('COGNITO_USER_POOL_ID')
  const clientId = requireEnvironment('COGNITO_CLIENT_ID')
  await check(`user pool ${userPoolId}`, () => steps.checkUserPoolClient(userPoolId, clientId))
  for (const variable of ['WORK_ITEMS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME']) {
    const tableName = requireEnvironment(variable)
    await check(`table ${tableName}`, () => steps.readTableStream(tableName))
  }

  const auditEventsTableName = requireEnvironment('AUDIT_EVENTS_TABLE_NAME')
  await steps.ensureTables({
    auditEventsTableName,
    automationTableName: requireEnvironment('AUTOMATION_TABLE_NAME'),
    planningTableName: requireEnvironment('PLANNING_TABLE_NAME'),
    workspaceId: requireEnvironment('MUKUROJI_WORKSPACE_DIRECTORY_ID'),
  })
  const tableNames = Object.entries(environment)
    .filter(([name]) => name.endsWith('_TABLE_NAME'))
    .flatMap(([, value]) => value?.trim() || [])
  for (const tableName of new Set(tableNames)) {
    await check(`table ${tableName}`, async () => {
      const streamArn = await steps.readTableStream(tableName)
      if (tableName === auditEventsTableName && !streamArn) {
        throw new Error('The worker reads its change stream, but the table has none.')
      }
    })
  }

  const applied = await steps.migrateSchema(environment.MUKUROJI_ONPREM_ALLOW_INCOMPATIBLE_SCHEMA?.trim() === 'true')
  console.info(applied.length > 0 ? `worker schema: applied ${applied.join(', ')}` : 'worker schema: up to date')
}

/**
 * Runs one named check so that a failure says which dependency is not ready.
 *
 * @param name - Dependency and resource, without secrets.
 * @param run - Check to run.
 */
async function check(name: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch (error) {
    throw new Error(`${name} is not ready.`, { cause: error })
  }
  console.info(`${name}: ok`)
}

/**
 * Reads the versioning status of a bucket.
 *
 * @param s3 - S3 client.
 * @param bucket - Bucket name.
 * @returns `Enabled`, `Suspended`, or `undefined` before versioning was ever set.
 */
export async function readBucketVersioning(s3: S3Client, bucket: string): Promise<string | undefined> {
  await s3.send(new HeadBucketCommand({ Bucket: bucket }))
  return (await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status
}

/**
 * Prepares the platform and initializes the installation that the environment names.
 *
 * @param environment - Mutable process environment.
 */
export async function runOnpremInitialization(environment: Record<string, string | undefined>): Promise<void> {
  const { database, dynamoDbBackend } = prepareOnpremPlatform(environment)
  requireChangeStream(dynamoDbBackend)
  const config = loadServerConfig()
  const s3 = createAwsSdkClient(S3Client, { region: config.awsRegion })
  const sqs = createSqsClient()
  const cognito = createAwsSdkClient(CognitoIdentityProviderClient, {
    region: config.awsRegion,
    ...(config.cognitoEndpoint ? { endpoint: config.cognitoEndpoint } : {}),
  })
  const dynamoDb = createDynamoDbClient()
  await initializeOnprem(environment, {
    assertSchemaCompatible: () => assertWorkerSchemaCompatible(database),
    readBucketVersioning: (bucket) => readBucketVersioning(s3, bucket),
    checkQueue: (queueUrl) => sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['VisibilityTimeout'] }),
    ),
    checkUserPoolClient: (userPoolId, clientId) => cognito.send(
      new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: clientId }),
    ),
    readTableStream: async (tableName) =>
      (await dynamoDb.send(new DescribeTableCommand({ TableName: tableName }))).Table?.LatestStreamArn,
    ensureTables: async (input) => {
      // Imported after the platform is prepared, because it composes the application.
      const { ensureFlociTables } = await import('./floci-tables')
      await ensureFlociTables(input)
    },
    migrateSchema: (allowIncompatible) => migrateWorkerSchema(database, undefined, allowIncompatible),
  })
  await database.close()
  console.info('onprem initialization finished')
}
