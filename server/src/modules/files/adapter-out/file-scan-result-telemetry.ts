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
    reportInvalid() {
      write(JSON.stringify({ event: 'FileScanResultInvalid' }))
    },
    reportUnresolved(reason) {
      write(JSON.stringify({ event: 'FileScanResultUnresolved', reason }))
    },
    reportFailure(error) {
      write(JSON.stringify({
        event: 'FileScanResultFailed',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }))
    },
  }
}
