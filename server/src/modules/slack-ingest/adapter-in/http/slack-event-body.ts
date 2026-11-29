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
  | {
      /** The body is not valid UTF-8, so no text equals the signed bytes. */
      kind: 'invalid-encoding'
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
  // A strict decoder that keeps a leading BOM yields text whose UTF-8 bytes equal the received
  // ones, so the signature checked over the text is the signature over the bytes.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let total = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maximumBytes) {
        // The body is too large either way, so a failed cancel does not change the answer.
        await reader.cancel().catch(() => undefined)
        return { kind: 'too-large' }
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } catch (error) {
    // The strict decoder throws TypeError on bytes that are not UTF-8.
    if (error instanceof TypeError) return { kind: 'invalid-encoding' }
    throw error
  } finally {
    reader.releaseLock()
  }
  return { kind: 'body', text }
}
