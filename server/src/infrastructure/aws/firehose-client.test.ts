import { expect, test } from 'bun:test'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { loadServerConfig } from '../config/server-config'
import { createFirehoseClientConfig } from './firehose-client'

test('passes the session token with static keys to an explicit Firehose endpoint', () => {
  const config = loadServerConfig({
    AWS_ACCESS_KEY_ID: ' access-key ',
    AWS_ENDPOINT_URL_FIREHOSE: 'https://firehose.ap-northeast-1.amazonaws.com',
    AWS_REGION: 'ap-northeast-1',
    AWS_SECRET_ACCESS_KEY: ' secret-key ',
    AWS_SESSION_TOKEN: ' session-token ',
  }, { localBun: false })

  const clientConfig = createFirehoseClientConfig(config)
  expect(clientConfig.endpoint).toBe('https://firehose.ap-northeast-1.amazonaws.com')
  expect(clientConfig.credentials).toEqual({ accessKeyId: 'access-key', secretAccessKey: 'secret-key', sessionToken: 'session-token' })
  expect(clientConfig.requestHandler).toBeInstanceOf(NodeHttpHandler)
})

test('uses the provider chain without an endpoint and the test pair for an emulator without keys', () => {
  const regional = createFirehoseClientConfig(loadServerConfig({ AWS_REGION: 'us-east-1' }, { localBun: false }))
  expect(regional.credentials).toBeUndefined()
  expect(regional.endpoint).toBeUndefined()

  const emulator = createFirehoseClientConfig(loadServerConfig({ AWS_ENDPOINT_URL_FIREHOSE: 'http://floci:4566' }, { localBun: false }))
  expect(emulator.credentials).toEqual({ accessKeyId: 'test', secretAccessKey: 'test' })
})

test('rejects a session token without both static keys', () => {
  const config = loadServerConfig({ AWS_ACCESS_KEY_ID: 'access-key', AWS_SESSION_TOKEN: 'session-token' }, { localBun: false })
  expect(() => createFirehoseClientConfig(config)).toThrow(TypeError)
})
