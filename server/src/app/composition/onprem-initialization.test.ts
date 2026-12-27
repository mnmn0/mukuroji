import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { S3Client } from '@aws-sdk/client-s3'
import { initializeOnprem, readBucketVersioning, type OnpremInitializationSteps } from './onprem-initialization'

const environment = {
  FILE_BUCKET_NAME: 'files',
  WORK_ITEM_IMPORT_BUCKET_NAME: 'imports',
  WORK_ITEM_IMPORT_QUEUE_URL: 'http://queue/imports',
  WEBHOOK_DELIVERY_QUEUE_URL: 'http://queue/webhooks',
  CONNECTOR_SYNC_QUEUE_URL: 'http://queue/connectors',
  COGNITO_USER_POOL_ID: 'pool',
  COGNITO_CLIENT_ID: 'client',
  WORK_ITEMS_TABLE_NAME: 'work-items',
  WORKSPACE_ACCESS_TABLE_NAME: 'access',
  AUDIT_EVENTS_TABLE_NAME: 'audit',
  AUTOMATION_TABLE_NAME: 'automation',
  PLANNING_TABLE_NAME: 'planning',
  FOCUS_TABLE_NAME: 'focus',
  MUKUROJI_WORKSPACE_DIRECTORY_ID: 'workspace',
}

/** Versioning element that the S3 server answers for each bucket. */
const versioning = new Map<string, string>()
// A real client and server, so the test covers how the SDK reads a bucket whose status was never set.
const server = Bun.serve({
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    const status = versioning.get(url.pathname.split('/')[1] ?? '')
    if (status === undefined) return new Response(null, { status: 404 })
    return new Response(`<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${status}</VersioningConfiguration>`)
  },
})
const s3 = new S3Client({
  region: 'us-east-1', endpoint: server.url.href, forcePathStyle: true, maxAttempts: 1,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
})
const info = spyOn(console, 'info').mockImplementation(() => undefined)
afterAll(async () => {
  info.mockRestore()
  await server.stop(true)
})

const enabled = '<Status>Enabled</Status>'
let calls: string[] = []
beforeEach(() => {
  calls = []
  versioning.clear()
  versioning.set('files', enabled).set('imports', enabled)
})

/** Steps that record the changes they are asked to make. */
function steps(overrides: Partial<OnpremInitializationSteps> = {}): OnpremInitializationSteps {
  return {
    assertSchemaCompatible: async () => undefined,
    readBucketVersioning: (bucket) => readBucketVersioning(s3, bucket),
    checkQueue: async () => undefined,
    checkUserPoolClient: async () => undefined,
    readTableStream: async (tableName) => tableName === 'audit' ? 'stream' : undefined,
    ensureTables: async () => { calls.push('tables') },
    migrateSchema: async () => {
      calls.push('schema')
      return [1]
    },
    ...overrides,
  }
}

test('creates tables and then migrates the schema once every check passed', async () => {
  await initializeOnprem(environment, steps())
  expect(calls).toEqual(['tables', 'schema'])
})

test('ends support for older releases only when the operator set the permission to true', async () => {
  const permissions: boolean[] = []
  const recording = steps({
    migrateSchema: async (allowIncompatible) => {
      permissions.push(allowIncompatible)
      return []
    },
  })
  for (const value of [undefined, 'false', '1', ' true ']) {
    await initializeOnprem({ ...environment, MUKUROJI_ONPREM_ALLOW_INCOMPATIBLE_SCHEMA: value }, recording)
  }
  expect(permissions).toEqual([false, false, false, true])
})

test.each([
  ['files', '', 'not set'],
  ['imports', '', 'not set'],
  ['files', '<Status>Suspended</Status>', 'Suspended'],
  ['imports', '<Status>Suspended</Status>', 'Suspended'],
])('changes nothing when only bucket %s has versioning "%s"', async (bucket, status, reason) => {
  versioning.set(bucket, status)
  const failure = await initializeOnprem(environment, steps()).catch((error: unknown) => error)
  expect(failure).toMatchObject({
    message: `bucket ${bucket} is not ready.`,
    cause: { message: `Versioning must be Enabled but is ${reason}.` },
  })
  expect(calls).toEqual([])
})

test('changes nothing when a bucket, a queue, or the user pool client is missing', async () => {
  const missing = () => Promise.reject(new Error('missing'))
  versioning.delete('imports')
  await expect(initializeOnprem(environment, steps())).rejects.toThrow('bucket imports is not ready.')
  versioning.set('imports', enabled)
  await expect(initializeOnprem(environment, steps({ checkQueue: missing }))).rejects.toThrow('queue WORK_ITEM_IMPORT_QUEUE_URL')
  await expect(initializeOnprem(environment, steps({ checkUserPoolClient: missing }))).rejects.toThrow('user pool pool')
  await expect(initializeOnprem({ ...environment, COGNITO_CLIENT_ID: ' ' }, steps())).rejects.toThrow('COGNITO_CLIENT_ID is required')
  expect(calls).toEqual([])
})

test('does not migrate when a configured table is missing or the audit table has no stream', async () => {
  const withoutFocus = async (tableName: string) => {
    if (tableName === 'focus') throw new Error('missing')
    return 'stream'
  }
  await expect(initializeOnprem(environment, steps({ readTableStream: withoutFocus }))).rejects.toThrow('table focus is not ready.')
  await expect(initializeOnprem(environment, steps({ readTableStream: async () => undefined }))).rejects.toThrow('table audit is not ready.')
  expect(calls).toEqual(['tables', 'tables'])
})
