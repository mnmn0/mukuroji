import { afterEach, expect, test } from 'bun:test'
import { S3Client } from '@aws-sdk/client-s3'
import { createAwsSdkClient, registerOnpremAwsSdkClientSettings } from '../aws/aws-sdk-client'
import { readOnpremConfiguration } from './onprem-platform'

const base = { MUKUROJI_PLATFORM: 'onprem', MUKUROJI_POSTGRES_URL: 'postgres://db/mukuroji' }

afterEach(() => registerOnpremAwsSdkClientSettings(S3Client, {}))

test('uses the compatibility layer and host-style S3 URLs unless configured otherwise', () => {
  expect(readOnpremConfiguration(base)).toEqual({
    databaseUrl: 'postgres://db/mukuroji', dynamoDbBackend: 'postgres', s3PathStyle: false,
  })
  expect(readOnpremConfiguration({ ...base, MUKUROJI_ONPREM_DYNAMODB: 'floci', MUKUROJI_S3_FORCE_PATH_STYLE: 'true' }))
    .toMatchObject({ dynamoDbBackend: 'floci', s3PathStyle: true })
})

test('refuses another platform, a missing database, and an unknown backend', () => {
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_PLATFORM: 'aws' })).toThrow('MUKUROJI_PLATFORM=onprem')
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_POSTGRES_URL: ' ' })).toThrow('MUKUROJI_POSTGRES_URL')
  expect(() => readOnpremConfiguration({ ...base, MUKUROJI_ONPREM_DYNAMODB: 'aws' })).toThrow('MUKUROJI_ONPREM_DYNAMODB')
})

test('adds registered settings to the clients of that class only after registration', () => {
  const config = { region: 'us-east-1' }
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(false)
  registerOnpremAwsSdkClientSettings(S3Client, { forcePathStyle: true })
  expect(createAwsSdkClient(S3Client, config).config.forcePathStyle).toBe(true)
})
