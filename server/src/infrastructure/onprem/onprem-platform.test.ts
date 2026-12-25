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
const storage = { AWS_ACCESS_KEY_ID: 'storage-key', AWS_SECRET_ACCESS_KEY: 'storage-secret' }
const base = { MUKUROJI_PLATFORM: 'onprem', MUKUROJI_POSTGRES_URL: 'postgres://db/mukuroji', ...secrets, ...storage }

afterEach(() => registerOnpremAwsSdkClientSettings(S3Client, {}))

test('uses the compatibility layer unless configured otherwise', () => {
  expect(readOnpremConfiguration(base)).toEqual({
    databaseUrl: 'postgres://db/mukuroji', dynamoDbBackend: 'postgres',
    objectStorageCredentials: { accessKeyId: 'storage-key', secretAccessKey: 'storage-secret' },
  })
  expect(readOnpremConfiguration({ ...base, MUKUROJI_ONPREM_DYNAMODB: 'floci' }))
    .toMatchObject({ dynamoDbBackend: 'floci' })
  expect(readOnpremConfiguration({ ...base, MUKUROJI_OBJECT_STORAGE_REGION: ' eu-central-1 ' }))
    .toMatchObject({ objectStorageRegion: 'eu-central-1' })
  expect(readOnpremConfiguration({ ...base, MUKUROJI_OBJECT_STORAGE_REGION: ' ' })).not.toHaveProperty('objectStorageRegion')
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

test.each(Object.keys(storage))('refuses to start without the object storage credential %s', (name) => {
  for (const value of [undefined, '', ' ']) {
    expect(() => prepareOnpremPlatform({ ...base, [name]: value })).toThrow('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY')
  }
})

test.each([
  ['the region of the object storage when one is set', { MUKUROJI_OBJECT_STORAGE_REGION: 'eu-central-1' }, 'eu-central-1'],
  ['the region of the caller otherwise', {}, 'us-east-1'],
])('makes every S3 client of a prepared process use path-style URLs, the object storage credentials, and %s', (_name, region, expected) => {
  // A process can be prepared only once, so this runs in its own. The client is built the way
  // Request Intake builds its own, with development credentials for a custom endpoint.
  const script = `
    const { S3Client } = await import('@aws-sdk/client-s3')
    const { prepareOnpremPlatform } = await import('./onprem-platform')
    const { createAwsSdkClient } = await import('../aws/aws-sdk-client')
    prepareOnpremPlatform(process.env)
    const client = createAwsSdkClient(S3Client, {
      region: 'us-east-1', endpoint: 'http://storage:9000', credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    })
    const { accessKeyId, secretAccessKey } = await client.config.credentials()
    console.log([client.config.forcePathStyle, accessKeyId, secretAccessKey, await client.config.region()].join(' '))
    process.exit(0)`
  // The region is cleared first, so one set in the environment of the test run does not reach the case without it.
  const result = Bun.spawnSync([process.execPath, '-e', script], {
    cwd: import.meta.dir, env: { ...process.env, ...base, MUKUROJI_OBJECT_STORAGE_REGION: '', ...region },
  })
  expect(result.stdout.toString().trim()).toBe(`true storage-key storage-secret ${expected}`)
})

test('adds registered settings to the clients of that class only after registration', () => {
  const config = { region: 'us-east-1' }
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(false)
  registerOnpremAwsSdkClientSettings(S3Client, { forcePathStyle: true })
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(true)
})
