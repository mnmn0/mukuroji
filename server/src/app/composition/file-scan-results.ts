import { SQSClient } from '@aws-sdk/client-sqs'
import { createAwsSdkClient } from '../../infrastructure/aws/aws-sdk-client'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { createFileScanResultTelemetry, createSqsFileScanResultQueue, drainFileScanResults } from '../../modules/files'
import { createDefaultFileProofingClient } from '../../modules/files/file-proofing'

/**
 * Creates the scheduled job that marks clean versions of completed uploads, so the abandoned-upload
 * lifecycle rule leaves them alone. Without a configured queue the job does nothing.
 *
 * @returns A handler that returns the number of versions marked.
 */
export function createProductionFileScanResultHandler(): () => Promise<number> {
  const config = loadServerConfig()
  const environment = config.environment
  const queueUrl = environment.FILE_SCAN_RESULT_QUEUE_URL?.trim()
  if (!queueUrl) return async () => 0
  const bucketName = environment.FILE_BUCKET_NAME?.trim()
  if (!bucketName || !environment.FILE_PROOFING_TABLE_NAME?.trim()) {
    throw new Error('File scan result runtime is not configured.')
  }
  const queue = createSqsFileScanResultQueue(createAwsSdkClient(SQSClient, { region: config.awsRegion }), queueUrl)
  const files = createDefaultFileProofingClient()
  return () => drainFileScanResults({ queue, bucketName, files, telemetry: createFileScanResultTelemetry(), now: () => new Date() })
}
