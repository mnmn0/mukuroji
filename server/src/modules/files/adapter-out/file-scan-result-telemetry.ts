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
     * Logs that the run marked versions, which shows the rule, the queue, and the tag write work.
     *
     * @param count - Number of versions marked in the run.
     */
    reportSettled(count) {
      write(JSON.stringify({ event: 'FileScanResultSettled', count }))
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
  }
}
