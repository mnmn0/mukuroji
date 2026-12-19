import { registerOnpremDynamoDbRequestHandler } from '../infrastructure/aws/dynamodb-client'
import { readDeploymentPlatform } from '../infrastructure/config/deployment-platform'
import { createBunPostgresDatabase } from '../infrastructure/onprem/dynamodb-compat/bun-postgres-database'
import { PostgresDynamoDbRequestHandler } from '../infrastructure/onprem/dynamodb-compat/request-handler'

// onprem API server entry (Bun). It registers the DynamoDB compat layer before the app is
// imported, because composing the app creates DynamoDB clients.
if (readDeploymentPlatform(process.env) !== 'onprem') {
  throw new Error('The onprem API entry needs MUKUROJI_PLATFORM=onprem.')
}
const databaseUrl = process.env.MUKUROJI_POSTGRES_URL?.trim()
if (!databaseUrl) throw new Error('MUKUROJI_POSTGRES_URL is required on onprem.')
registerOnpremDynamoDbRequestHandler(new PostgresDynamoDbRequestHandler(createBunPostgresDatabase(databaseUrl)))
// The compat layer has no Streams yet, so nothing would run an accepted tenant closure or export,
// and a closure would leave the Workspace blocked. The routes stay closed until #947 adds the
// outbox that runs them.
process.env.TENANT_LIFECYCLE_OPERATIONS = 'disabled'

const { default: server } = await import('./api.handler')

/** Bun server entrypoint for the onprem platform. */
export default server
