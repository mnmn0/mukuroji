import type { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { PGlite } from '@electric-sql/pglite'
import { createDynamoDbDocumentClient, createDynamoDbSdkClient } from '../../aws/dynamodb-client'
import { createBunPostgresDatabase } from './bun-postgres-database'
import type { PostgresDatabase } from './postgres-store'
import { PostgresDynamoDbRequestHandler } from './request-handler'

/** Which DynamoDB a storage test runs against. */
export type DynamoDbTestBackendName = 'compat' | 'floci'

/** A DynamoDB client for storage tests, backed by the compat layer or by Floci. */
export type DynamoDbTestBackend = {
  /** Backend the client talks to. */
  name: DynamoDbTestBackendName
  /** Low-level client. */
  client: DynamoDBClient
  /** Document client over `client`, configured like the server's. */
  documentClient: DynamoDBDocumentClient
  /** Prefix that keeps this run's table names apart from other runs on a shared Floci. */
  tablePrefix: string
  /** Releases the database or the client. */
  close(): Promise<void>
}

/**
 * Opens the backend that `MUKUROJI_DYNAMODB_TEST_BACKEND` names.
 *
 * - `compat` (default): the PostgreSQL compat layer on an in-process PGlite database, or on
 *   `MUKUROJI_TEST_POSTGRES_URL` when that is set.
 * - `floci`: the Floci emulator at `MUKUROJI_TEST_DYNAMODB_ENDPOINT` (default `http://localhost:4566`).
 *
 * @param environment - Environment to read.
 * @returns The opened backend.
 */
export async function openDynamoDbTestBackend(
  environment: Record<string, string | undefined> = process.env,
): Promise<DynamoDbTestBackend> {
  const name = environment.MUKUROJI_DYNAMODB_TEST_BACKEND ?? 'compat'
  const tablePrefix = `t${crypto.randomUUID().slice(0, 8)}-`
  const credentials = { accessKeyId: 'local', secretAccessKey: 'local' }
  if (name === 'floci') {
    const client = createDynamoDbSdkClient({
      region: 'us-east-1',
      credentials,
      endpoint: environment.MUKUROJI_TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:4566',
    }, {})
    return { name, client, documentClient: createDynamoDbDocumentClient(client), tablePrefix, close: async () => client.destroy() }
  }
  if (name !== 'compat') throw new Error(`Unknown MUKUROJI_DYNAMODB_TEST_BACKEND ${name}`)
  const database = openTestPostgresDatabase(environment)
  // The aws platform keeps the given requestHandler, which lets a test use the compat layer
  // without registering the process-wide onprem handler.
  const client = createDynamoDbSdkClient({
    region: 'local',
    credentials,
    endpoint: 'http://dynamodb-compat.invalid',
    requestHandler: new PostgresDynamoDbRequestHandler(database),
  }, {})
  return { name, client, documentClient: createDynamoDbDocumentClient(client), tablePrefix, close: () => database.close() }
}

/**
 * Opens the PostgreSQL database for storage tests.
 *
 * @param environment - Environment whose `MUKUROJI_TEST_POSTGRES_URL` selects a real server.
 * @returns That server's database, or a new in-process PGlite database.
 */
export function openTestPostgresDatabase(
  environment: Record<string, string | undefined> = process.env,
): PostgresDatabase & { close(): Promise<void> } {
  const url = environment.MUKUROJI_TEST_POSTGRES_URL
  return url ? createBunPostgresDatabase(url) : createPGliteDatabase()
}

/**
 * Opens an in-memory PGlite database, which runs PostgreSQL in-process so CI needs no server.
 *
 * @returns The database.
 */
function createPGliteDatabase(): PostgresDatabase & { close(): Promise<void> } {
  const pglite = new PGlite()
  const toRows = (rows: unknown[]) => rows.map((row) => {
    if (typeof row !== 'object' || row === null) throw new TypeError('PGlite returned a row that is not an object')
    return Object.fromEntries(Object.entries(row))
  })
  return {
    query: async (text, params) => toRows((await pglite.query(text, [...params])).rows),
    transaction: (work) => pglite.transaction((transaction) => work({
      query: async (text, params) => toRows((await transaction.query(text, [...params])).rows),
    })),
    close: () => pglite.close(),
  }
}
