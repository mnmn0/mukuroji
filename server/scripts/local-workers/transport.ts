import type { BatchResponse, DynamoStreamEvent } from '../../src/infrastructure/aws/dynamodb-stream'

/**
 * Rejects non-loopback AWS destinations before loading application code.
 * @param endpoint - Explicit local AWS origin.
 * @returns The normalized HTTP origin.
 */
export function requireLocalOrigin(endpoint: string): string {
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Local workers require a loopback HTTP AWS origin.')
  }
  return url.origin
}

/**
 * Returns a stream checkpoint only after every projection acknowledges the batch.
 * @param event - Original stream batch, retained on any downstream failure.
 * @param handlers - Ordered existing projection handlers.
 * @returns Last processed sequence number, or undefined for an empty batch.
 */
export async function deliverStreamBatch(
  event: DynamoStreamEvent,
  handlers: ReadonlyArray<(event: DynamoStreamEvent) => Promise<BatchResponse>>,
): Promise<string | undefined> {
  if (!event.Records?.length) return undefined
  for (const handle of handlers) {
    const result = await handle(event)
    if (result.batchItemFailures.length) throw new Error('Audit fan-out failed; checkpoint retained.')
  }
  const sequence = event.Records.at(-1)?.dynamodb?.SequenceNumber
  if (!sequence) throw new Error('Stream batch is missing its checkpoint sequence.')
  return sequence
}
