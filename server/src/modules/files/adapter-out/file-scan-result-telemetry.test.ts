import { describe, expect, test } from 'bun:test'
import { createFileScanResultTelemetry } from './file-scan-result-telemetry'

describe('File scan result telemetry', () => {
  test('logs the storage version ID of a marked version, and no object key or error message', () => {
    const lines: string[] = []
    const telemetry = createFileScanResultTelemetry((line) => { lines.push(line) })
    telemetry.reportSettled('object-version-1')
    telemetry.reportInvalid()
    telemetry.reportUnresolved('file-not-found')
    telemetry.reportFailure(new TypeError('workspaces/workspace-1/files/file-1/version-1 was denied'))
    telemetry.reportAcknowledgeFailure(new RangeError('receipt handle h-1 was not deleted'))
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: 'FileScanResultSettled', objectVersionId: 'object-version-1' },
      { event: 'FileScanResultInvalid' },
      { event: 'FileScanResultUnresolved', reason: 'file-not-found' },
      { event: 'FileScanResultFailed', errorName: 'TypeError' },
      { event: 'FileScanResultAcknowledgeFailed', errorName: 'RangeError' },
    ])
  })
})
