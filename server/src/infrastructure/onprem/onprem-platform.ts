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
 * @throws Error when the platform, the database URL, the backend, or a required secret is not configured correctly.
 */
export function prepareOnpremPlatform(environment: Record<string, string | undefined>): OnpremPlatform {
  const { databaseUrl, dynamoDbBackend, objectStorageCredentials, objectStorageRegion } = readOnpremConfiguration(environment)
  const database = createBunPostgresDatabase(databaseUrl)
  registerOnpremDynamoDbRequestHandler(
    dynamoDbBackend === 'postgres' ? new PostgresDynamoDbRequestHandler(database) : new NodeHttpHandler(),
  )
  // The clients that sign browser URLs always use path-style with a custom endpoint, and the Web
  // image's CSP allows only that endpoint's host. Every other S3 client follows them.
  // The credentials are set here too, because Request Intake builds its client with fixed
  // development credentials whenever an endpoint is configured, and authenticated storage refuses those.
  // The region is the storage's own: AWS_REGION stays the region of DynamoDB, Cognito, and SQS,
  // whose resources an emulator may keep apart by region.
  registerOnpremAwsSdkClientSettings(S3Client, {
    forcePathStyle: true,
    credentials: objectStorageCredentials,
    ...(objectStorageRegion === undefined ? {} : { region: objectStorageRegion }),
  })
  // No onprem worker runs an accepted tenant closure or export, and a closure would leave the
  // Workspace blocked. The routes stay closed until #947 adds the outbox that runs them.
  environment.TENANT_LIFECYCLE_OPERATIONS = 'disabled'
  return { database, dynamoDbBackend }
}

/**
 * Refuses a DynamoDB backend without the audit change stream.
 *
 * Notifications and Automation start from that stream, which the compatibility layer lacks until
 * #947. Stopping is safer than a worker that silently never sends them.
 *
 * @param backend - Selected DynamoDB backend.
 * @throws Error when the backend has no change stream.
 */
export function requireChangeStream(backend: OnpremDynamoDbBackend): void {
  if (backend !== 'floci') {
    throw new Error('The onprem worker needs MUKUROJI_ONPREM_DYNAMODB=floci until the compatibility layer has a change stream (#947).')
  }
}

/** Credentials of the S3-compatible object storage. */
export interface ObjectStorageCredentials {
  /** Access key ID from `AWS_ACCESS_KEY_ID`. */
  readonly accessKeyId: string
  /** Secret access key from `AWS_SECRET_ACCESS_KEY`. */
  readonly secretAccessKey: string
}

/** Validated settings that only the onprem entries read. */
export interface OnpremConfiguration {
  /** PostgreSQL connection URL. */
  readonly databaseUrl: string
  /** Where DynamoDB requests go. */
  readonly dynamoDbBackend: OnpremDynamoDbBackend
  /** Credentials every S3 client of the process uses. */
  readonly objectStorageCredentials: ObjectStorageCredentials
  /**
   * Region every S3 client of the process signs with, from `MUKUROJI_OBJECT_STORAGE_REGION`.
   * Without it the clients keep the region their callers pass, which is `AWS_REGION`.
   */
  readonly objectStorageRegion?: string
}

/**
 * Shortest accepted secret, in the characters `String.length` counts. The code that reads the
 * secrets asks for 32 characters or for 32 UTF-8 bytes, and 32 characters are never fewer bytes.
 */
const MINIMUM_SECRET_LENGTH = 32

/** What a required secret has to look like. */
interface RequiredSecret {
  /** Environment variable that holds the secret. */
  readonly name: string
  /** Accepted form, for the error message. */
  readonly form: string
  /** Returns whether a value has the accepted form. */
  readonly accepts: (value: string) => boolean
}

/**
 * Describes a secret that may be any text that is long enough.
 *
 * @param name - Environment variable.
 * @returns The requirement.
 */
function textSecret(name: string): RequiredSecret {
  return {
    name,
    form: `at least ${MINIMUM_SECRET_LENGTH} characters without surrounding spaces`,
    accepts: (value) => value === value.trim() && value.length >= MINIMUM_SECRET_LENGTH,
  }
}

/**
 * Secrets for which the server otherwise uses a value published in this repository, or a random
 * one that differs between pods. AWS and local development keep those fallbacks.
 */
const requiredSecrets: readonly RequiredSecret[] = [
  {
    name: 'MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY',
    form: '64 lowercase hexadecimal characters',
    accepts: (value) => /^[0-9a-f]{64}$/u.test(value),
  },
  {
    name: 'AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY',
    form: '32 bytes in base64',
    accepts: (value) => /^[A-Za-z0-9+/]{43}=$/u.test(value),
  },
  textSecret('CONNECTOR_SYNC_CURSOR_SIGNING_SECRET'),
  textSecret('DEVELOPER_PLATFORM_SECRET_PROTECTOR_KEY'),
  textSecret('DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET'),
  textSecret('ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET'),
  textSecret('PUBLIC_API_CURSOR_SECRET'),
  textSecret('REQUEST_TOKEN_HASH_SECRET'),
]

/**
 * Refuses to start without every required secret. The message names variables, never their values.
 *
 * @param environment - Process environment.
 * @throws Error when a secret is missing or malformed.
 */
function requireSecrets(environment: ServerEnvironment): void {
  const problems = requiredSecrets
    .filter(({ name, accepts }) => !accepts(environment[name] ?? ''))
    .map(({ name, form }) => `${name} (${form})`)
  if (problems.length > 0) throw new Error(`Required onprem secrets are missing or malformed: ${problems.join(', ')}.`)
}

/**
 * Reads the settings that only the onprem entries use.
 *
 * @param environment - Process environment.
 * @returns The validated settings.
 * @throws Error when a setting or a required secret is missing or malformed.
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
  requireSecrets(environment)
  const accessKeyId = environment.AWS_ACCESS_KEY_ID
  const secretAccessKey = environment.AWS_SECRET_ACCESS_KEY
  // Without them a client would fall back to credentials published in this repository.
  if (!accessKeyId?.trim() || !secretAccessKey?.trim()) {
    throw new Error('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY of the object storage are required on onprem.')
  }
  const objectStorageRegion = environment.MUKUROJI_OBJECT_STORAGE_REGION?.trim()
  return {
    databaseUrl,
    dynamoDbBackend,
    objectStorageCredentials: { accessKeyId, secretAccessKey },
    ...(objectStorageRegion ? { objectStorageRegion } : {}),
  }
}
