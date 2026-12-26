import { withApiSecurityHeaders } from '../infrastructure/onprem/api-security-headers'
import { prepareOnpremPlatform } from '../infrastructure/onprem/onprem-platform'

/** Seconds a request may stay silent, above Bun's default of 10 for slow generated answers. */
const IDLE_TIMEOUT_SECONDS = 120

// onprem API server entry (Bun). The platform is prepared before the app is imported, because
// composing the app creates AWS SDK clients.
prepareOnpremPlatform(process.env)
const { default: application } = await import('./api.handler')
const server = Bun.serve({
  port: application.port,
  idleTimeout: IDLE_TIMEOUT_SECONDS,
  fetch: async (request) => withApiSecurityHeaders(await application.fetch(request)),
})
console.info(`The onprem API listens on port ${server.port}.`)

/** Finishes the requests in progress before the process exits. */
async function stop() {
  await server.stop()
  process.exit(0)
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
