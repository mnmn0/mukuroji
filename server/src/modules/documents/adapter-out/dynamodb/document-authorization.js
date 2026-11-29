import { loadServerConfig } from '../../../../infrastructure/config/server-config';
/** Fixed sort key for each Workspace document-ACL generation row. */
export const DOCUMENT_AUTHORIZATION_REVISION_KEY = 'DOCUMENT_AUTHORIZATION_REVISION';
/**
 * Document ACL generation を compare-and-swap で一つ進める transaction action を返します。
 */
export function createDocumentAuthorizationRevisionPut(tableName, workspaceId, guard) {
    return {
        Put: {
            TableName: tableName,
            Item: {
                workspaceId,
                recordKey: DOCUMENT_AUTHORIZATION_REVISION_KEY,
                entryType: 'document-authorization-revision',
                revision: guard.expectedRevision + 1,
                updatedAt: guard.updatedAt,
            },
            ConditionExpression: guard.expectedRevision === 0
                ? 'attribute_not_exists(workspaceId)'
                : 'revision = :expectedDocumentAuthorizationRevision',
            ...(guard.expectedRevision === 0
                ? {}
                : {
                    ExpressionAttributeValues: {
                        ':expectedDocumentAuthorizationRevision': guard.expectedRevision,
                    },
                }),
        },
    };
}
/**
 * Prepares DocumentsTable authorization-revision mutations for a shared transaction.
 */
export class DynamoDbDocumentAuthorizationRevisionMutationAdapter {
    /** Physical DocumentsTable name owned by this adapter. */
    tableName;
    /**
     * Creates a DynamoDB mutation adapter for the configured DocumentsTable.
     *
     * @param tableName - Optional explicit DocumentsTable name.
     */
    constructor(tableName) {
        this.tableName =
            tableName ?? configuredDocumentsTableName();
    }
    /**
     * Prepares the conditional DocumentsTable revision Put.
     *
     * @param input - Semantic revision mutation request.
     * @returns DynamoDB transaction contribution.
     */
    prepareAuthorizationRevisionMutation(input) {
        return createDocumentAuthorizationRevisionPut(this.tableName, input.workspaceId, {
            expectedRevision: input.expectedRevision,
            updatedAt: input.updatedAt,
        });
    }
}
/**
 * Resolves the DocumentsTable name owned by the DynamoDB adapter.
 *
 * @returns Configured or local-default DocumentsTable name.
 */
function configuredDocumentsTableName() {
    const environment = loadServerConfig().environment;
    return environment.DOCUMENTS_TABLE_NAME ??
        'mukuroji-documents-local';
}
