import { createHash } from 'node:crypto'

/** Pattern of a token fingerprint: 16 bytes of SHA-256 in base64url. */
const FINGERPRINT_PATTERN = /^[A-Za-z0-9_-]{22}$/

/**
 * Derives a fingerprint of a Slack bot token that can be stored to tell a changed token apart
 * without storing the token.
 *
 * @param botToken - Bot token.
 * @returns The first 16 bytes of the token's SHA-256, in base64url.
 */
export function slackTokenFingerprint(botToken: string): string {
  return createHash('sha256').update(botToken).digest().subarray(0, 16).toString('base64url')
}

/**
 * Reports whether a stored value is a token fingerprint.
 *
 * @param value - Untrusted value.
 * @returns Whether the value has the fingerprint's shape.
 */
export function isSlackTokenFingerprint(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value)
}
