import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

/** One item of a DynamoDB transaction. */
type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Record key of the Workspace personal API key policy row in the Developer Platform table. */
export const PERSONAL_CREDENTIAL_POLICY_RECORD_KEY = 'POLICY#PERSONALCREDENTIALS'

/**
 * Builds a check that the Workspace personal API key policy has not changed since it was read, for a
 * write in another module whose decision depends on it.
 *
 * @param tableName - Developer Platform table name.
 * @param workspaceId - Workspace ID.
 * @param version - Version of the policy row as read; undefined when no row was stored.
 * @returns A condition that the row still has that version, or is still absent.
 */
export function createPersonalCredentialPolicyConditionCheck(
  tableName: string,
  workspaceId: string,
  version: number | undefined,
): TransactItem {
  const key = { workspaceId, recordKey: PERSONAL_CREDENTIAL_POLICY_RECORD_KEY }
  if (version === undefined) {
    return {
      ConditionCheck: {
        TableName: tableName,
        Key: key,
        ConditionExpression: 'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
      },
    }
  }
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: key,
      ConditionExpression: '#version = :expectedVersion',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':expectedVersion': version },
    },
  }
}
