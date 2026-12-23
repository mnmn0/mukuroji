import { S3Client } from '@aws-sdk/client-s3'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { registerOnpremAwsSdkClientSettings } from '../aws/aws-sdk-client'
import { registerOnpremDynamoDbRequestHandler } from '../aws/dynamodb-client'
import { readDeploymentPlatform } from '../config/deployment-platform'
import type { ServerEnvironment } from '../config/server-config'
import { createBunPostgresDatabase, type BunPostgresDatabase } from './dynamodb-compat/bun-postgres-database'
import { PostgresDynamoDbRequestHandler } from './dynamodb-compat/request-handler'

/**
 * Where an onprem process sends DynamoDB requests: `postgres` is the compatibility layer, `floci`
 * the Floci emulator at the configured DynamoDB endpoint, for verification only.
 */
export type OnpremDynamoDbBackend = 'postgres' | 'floci'

/** Shared dependencies of the onprem process entries. */
export interface OnpremPlatform {
  /** PostgreSQL database named by `MUKUROJI_POSTGRES_URL`. */
  readonly database: BunPostgresDatabase
  /** Where DynamoDB requests go. */
  readonly dynamoDbBackend: OnpremDynamoDbBackend
}

/**
 * Prepares an onprem process before any application module is imported.
 *
 * Composing the application creates AWS SDK clients, so the DynamoDB handler and the S3 settings
 * have to be registered first. Process entries therefore import the application dynamically.
 *
 * @param environment - Mutable process environment.
 * @returns The PostgreSQL database and the selected DynamoDB backend.
 * @throws Error when the platform, the database URL, or the backend is not configured correctly.
 */
export function prepareOnpremPlatform(environment: Record<string, string | undefined>): OnpremPlatform {
  const { databaseUrl, dynamoDbBackend, s3PathStyle } = readOnpremConfiguration(environment)
  const database = createBunPostgresDatabase(databaseUrl)
  registerOnpremDynamoDbRequestHandler(
    dynamoDbBackend === 'postgres' ? new PostgresDynamoDbRequestHandler(database) : new NodeHttpHandler(),
  )
  if (s3PathStyle) registerOnpremAwsSdkClientSettings(S3Client, { forcePathStyle: true })
  // No onprem worker runs an accepted tenant closure or export, and a closure would leave the
  // Workspace blocked. The routes stay closed until #947 adds the outbox that runs them.
  environment.TENANT_LIFECYCLE_OPERATIONS = 'disabled'
  return { database, dynamoDbBackend }
}

/** Validated settings that only the onprem entries read. */
export interface OnpremConfiguration {
  /** PostgreSQL connection URL. */
  readonly databaseUrl: string
  /** Where DynamoDB requests go. */
  readonly dynamoDbBackend: OnpremDynamoDbBackend
  /** Whether S3 URLs put the bucket in the path instead of the host name. */
  readonly s3PathStyle: boolean
}

/**
 * Reads the settings that only the onprem entries use.
 *
 * @param environment - Process environment.
 * @returns The validated settings.
 * @throws Error when a setting is missing or unknown.
 */
export function readOnpremConfiguration(environment: ServerEnvironment): OnpremConfiguration {
  if (readDeploymentPlatform(environment) !== 'onprem') {
    throw new Error('The onprem entries need MUKUROJI_PLATFORM=onprem.')
  }
  const databaseUrl = environment.MUKUROJI_POSTGRES_URL?.trim()
  if (!databaseUrl) throw new Error('MUKUROJI_POSTGRES_URL is required on onprem.')
  const dynamoDbBackend = environment.MUKUROJI_ONPREM_DYNAMODB?.trim() || 'postgres'
  if (dynamoDbBackend !== 'postgres' && dynamoDbBackend !== 'floci') {
    throw new Error('MUKUROJI_ONPREM_DYNAMODB must be postgres or floci.')
  }
  return { databaseUrl, dynamoDbBackend, s3PathStyle: environment.MUKUROJI_S3_FORCE_PATH_STYLE?.trim() === 'true' }
}
