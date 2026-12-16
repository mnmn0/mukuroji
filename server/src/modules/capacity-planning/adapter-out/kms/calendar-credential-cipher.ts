import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms'
import { CapacityPlanningError } from '../../capacity-planning'
import type { CalendarCredentialCipher } from '../../google-calendar-connection'
import { createAwsSdkClient } from '../../../../infrastructure/aws/aws-sdk-client'

/** Minimal KMS operations used for envelope encryption. */
export type CalendarCredentialKmsClient = {
  /** Generates a fresh AES-256 data key bound to the encryption context. */
  generateDataKey(input: {
    /** KMS key that wraps the data key. */
    keyId: string
    /** Encryption context the IAM grant and decryption must match. */
    encryptionContext: Readonly<Record<string, string>>
  }): Promise<{
    /** Plaintext data key, used once. */
    plaintext: Uint8Array
    /** The same data key encrypted by KMS, stored next to the ciphertext. */
    ciphertextBlob: Uint8Array
  }>
  /** Decrypts a stored data key with the same encryption context. */
  decrypt(input: {
    /** KMS key expected to have wrapped the data key. */
    keyId: string
    /** Encrypted data key. */
    ciphertextBlob: Uint8Array
    /** Encryption context the data key was generated with. */
    encryptionContext: Readonly<Record<string, string>>
  }): Promise<{
    /** Plaintext data key. */
    plaintext: Uint8Array
  }>
}

/**
 * Builds the KMS encryption context; IAM grants are conditioned on its service and purpose.
 *
 * KMS writes the encryption context to CloudTrail in plain text, so it names no member: a member
 * identifier is an email address. The ciphertext is bound to the member by the AES-GCM additional
 * data instead, which is never logged.
 *
 * @param workspaceId - Owning Workspace.
 * @returns Encryption context authenticated by KMS.
 */
export function createCalendarCredentialEncryptionContext(workspaceId: string): Record<string, string> {
  return {
    'mukuroji:service': 'capacity-planning',
    'mukuroji:purpose': 'calendar-credential',
    'mukuroji:workspace': workspaceId,
  }
}

/**
 * Creates the production cipher: one KMS data key per encryption, AES-256-GCM locally.
 *
 * @param keyId - KMS key ARN.
 * @param kmsClient - Injectable KMS boundary; the AWS SDK client is used otherwise.
 * @returns Cipher bound to the Workspace and member.
 */
export function createKmsCalendarCredentialCipher(
  keyId: string,
  kmsClient: CalendarCredentialKmsClient = createDefaultKmsClient(),
): CalendarCredentialCipher {
  return {
    async encrypt(plaintext, workspaceId, memberId) {
      let generated: { plaintext: Uint8Array, ciphertextBlob: Uint8Array } | undefined
      try {
        generated = await kmsClient.generateDataKey({ keyId, encryptionContext: createCalendarCredentialEncryptionContext(workspaceId) })
        if (generated.plaintext.byteLength !== 32 || generated.ciphertextBlob.byteLength === 0) {
          throw new Error('KMS returned invalid data key material.')
        }
        const sealed = sealWithKey(Buffer.from(generated.plaintext), plaintext, createAad(workspaceId, memberId))
        return ['kms-v1', Buffer.from(generated.ciphertextBlob).toString('base64url'), sealed].join('.')
      } catch {
        throw protectionFailedError()
      } finally {
        generated?.plaintext.fill(0)
      }
    },
    async decrypt(ciphertext, workspaceId, memberId) {
      const [version, encryptedDataKey, ...sealed] = ciphertext.split('.')
      if (version !== 'kms-v1' || !encryptedDataKey || sealed.length !== 3) throw protectionFailedError()
      let decrypted: { plaintext: Uint8Array } | undefined
      try {
        decrypted = await kmsClient.decrypt({
          keyId,
          ciphertextBlob: Buffer.from(encryptedDataKey, 'base64url'),
          encryptionContext: createCalendarCredentialEncryptionContext(workspaceId),
        })
        if (decrypted.plaintext.byteLength !== 32) throw new Error('Invalid data key.')
        return openWithKey(Buffer.from(decrypted.plaintext), sealed.join('.'), createAad(workspaceId, memberId))
      } catch {
        throw protectionFailedError()
      } finally {
        decrypted?.plaintext.fill(0)
      }
    },
  }
}

