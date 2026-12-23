import { DescribeTableCommand } from '@aws-sdk/client-dynamodb'
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs'
import { createAwsSdkClient } from '../infrastructure/aws/aws-sdk-client'
import { createDynamoDbClient } from '../infrastructure/aws/dynamodb-client'
import { createSqsClient } from '../infrastructure/aws/sqs-client'
import { loadServerConfig } from '../infrastructure/config/server-config'
import { prepareOnpremPlatform } from '../infrastructure/onprem/onprem-platform'
import { assertWorkerSchemaCompatible, migrateWorkerSchema } from '../infrastructure/onprem/worker/worker-schema'

/**
 * Reads a variable the installation cannot work without.
 *
 * @param name - Variable name.
 * @returns The value.
 */
function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required by the onprem initialization.`)
  return value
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

// onprem initialization entry (Bun), run by the Helm hook Job before pods of a new revision start.
// Read-only checks come first and the schema migration last, so a dependency that is not ready
// leaves the database as the running release needs it. Every step can run again.
const { database, dynamoDbBackend } = prepareOnpremPlatform(process.env)
await assertWorkerSchemaCompatible(database)

const s3 = createAwsSdkClient(S3Client, { region: loadServerConfig().awsRegion })
for (const variable of ['FILE_BUCKET_NAME', 'WORK_ITEM_IMPORT_BUCKET_NAME']) {
  const bucket = requireEnvironment(variable)
  await check(`bucket ${bucket}`, () => s3.send(new HeadBucketCommand({ Bucket: bucket })))
}

const sqs = createSqsClient()
for (const variable of ['WORK_ITEM_IMPORT_QUEUE_URL', 'WEBHOOK_DELIVERY_QUEUE_URL', 'CONNECTOR_SYNC_QUEUE_URL']) {
  const queueUrl = requireEnvironment(variable)
  await check(`queue ${variable}`, () => sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['VisibilityTimeout'] }),
  ))
}

const dynamoDb = createDynamoDbClient()
for (const variable of ['WORK_ITEMS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME']) {
  const tableName = requireEnvironment(variable)
  await check(`table ${tableName}`, () => dynamoDb.send(new DescribeTableCommand({ TableName: tableName })))
}
if (dynamoDbBackend === 'floci') {
  // Only creates missing tables. The audit table is one of them, so it is checked afterwards.
  const { ensureFlociTables } = await import('../app/composition/floci-tables')
  await ensureFlociTables({
    auditEventsTableName: requireEnvironment('AUDIT_EVENTS_TABLE_NAME'),
    automationTableName: requireEnvironment('AUTOMATION_TABLE_NAME'),
    planningTableName: requireEnvironment('PLANNING_TABLE_NAME'),
    workspaceId: requireEnvironment('MUKUROJI_WORKSPACE_DIRECTORY_ID'),
  })
}
const auditTableName = requireEnvironment('AUDIT_EVENTS_TABLE_NAME')
await check(`table ${auditTableName}`, () => dynamoDb.send(new DescribeTableCommand({ TableName: auditTableName })))

const applied = await migrateWorkerSchema(database)
console.info(applied.length > 0 ? `worker schema: applied ${applied.join(', ')}` : 'worker schema: up to date')
await database.close()
console.info('onprem initialization finished')
process.exit(0)
