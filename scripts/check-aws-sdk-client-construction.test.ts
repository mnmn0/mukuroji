import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  checkRepository,
  findAwsSdkClientConstructions,
} from './check-aws-sdk-client-construction'

describe('findAwsSdkClientConstructions', () => {
  test('reports SDK clients built outside the entry directory', () => {
    const source = [
      "import { S3Client as Storage } from '@aws-sdk/client-s3'",
      "import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'",
      'const storage = new Storage({})',
      'const documents = DynamoDBDocumentClient.from(client)',
    ].join('\n')

    expect(findAwsSdkClientConstructions('server/src/modules/files/files.ts', source)).toEqual([
      { path: 'server/src/modules/files/files.ts', line: 3, construction: 'new Storage(' },
      { path: 'server/src/modules/files/files.ts', line: 4, construction: 'DynamoDBDocumentClient.from(' },
    ])
  })

  test('reports SDK clients built through a namespace import', () => {
    const source = "import * as kms from '@aws-sdk/client-kms'\nconst client = new kms.KMSClient({})"

    expect(findAwsSdkClientConstructions('server/src/modules/files/files.ts', source)).toEqual([
      { path: 'server/src/modules/files/files.ts', line: 2, construction: 'new kms.KMSClient(' },
    ])
  })

  test('allows the entry directory and the generic factory', () => {
    const entry = "import { S3Client } from '@aws-sdk/client-s3'\nconst s3 = new S3Client({})"
    const caller = "import { S3Client } from '@aws-sdk/client-s3'\nconst s3 = createAwsSdkClient(S3Client, {})"

    expect(findAwsSdkClientConstructions('server/src/infrastructure/aws/s3.ts', entry)).toEqual([])
    expect(findAwsSdkClientConstructions('server/src/modules/files/files.ts', caller)).toEqual([])
  })

  test('ignores type-only imports and non-SDK classes', () => {
    const source = [
      "import type { S3Client } from '@aws-sdk/client-s3'",
      "import { NodeHttpHandler } from '@smithy/node-http-handler'",
      "import { FakeClient } from './fake-client'",
      'const handler = new NodeHttpHandler({})',
      'const fake = new FakeClient()',
    ].join('\n')

    expect(findAwsSdkClientConstructions('server/src/modules/files/files.ts', source)).toEqual([])
  })

  test('reports DynamoDB classes passed to the generic factory, even in the entry directory', () => {
    const source = "import { DynamoDBClient } from '@aws-sdk/client-dynamodb'\nconst db = createAwsSdkClient(DynamoDBClient, {})"

    expect(findAwsSdkClientConstructions('server/src/infrastructure/aws/x.ts', source)).toEqual([
      { path: 'server/src/infrastructure/aws/x.ts', line: 2, construction: 'createAwsSdkClient(DynamoDBClient' },
    ])
  })
})

test('server/src builds AWS SDK clients only through the shared entry', () => {
  expect(checkRepository(join(import.meta.dir, '..'))).toEqual([])
})
