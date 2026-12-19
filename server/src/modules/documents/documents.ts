import type {
  DocumentApplicationClient,
} from './application/ports/document-ports'
import type {
  DocumentVersionApprovalTransactWrite,
  DocumentWorkItemConversionTransactWrite,
  DocumentWorkItemDeletionFenceTransactWrite,
} from './adapter-out/dynamodb/dynamo-db-documents-client'
import type { DocumentWorkItemSource } from '@mukuroji/contracts'
import type {
  DocumentWorkItemConversion,
  PrepareDocumentVersionApprovalRequest,
  PrepareDocumentWorkItemConversionRequest,
  PrepareDocumentWorkItemDeletionFenceRequest,
} from './document-types'

/**
 * Backward-compatible Documents client surface used by the current composition root.
 *
 * New consumers should depend on the focused port that matches their capability.
 */
export interface DocumentClient extends DocumentApplicationClient {
  /**
   * Builds the DynamoDB transaction contribution that fences Work Item deletion.
   *
   * @param request - Canonical Work Item deletion-fence request.
   * @returns Adapter-specific transaction contribution.
   */
  prepareWorkItemDeletionFenceTransactWrite(
    request: PrepareDocumentWorkItemDeletionFenceRequest,
  ): Promise<DocumentWorkItemDeletionFenceTransactWrite>
  /**
   * Builds the DynamoDB condition checks that bind a version approval request to the requester's
   * Document edit permission and to the version staying pinned.
   *
   * @param request - Version and the requester's authorization snapshot.
   * @returns Adapter-specific transaction contribution.
   */
  prepareVersionApprovalTransactWrite(
    request: PrepareDocumentVersionApprovalRequest,
  ): Promise<DocumentVersionApprovalTransactWrite>
  /**
   * Reads the Work Item a Document element was converted into (ADR 0151).
   *
   * @param workspaceId - Canonical Workspace ID.
   * @param source - Checklist item or Whiteboard note.
   * @returns The reserved Work Item, or undefined when the element was never converted.
   */
  findWorkItemConversion(
    workspaceId: string,
    source: DocumentWorkItemSource,
  ): Promise<DocumentWorkItemConversion | undefined>
  /**
   * Builds the DynamoDB transaction items that reserve a Document element for the Work Item
   * created in the same transaction (ADR 0151).
   *
   * @param request - Element, creator access, and the Work Item it is reserved for.
   * @returns Adapter-specific transaction contribution, reservation put first.
   */
  prepareWorkItemConversionTransactWrite(
    request: PrepareDocumentWorkItemConversionRequest,
  ): Promise<DocumentWorkItemConversionTransactWrite>
}

export * from './application/ports/document-ports'
export {
  DynamoDbDocumentsClient,
} from './adapter-out/dynamodb/dynamo-db-documents-client'
export * from './document-types'
export * from './domain/document-content'
export * from './domain/document-limits'
export * from './errors'
