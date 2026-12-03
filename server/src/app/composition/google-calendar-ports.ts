import { createHash } from 'node:crypto'
import {
  DynamoDbGoogleCalendarCredentialRepository,
  HttpGoogleCalendarApi,
  SecretsManagerGoogleCalendarConfigSource,
  createKmsCalendarCredentialCipher,
  createLocalCalendarCredentialCipher,
  type CalendarCredentialCipher,
  type GoogleCalendarConfigSource,
} from '../../modules/capacity-planning'
import { createSecretsManagerClient } from '../../infrastructure/aws/secrets-manager-client'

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
 * the capacity planning table, and refresh tokens encrypted with KMS (ADR 0135).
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
  return {
    config: new SecretsManagerGoogleCalendarConfigSource(createSecretsManagerClient()),
    repository: new DynamoDbGoogleCalendarCredentialRepository(tableName, documentClient),
    cipher: createCalendarCredentialCipher(environment, production),
    api: new HttpGoogleCalendarApi(),
  }
}

/**
 * Selects the calendar credential cipher: KMS envelope in production, a fixed local key otherwise.
 *
 * @param environment - Runtime environment.
 * @param production - Whether the runtime is production.
 * @returns Cipher bound to the Workspace and member.
 * @throws TypeError when production lacks the KMS key ID.
 */
function createCalendarCredentialCipher(
  environment: Readonly<Record<string, string | undefined>>,
  production: boolean,
): CalendarCredentialCipher {
  const keyId = environment.CALENDAR_CREDENTIAL_KMS_KEY_ID?.trim()
  if (keyId) return createKmsCalendarCredentialCipher(keyId)
  if (production) throw new TypeError('CALENDAR_CREDENTIAL_KMS_KEY_ID must be set for Google Calendar connections.')
  return createLocalCalendarCredentialCipher(LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY)
}

/**
 * Publicly known fallback key for local development without KMS; production requires KMS.
 */
export const LOCAL_DEVELOPMENT_CALENDAR_CREDENTIAL_KEY = createHash('sha256')
  .update('mukuroji-local-development-calendar-credential-key')
  .digest()

