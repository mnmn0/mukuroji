import { describe, expect, test } from 'bun:test'
import {
  createCalendarCredentialEncryptionContext,
  createKmsCalendarCredentialCipher,
  createLocalCalendarCredentialCipher,
  type CalendarCredentialKmsClient,
} from './calendar-credential-cipher'

/** Fake KMS that wraps data keys by XOR and checks the encryption context on decrypt. */
function createFakeKms(): CalendarCredentialKmsClient & { contexts: Array<Readonly<Record<string, string>>> } {
  const contexts: Array<Readonly<Record<string, string>>> = []
  const wrapped = new Map<string, { key: Uint8Array, context: string }>()
  return {
    contexts,
    async generateDataKey({ encryptionContext }) {
      contexts.push(encryptionContext)
      const key = new Uint8Array(32).fill(wrapped.size + 1)
      const blob = new Uint8Array([wrapped.size + 1])
      wrapped.set(Buffer.from(blob).toString('hex'), { key: Uint8Array.from(key), context: JSON.stringify(encryptionContext) })
      return { plaintext: key, ciphertextBlob: blob }
    },
    async decrypt({ ciphertextBlob, encryptionContext }) {
      const entry = wrapped.get(Buffer.from(ciphertextBlob).toString('hex'))
      if (!entry || entry.context !== JSON.stringify(encryptionContext)) throw new Error('AccessDenied')
      return { plaintext: Uint8Array.from(entry.key) }
    },
  }
}

describe('calendar credential cipher', () => {
  test('binds a KMS-protected token to its Workspace and member', async () => {
    const kms = createFakeKms()
    const cipher = createKmsCalendarCredentialCipher('key-1', kms)

    const sealed = await cipher.encrypt('refresh-token', 'workspace-1', 'member-1')

    expect(sealed).toStartWith('kms-v1.')
    expect(sealed).not.toContain('refresh-token')
    // KMS logs the context in plain text, so it names the Workspace but never the member's address.
    expect(kms.contexts).toEqual([createCalendarCredentialEncryptionContext('workspace-1')])
    expect(JSON.stringify(kms.contexts)).not.toContain('member-1')
    expect(await cipher.decrypt(sealed, 'workspace-1', 'member-1')).toBe('refresh-token')
    await expect(cipher.decrypt(sealed, 'workspace-1', 'member-2')).rejects.toMatchObject({ code: 'CalendarCredentialUnavailable' })
    await expect(cipher.decrypt('local-v1.x', 'workspace-1', 'member-1')).rejects.toMatchObject({ code: 'CalendarCredentialUnavailable' })
  })

  test('binds a locally protected token to its Workspace and member', async () => {
    const cipher = createLocalCalendarCredentialCipher(new Uint8Array(32).fill(9))
    const sealed = await cipher.encrypt('refresh-token', 'workspace-1', 'member-1')

    expect(await cipher.decrypt(sealed, 'workspace-1', 'member-1')).toBe('refresh-token')
    await expect(cipher.decrypt(sealed, 'workspace-2', 'member-1')).rejects.toMatchObject({ code: 'CalendarCredentialUnavailable' })
    expect(() => createLocalCalendarCredentialCipher(new Uint8Array(16))).toThrow(TypeError)
  })
})