/**
 * Creates the local-development cipher with a fixed AES-256 key; production must use KMS.
 *
 * @param key - 32-byte AES key.
 * @returns Cipher bound to the Workspace and member.
 */
export function createLocalCalendarCredentialCipher(key: Uint8Array): CalendarCredentialCipher {
  if (key.byteLength !== 32) throw new TypeError('The local calendar credential cipher requires a 32-byte key.')
  const localKey = Buffer.from(key)
  return {
    async encrypt(plaintext, workspaceId, memberId) {
      return `local-v1.${sealWithKey(localKey, plaintext, createAad(workspaceId, memberId))}`
    },
    async decrypt(ciphertext, workspaceId, memberId) {
      if (!ciphertext.startsWith('local-v1.')) throw protectionFailedError()
      try {
        return openWithKey(localKey, ciphertext.slice('local-v1.'.length), createAad(workspaceId, memberId))
      } catch {
        throw protectionFailedError()
      }
    },
  }
}

/**
 * Builds the AES-GCM additional data that binds a ciphertext to its Workspace and member.
 *
 * @param workspaceId - Owning Workspace.
 * @param memberId - Owning member.
 * @returns Additional data; decryption must pass the same value as encryption did.
 */
function createAad(workspaceId: string, memberId: string): Buffer {
  return Buffer.from(`mukuroji:calendar-credential:v1\0${workspaceId}\0${memberId}`, 'utf8')
}

/**
 * Encrypts with AES-256-GCM under a fresh IV.
 *
 * @param key - 32-byte AES key.
 * @param plaintext - Value to protect.
 * @param aad - Additional data from {@link createAad}; the same value is needed to decrypt.
 * @returns `iv.ciphertext.tag`, each part in base64url.
 */
function sealWithKey(key: Buffer, plaintext: string, aad: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [iv, encrypted, cipher.getAuthTag()].map((part) => part.toString('base64url')).join('.')
}

/**
 * Authenticates and decrypts a value sealed by {@link sealWithKey}.
 *
 * @param key - 32-byte AES key used to seal it.
 * @param sealed - `iv.ciphertext.tag` in base64url.
 * @param aad - Additional data; must equal the value used to seal it.
 * @returns The plaintext.
 * @throws Error when the value is malformed, or the key or additional data does not match.
 */
function openWithKey(key: Buffer, sealed: string, aad: Buffer): string {
  const [iv, encrypted, tag, extra] = sealed.split('.')
  if (!iv || !encrypted || !tag || extra !== undefined) throw new Error('Invalid envelope.')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  decipher.setAAD(aad)
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8')
}

/**
 * Creates the stable error that never reveals key material or KMS details.
 *
 * @returns A 503 capacity-planning error.
 */
function protectionFailedError(): CapacityPlanningError {
  return new CapacityPlanningError(503, 'CalendarCredentialUnavailable', 'The calendar connection could not be protected or read.')
}

/**
 * Adapts the AWS SDK KMS client to the minimal envelope boundary.
 *
 * @returns The KMS operations backed by the AWS SDK client.
 */
function createDefaultKmsClient(): CalendarCredentialKmsClient {
  const client = createAwsSdkClient(KMSClient, {})
  return {
    async generateDataKey({ keyId, encryptionContext }) {
      const response = await client.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: { ...encryptionContext } }))
      if (!response.Plaintext || !response.CiphertextBlob) throw new Error('GenerateDataKey returned incomplete key material.')
      return { plaintext: response.Plaintext, ciphertextBlob: response.CiphertextBlob }
    },
    async decrypt({ keyId, ciphertextBlob, encryptionContext }) {
      const response = await client.send(new DecryptCommand({ KeyId: keyId, CiphertextBlob: ciphertextBlob, EncryptionContext: { ...encryptionContext } }))
      if (!response.Plaintext) throw new Error('Decrypt returned no plaintext key.')
      return { plaintext: response.Plaintext }
    },
  }
}
