import { FirehoseClient, type FirehoseClientConfig } from '@aws-sdk/client-firehose'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { loadServerConfig, type ServerConfig } from '../config/server-config'

/** Milliseconds a Firehose connection may take to open. */
const FIREHOSE_CONNECTION_TIMEOUT_MILLISECONDS = 3_000

/** Milliseconds a Firehose request may wait for its response before it fails. */
const FIREHOSE_REQUEST_TIMEOUT_MILLISECONDS = 10_000

/**
 * Builds the Firehose client configuration without network access. A request that hangs fails
 * after a bounded time, so the request that sends analytics rows is not held. Static credentials
 * follow the Secrets Manager client: the access key and secret key go together, and a session
 * token needs both. A local emulator (`AWS_ENDPOINT_URL_FIREHOSE` or `AWS_ENDPOINT_URL`) without
 * keys gets the conventional non-secret test pair.
 *
 * @param config - Validated server configuration.
 * @returns Configuration for a Firehose client.
 */
export function createFirehoseClientConfig(config: ServerConfig = loadServerConfig()): FirehoseClientConfig {
  const endpoint = config.environment.AWS_ENDPOINT_URL_FIREHOSE?.trim() || config.environment.AWS_ENDPOINT_URL?.trim() || undefined
  const accessKeyId = readCredentialValue(config.environment.AWS_ACCESS_KEY_ID)
  const secretAccessKey = readCredentialValue(config.environment.AWS_SECRET_ACCESS_KEY)
  const sessionToken = readCredentialValue(config.environment.AWS_SESSION_TOKEN)
  if (
    (accessKeyId === undefined) !== (secretAccessKey === undefined) ||
    (sessionToken !== undefined && (accessKeyId === undefined || secretAccessKey === undefined))
  ) {
    throw new TypeError(
      'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be configured together; AWS_SESSION_TOKEN also requires both.',
    )
  }
  const transport: FirehoseClientConfig = {
    region: config.awsRegion,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: FIREHOSE_CONNECTION_TIMEOUT_MILLISECONDS,
      requestTimeout: FIREHOSE_REQUEST_TIMEOUT_MILLISECONDS,
      throwOnRequestTimeout: true,
    }),
    ...(endpoint ? { endpoint } : {}),
  }
  if (!endpoint) return transport
  return {
    ...transport,
    credentials: accessKeyId !== undefined && secretAccessKey !== undefined
      ? { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
      : { accessKeyId: 'test', secretAccessKey: 'test' },
  }
}

/**
 * Creates an Amazon Data Firehose client from the centralized server configuration.
 *
 * @returns A configured Firehose client.
 */
export function createFirehoseClient(): FirehoseClient {
  return new FirehoseClient(createFirehoseClientConfig())
}

/**
 * Returns a trimmed non-blank static credential value.
 *
 * @param value - Raw environment value.
 * @returns The value, or `undefined` when blank.
 */
function readCredentialValue(value: string | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized ? normalized : undefined
}
