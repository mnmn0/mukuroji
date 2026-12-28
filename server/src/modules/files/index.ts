/** Files module public application and domain surface. */
export type { ApprovalNotificationReader, ApprovalNotificationSource } from './approval-notification'
export { isMissingFileObjectVersionError } from './file-object-errors'
/** Re-exports the shared production File upload ceiling. */
export { FILE_UPLOAD_MAX_SIZE_BYTES } from '../file-upload-policy'
export {
  FileIntegrityFailure,
  checkFileMetadataIntegrity,
  parseFileIntegrityReferences,
  type FileIntegrityFailureCode,
  type FileIntegrityObjectObservation,
  type FileIntegrityReference,
  type FileIntegrityUploadState,
  type FileMetadataIntegrityCheckInput,
  type FileMetadataIntegrityFailureCode,
  type FileMetadataIntegrityResult,
} from './file-integrity'
/** Exposes the scan verdict drain, its ports, and its telemetry adapter. */
export {
  drainFileScanResults,
  type FileScanResultQueue,
} from './application/file-scan-results'
export { createFileScanResultTelemetry } from './adapter-out/file-scan-result-telemetry'
export {
  FileProofingError,
  GUARDDUTY_SCAN_STATUS_TAG,
  S3FileObjectClient,
  createApprovalSummary,
  createFileProofingScopeKey,
  mapGuardDutyScanStatus,
  type CancelFileApprovalInput,
  type CreateFileAnnotationInput,
  type CreateFileApprovalDecisionInput,
  type CreateFileApprovalInput,
  type CreateFileUploadInput,
  type CreateWorkItemApprovalInput,
  type FileApprovalCompletionTransition,
  type FileApprovalCompletionTransitionResolver,
  type FileObjectClient,
  type FileProofingActor,
  type FileProofingClient,
  type FileProofingCollection,
  type FileProofingFileLookup,
  type FileProofingScope,
  type FileTypeSettingsSource,
  type FileUploadSession,
  type FileVersionAccess,
  type ListReviewerApprovalsOptions,
  type PendingWorkItemApprovalCompletionTransition,
  type PresignedPutUpload,
  type ReviewerApprovalPage,
  type VerifiedFileObject,
} from './file-proofing'
