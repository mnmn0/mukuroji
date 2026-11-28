import { SLACK_EVENT_BODY_MAX_BYTES } from '../../application/slack-event-receiver'

/** Result of reading an Events API request body. */
export type SlackEventBodyRead =
  | {
      /** The whole body was read. */
      kind: 'body'
      /** Body decoded as UTF-8, exactly as signed. */
      text: string
    }
  | {
      /** The body passed the byte limit and was not read further. */
      kind: 'too-large'
    }

/**
 * Reads an Events API body without reading past {@link SLACK_EVENT_BODY_MAX_BYTES}, so an
 * unauthenticated large body never sits whole in memory before its signature is checked.
 *
 * @param request - Untrusted request.
 * @param maximumBytes - Largest body read.
 * @returns The body text, or `too-large`.
 */
export async function readSlackEventBody(
  request: Request,
  maximumBytes = SLACK_EVENT_BODY_MAX_BYTES,
): Promise<SlackEventBodyRead> {
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (Number.isFinite(declared) && declared > maximumBytes) return { kind: 'too-large' }
  if (!request.body) return { kind: 'body', text: '' }
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maximumBytes) {
        await reader.cancel()
        return { kind: 'too-large' }
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  return { kind: 'body', text: text + decoder.decode() }
}
