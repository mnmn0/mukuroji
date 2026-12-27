import { createHash } from 'node:crypto'
import {
  DynamoDbGoogleCalendarCredentialRepository,
  CapacityPlanningError,
  HttpGoogleCalendarApi,
  SecretsManagerGoogleCalendarConfigSource,
  createKmsCalendarCredentialCipher,
  createLocalCalendarCredentialCipher,
  type CalendarCredentialCipher,
  type GoogleCalendarConfigSource,
} from '../../modules/capacity-planning'
import { createSecretsManagerClient } from '../../infrastructure/aws/secrets-manager-client'
import { readDeploymentPlatform } from '../../infrastructure/config/deployment-platform'
import { isExplicitLocalHttpEndpoint } from './api-runtime-environment'

/** Ports shared by the Google Calendar connection and its reader. */
export type GoogleCalendarPorts = {
  /** OAuth client source. */
  config: GoogleCalendarConfigSource
  /** Connection store. */
  repository: DynamoDbGoogleCalendarCredentialRepository
  /** Credential cipher. */
  cipher: CalendarCredentialCipher
  /** Google calls. */
  api: HttpGoogleCalendarApi
}

/**
 * Creates the durable Google Calendar ports: the OAuth client from Secrets Manager, connections in
 * the capacity planning table, and refresh tokens encrypted with KMS (ADR 0135). Without a KMS key,
 * only a local emulator table of a development process may hold tokens under the publicly known local
 * key; against any other table and on onprem, members cannot connect Google Calendar.
 *
 * @param tableName - Capacity planning table.
 * @param documentClient - Configured DocumentClient.
 * @param environment - Runtime environment with the KMS key.
 * @param production - Whether the runtime is production, which requires KMS.
 * @returns The ports.
 */
export function createGoogleCalendarPorts(
  tableName: string,
  documentClient: ConstructorParameters<typeof DynamoDbGoogleCalendarCredentialRepository>[1],
  environment: Readonly<Record<string, string | undefined>>,
  production: boolean,
): GoogleCalendarPorts {
  const cipher = createCalendarCredentialCipher(environment, production)
  return {
    config: cipher ? new SecretsManagerGoogleCalendarConfigSource(createSecretsManagerClient()) : NO_GOOGLE_CALENDAR_CLIENT,
    repository: new DynamoDbGoogleCalendarCredentialRepository(tableName, documentClient),
    cipher: cipher ?? UNAVAILABLE_CALENDAR_CREDENTIAL_CIPHER,
    api: new HttpGoogleCalendarApi(),
  }
}

/** OAuth client source of a runtime that cannot protect tokens: Google Calendar is not connectable. */
const NO_GOOGLE_CALENDAR_CLIENT: GoogleCalendarConfigSource = {
  /**
   * Reports that no OAuth client is registered.
   *
   * @returns Always `undefined`.
   */
  async read() {
    return undefined
  },
}

/** Cipher of a runtime that cannot protect tokens; it refuses every value. */
const UNAVAILABLE_CALENDAR_CREDENTIAL_CIPHER: CalendarCredentialCipher = {
  /**
   * Refuses to encrypt.
   *
   * @returns Never.
   * @throws CapacityPlanningError 503 always.
   */
  async encrypt() {
    throw calendarCredentialUnavailable()
  },
  /**
   * Refuses to decrypt.
   *
   * @returns Never.
   * @throws CapacityPlanningError 503 always.
   */
  async decrypt() {
    throw calendarCredentialUnavailable()
  },
}

/**
 * Creates the error of a runtime that cannot protect calendar tokens.
 *
 * @returns A 503 capacity-planning error.
 */
function calendarCredentialUnavailable(): CapacityPlanningError {
  return new CapacityPlanningError(503, 'CalendarCredentialUnavailable', 'The calendar connection could not be protected or read.')
}

/**
 * Selects the calendar credential cipher: the KMS envelope whenever a key is set, and the publicly
 * known local key only when the table is a local emulator's. The table is told by its explicit
 * endpoint rather than by `NODE_ENV`, since a non-production process can still point at AWS.
 *
 * @param environment - Runtime environment.
 * @param production - Whether the runtime is production.
 * @returns Cipher bound to the Workspace and member; `undefined` when tokens cannot be protected here.
 * @throws TypeError when production lacks the KMS key ID.
 */
function createCalendarCredentialCipher(
  environment: Readonly<Record<string, string | undefined>>,
  production: boolean,
): CalendarCredentialCipher | undefined {
  const keyId = environment.CALENDAR_CREDENTIAL_KMS_KEY_ID?.trim()
  if (keyId) return createKmsCalendarCredentialCipher(keyId)
  if (production) throw new TypeError('CALENDAR_CREDENTIAL_KMS_KEY_ID must be set for Google Calendar connections.')
  // onprem reaches its table through a local-looking endpoint, but its tokens are real.
  if (readDeploymentPlatform(environment) === 'onprem') return undefined
  return isExplicitLocalHttpEndpoint(environment.DYNAMODB_ENDPOINT?.trim())
    ? createLocalCalendarCredentialCipher(LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY)
    : undefined
}

/**
 * Publicly known fallback key for local development without KMS; production requires KMS.
 */
export const LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY = createHash('sha256')
  .update('mukuroji-local-development-calendar-credential-key')
  .digest()

