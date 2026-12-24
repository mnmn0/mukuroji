import { afterEach, expect, test } from 'bun:test'
import { S3Client } from '@aws-sdk/client-s3'
import { createAwsSdkClient, registerOnpremAwsSdkClientSettings } from '../aws/aws-sdk-client'
import { prepareOnpremPlatform, readOnpremConfiguration } from './onprem-platform'

const secrets = {
  AI_ASSISTANCE_PROVIDER_CREDENTIAL_LOCAL_KEY: Buffer.alloc(32, 1).toString('base64'),
  CONNECTOR_SYNC_CURSOR_SIGNING_SECRET: 'c'.repeat(32),
  DEVELOPER_PLATFORM_SECRET_PROTECTOR_KEY: 'd'.repeat(32),
  DOCUMENT_PUBLIC_SHARE_TOKEN_SECRET: 's'.repeat(32),
  ENTERPRISE_IDENTITY_TOKEN_HASH_SECRET: 'e'.repeat(32),
  MUKUROJI_WORKSPACE_AUDIT_PSEUDONYM_KEY: 'a'.repeat(64),
  PUBLIC_API_CURSOR_SECRET: 'p'.repeat(32),
  REQUEST_TOKEN_HASH_SECRET: 'r'.repeat(32),
}
const base = { MUKUROJI_PLATFORM: 'onprem', MUKUROJI_POSTGRES_URL: 'postgres://db/mukuroji', ...secrets }

afterEach(() => registerOnpremAwsSdkClientSettings(S3Client, {}))

test('uses the compatibility layer unless configured otherwise', () => {
  expect(readOnpremConfiguration(base)).toEqual({
    databaseUrl: 'postgres://db/mukuroji', dynamoDbBackend: 'postgres',
  })
  expect(readOnpremConfiguration({ ...base, MUKUROJI_ONPREM_DYNAMODB: 'floci' }))
    .toMatchObject({ dynamoDbBackend: 'floci' })
})

test('refuses another platform, a missing database, and an unknown backend', () => {
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_PLATFORM: 'aws' })).toThrow('MUKUROJI_PLATFORM=onprem')
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_POSTGRES_URL: ' ' })).toThrow('MUKUROJI_POSTGRES_URL')
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_ONPREM_DYNAMODB: 'aws' })).toThrow('MUKUROJI_ONPREM_DYNAMODB')
})

test.each(Object.keys(secrets))('refuses to start without a usable %s and does not print its value', (name) => {
  // Eleven three-byte characters pass a count of bytes, but not the readers that count characters.
  for (const value of [undefined, '', 'too-short', ` ${'x'.repeat(64)}`, 'あ'.repeat(11)]) {
    const start = () => prepareOnpremPlatform({ ...base, [name]: value })
    expect(start).toThrow(name)
    if (value) expect(start).not.toThrow(value)
  }
})

test('makes every S3 client of a prepared process use path-style URLs', () => {
  // A process can be prepared only once, so this runs in its own.
  const script = `
    const { S3Client } = await import('@aws-sdk/client-s3')
    const { prepareOnpremPlatform } = await import('./onprem-platform')
    const { createAwsSdkClient } = await import('../aws/aws-sdk-client')
    prepareOnpremPlatform(process.env)
    console.log(createAwsSdkClient(S3Client, { region: 'us-east-1' }).config.forcePathStyle)
    process.exit(0)`
  const result = Bun.spawnSync([process.execPath, '-e', script], { cwd: import.meta.dir, env: { ...process.env, ...base } })
  expect(result.stdout.toString().trim()).toBe('true')
})

test('adds registered settings to the clients of that class only after registration', () => {
  const config = { region: 'us-east-1' }
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(false)
  registerOnpremAwsSdkClientSettings(S3Client, { forcePathStyle: true })
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(true)
})
