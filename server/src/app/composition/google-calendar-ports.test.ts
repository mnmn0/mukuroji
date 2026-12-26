import { describe, expect, test } from 'bun:test'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createGoogleCalendarPorts } from './google-calendar-ports'

const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))

describe('createGoogleCalendarPorts', () => {
  test('uses the publicly known local key only for a local emulator table', async () => {
    const local = createGoogleCalendarPorts('capacity', documentClient, { DYNAMODB_ENDPOINT: 'http://localhost:8000' }, false)
    const sealed = await local.cipher.encrypt('refresh-token', 'workspace-1', 'member-1')
    expect(sealed).toStartWith('local-v1.')
    expect(await local.cipher.decrypt(sealed, 'workspace-1', 'member-1')).toBe('refresh-token')
  })

  test('cannot connect Google Calendar against an AWS table or on onprem without a KMS key, even outside production', async () => {
    for (const environment of [{}, { DYNAMODB_ENDPOINT: 'http://floci:4566', MUKUROJI_PLATFORM: 'onprem' }, { DYNAMODB_ENDPOINT: 'https://dynamodb.ap-northeast-1.amazonaws.com' }]) {
      const ports = createGoogleCalendarPorts('capacity', documentClient, environment, false)
      expect(await ports.config.read()).toBeUndefined()
      await expect(ports.cipher.encrypt('refresh-token', 'workspace-1', 'member-1')).rejects.toMatchObject({ status: 503, code: 'CalendarCredentialUnavailable' })
      await expect(ports.cipher.decrypt('local-v1.a.b.c', 'workspace-1', 'member-1')).rejects.toMatchObject({ status: 503, code: 'CalendarCredentialUnavailable' })
    }
  })

  test('requires the KMS key in production', () => {
    expect(() => createGoogleCalendarPorts('capacity', documentClient, { DYNAMODB_ENDPOINT: 'http://localhost:8000' }, true)).toThrow(TypeError)
  })
})
