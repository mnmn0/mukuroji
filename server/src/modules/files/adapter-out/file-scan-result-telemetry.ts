import type { FileScanResultTelemetry } from '../application/file-scan-results'

/**
 * Writes structured logs for scan verdict processing, without object keys or message bodies.
 *
 * @param write - Structured stdout writer.
 * @returns Telemetry port for one scan verdict run.
 */
export function createFileScanResultTelemetry(
  write: (event: string) => void = console.log,
): FileScanResultTelemetry {
  return {
    /**
     * Logs one version the run marked, which shows the rule, the queue, and the tag write worked for
     * that upload. The storage version ID is opaque and names no Workspace, File, or member.
     *
     * @param objectVersionId - Storage version ID of the marked object version.
     */
    reportSettled(objectVersionId) {
      write(JSON.stringify({ event: 'FileScanResultSettled', objectVersionId }))
    },
    /** Logs a message that cannot be read. */
    reportInvalid() {
      write(JSON.stringify({ event: 'FileScanResultInvalid' }))
    },
    /**
     * Logs a verdict that is kept for another try.
     *
     * @param reason - Why the verdict cannot be decided yet.
     */
    reportUnresolved(reason) {
      write(JSON.stringify({ event: 'FileScanResultUnresolved', reason }))
    },
    /**
     * Logs a verdict whose version could not be marked, by error name only.
     *
     * @param error - The failure; its message is not logged.
     */
    reportFailure(error) {
      write(JSON.stringify({
        event: 'FileScanResultFailed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }))
    },
    /**
     * Logs handled messages that could not be removed from the queue, by error name only.
     *
     * @param error - The failure; its message is not logged.
     */
    reportAcknowledgeFailure(error) {
      write(JSON.stringify({
        event: 'FileScanResultAcknowledgeFailed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }))
    },
  }
}
