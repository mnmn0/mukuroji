import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  type TranslateConfig,
} from '@aws-sdk/lib-dynamodb'
import { readDeploymentPlatform } from '../config/deployment-platform'
import {
  loadServerConfig,
  readServerEnvironment,
  type ServerConfig,
  type ServerEnvironment,
} from '../config/server-config'
import {
  bindPlanningRevisionFenceBarrierDocumentClient,
} from '../runtime/planning-revision-fence-barrier'

/**
 * Creates a low-level DynamoDB client from the current server configuration.
 *
 * @param config - One validated configuration snapshot retained by the client.
 * @returns A configured DynamoDB client.
 */
export function createDynamoDbClient(
  config: ServerConfig = loadServerConfig(),
): DynamoDBClient {
  const localEndpoint = isExplicitLocalDynamoDbEndpoint(config.dynamoDbEndpoint)
  return createDynamoDbSdkClient({
    region: config.awsRegion,
    ...(config.dynamoDbEndpoint
      ? {
          endpoint: config.dynamoDbEndpoint,
          ...(localEndpoint
            ? {
                credentials: {
                  accessKeyId: 'local',
                  secretAccessKey: 'local',
                },
              }
            : {}),
        }
      : {}),
  }, config.environment)
}

/** Request handler type accepted by the DynamoDB SDK client. */
type DynamoDbRequestHandler = NonNullable<DynamoDBClientConfig['requestHandler']>

/** Request handler the onprem process entry registered for the DynamoDB compatibility layer. */
let onpremDynamoDbRequestHandler: DynamoDbRequestHandler | undefined

/**
 * Registers the request handler that serves DynamoDB requests on the onprem platform.
 *
 * Only the onprem process entry calls this, once at startup, so the compatibility layer and its
 * database driver never enter the AWS Lambda bundles.
 *
 * @param handler - Request handler that answers DynamoDB JSON requests in process.
 * @throws Error when a handler is already registered.
 */
export function registerOnpremDynamoDbRequestHandler(handler: DynamoDbRequestHandler): void {
  if (onpremDynamoDbRequestHandler) {
    throw new Error('The onprem DynamoDB request handler is already registered.')
  }
  onpremDynamoDbRequestHandler = handler
}

/**
 * Creates a low-level DynamoDB client from SDK settings chosen by the caller.
 *
 * This is the only place that constructs a `DynamoDBClient`. On `aws` it uses the settings as
 * given. On `onprem` it sends every request to the registered compatibility-layer handler.
 *
 * @param clientConfig - SDK settings such as region, endpoint, and retry limits.
 * @param environment - Environment map that selects the deployment platform.
 * @returns A configured DynamoDB client.
 * @throws Error on `onprem` when no request handler is registered.
 */
export function createDynamoDbSdkClient(
  clientConfig: DynamoDBClientConfig = {},
  environment: ServerEnvironment = readServerEnvironment(),
): DynamoDBClient {
  switch (readDeploymentPlatform(environment)) {
    case 'aws':
      return new DynamoDBClient(clientConfig)
    case 'onprem': {
      if (!onpremDynamoDbRequestHandler) {
        throw new Error('MUKUROJI_PLATFORM=onprem requires the DynamoDB compatibility layer request handler.')
      }
      return new DynamoDBClient({
        ...clientConfig,
        // The compatibility layer runs in process, so requests are never signed for AWS.
        credentials: { accessKeyId: 'onprem', secretAccessKey: 'onprem' },
        requestHandler: onpremDynamoDbRequestHandler,
      })
    }
  }
}

/**
 * Wraps a low-level client in a DynamoDB document client.
 *
 * This is the only place that constructs a `DynamoDBDocumentClient`.
 *
 * @param dynamoDbClient - Low-level DynamoDB client to wrap.
 * @param translateConfig - Marshalling settings chosen by the caller.
 * @returns A DynamoDB document client.
 */
export function wrapDynamoDbDocumentClient(
  dynamoDbClient: DynamoDBClient,
  translateConfig?: TranslateConfig,
): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(dynamoDbClient, translateConfig)
}

/**
 * Creates a DynamoDB document client with undefined-value removal enabled.
 *
 * @param dynamoDbClient - Low-level DynamoDB client to wrap.
 * @returns A configured DynamoDB document client.
 */
export function createDynamoDbDocumentClient(
  dynamoDbClient: DynamoDBClient = createDynamoDbClient(),
): DynamoDBDocumentClient {
  return wrapDynamoDbDocumentClient(dynamoDbClient, {
    marshallOptions: { removeUndefinedValues: true },
  })
}

/**
 * Creates the scoped DocumentClient used by writers that advance Planning's
 * isolated revision fence.
 *
 * This barrier is intentionally opt-in. Installing it on the generic
 * DynamoDB factory would make unrelated tables depend on Planning migration
 * state and could turn a local migration issue into a repository-wide outage.
 *
 * @param dynamoDbClient - Low-level DynamoDB client to wrap.
 * @param config - Configuration snapshot that supplies the Planning table name.
 * @returns A DocumentClient that rejects direct fenced writes outside transactions.
 */
export function createPlanningRevisionFenceWriterDynamoDbDocumentClient(
  dynamoDbClient: DynamoDBClient = createDynamoDbClient(),
  config: ServerConfig = loadServerConfig(),
): DynamoDBDocumentClient {
  return bindPlanningRevisionFenceBarrierDocumentClient(
    createDynamoDbDocumentClient(dynamoDbClient),
    config.environment.PLANNING_TABLE_NAME,
  )
}

/**
 * Determines whether missing tables may be bootstrapped for the configured local endpoint.
 *
 * @param config - One validated configuration snapshot used by the caller.
 * @returns Whether local DynamoDB table bootstrapping is enabled.
 */
export function shouldBootstrapLocalDynamoDb(
  config: ServerConfig = loadServerConfig(),
): boolean {
  return isExplicitLocalDynamoDbEndpoint(config.dynamoDbEndpoint)
}

/**
 * Validates a loopback or named Floci HTTP DynamoDB endpoint.
 *
 * @param endpoint - Candidate resolved endpoint.
 * @returns Whether it is an exact supported local origin.
 */
function isExplicitLocalDynamoDbEndpoint(
  endpoint: string | undefined,
): boolean {
  if (!endpoint) return false
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' &&
    !parsed.username &&
    !parsed.password &&
    parsed.pathname === '/' &&
    !parsed.search &&
    !parsed.hash &&
    [
      'localhost',
      '127.0.0.1',
      '[::1]',
      '0.0.0.0',
      'floci',
      'localstack',
    ].includes(parsed.hostname)
}
