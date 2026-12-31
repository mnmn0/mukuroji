import { describe, expect, test } from 'bun:test'
import {
  drainFileScanResults,
  parseFileScanResult,
  type FileScanResultMessage,
  type ScannedFileVersionOutcome,
} from './file-scan-results'

const bucketName = 'mukuroji-files'
const objectKey = 'workspaces/workspace-1/files/file-1/version-1'

/** Builds a GuardDuty scan result event as EventBridge delivers it. */
function scanResultEvent(
  scanResultStatus: unknown = 'NO_THREATS_FOUND',
  s3ObjectDetails: unknown = { bucketName, objectKey, eTag: 'etag-1', versionId: 'object-version-1', s3Throttled: false },
): string {
  return JSON.stringify({
    source: 'aws.guardduty',
    'detail-type': 'GuardDuty Malware Protection Object Scan Result',
    detail: {
      schemaVersion: '1.0',
      scanStatus: 'COMPLETED',
      resourceType: 'S3_OBJECT',
      s3ObjectDetails,
      scanResultDetails: { scanResultStatus, threats: null },
    },
  })
}

describe('File scan result parsing', () => {
  test('reads the bucket, key, and version of a clean object', () => {
    expect(parseFileScanResult(scanResultEvent())).toEqual({
      kind: 'clean', bucketName, objectKey, objectVersionId: 'object-version-1',
    })
  })
  test('ignores every verdict other than clean, so the version keeps its pending tag', () => {
    for (const status of ['THREATS_FOUND', 'UNSUPPORTED', 'ACCESS_DENIED', 'FAILED']) {
      expect(parseFileScanResult(scanResultEvent(status))).toEqual({ kind: 'ignore' })
    }
  })
  test('flags malformed events for the dead-letter queue', () => {
    for (const body of [
      'not json', '[]',
      JSON.stringify({ source: 'aws.s3', 'detail-type': 'Object Tags Added', detail: {} }),
      JSON.stringify({ source: 'aws.guardduty', 'detail-type': 'GuardDuty Finding', detail: {} }),
      JSON.stringify({ source: 'aws.guardduty', 'detail-type': 'GuardDuty Malware Protection Object Scan Result', detail: {} }),
      scanResultEvent(null), scanResultEvent(''),
      scanResultEvent('NO_THREATS_FOUND', null),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey }),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey: '', versionId: 'object-version-1' }),
      scanResultEvent('NO_THREATS_FOUND', { objectKey, versionId: 'object-version-1' }),
    ]) expect(parseFileScanResult(body)).toEqual({ kind: 'invalid' })
  })
})

describe('File scan result drain', () => {
  /** Builds a queue holding the given bodies and a marker with scripted outcomes. */
  function fixture(
    bodies: string[],
    settle: (objectVersionId: string) => Promise<ScannedFileVersionOutcome> = async () => 'settled',
    acknowledgeFailures = 0,
  ) {
    let failuresLeft = acknowledgeFailures
    const queued: FileScanResultMessage[] = bodies.map((body, index) => ({ handle: `h-${index}`, body }))
    const acknowledged: string[] = []
    const settledVersions: string[] = []
    const telemetry: string[] = []
    return {
      acknowledged, settledVersions, telemetry,
      dependencies: {
        queue: {
          receive: async (limit: number) => queued.splice(0, limit),
          acknowledge: async (messages: FileScanResultMessage[]) => {
            if (failuresLeft > 0) {
              failuresLeft -= 1
              throw new Error('Deletion was throttled.')
            }
            acknowledged.push(...messages.map((message) => message.handle))
          },
        },
        bucketName,
        files: {
          settleScannedVersion: async (key: string, objectVersionId: string) => {
            settledVersions.push(`${key}@${objectVersionId}`)
            return settle(objectVersionId)
          },
        },
        telemetry: {
          reportSettled: (objectVersionId: string) => { telemetry.push(`settled:${objectVersionId}`) },
          reportInvalid: () => { telemetry.push('invalid') },
          reportUnresolved: (reason: string) => { telemetry.push(reason) },
          reportFailure: (error: unknown) => { telemetry.push(error instanceof Error ? error.message : 'failure') },
          reportAcknowledgeFailure: (error: unknown) => { telemetry.push(`acknowledge:${error instanceof Error ? error.message : 'failure'}`) },
        },
        now: () => new Date('2026-12-28T00:00:00.000Z'),
      },
    }
  }

  test('marks clean versions of the file bucket and acknowledges handled messages', async () => {
    const f = fixture([
      scanResultEvent(),
      scanResultEvent('THREATS_FOUND'),
      scanResultEvent('NO_THREATS_FOUND', { bucketName: 'another-bucket', objectKey, versionId: 'object-version-2' }),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: 'abandoned-version-3' }),
    ], async (objectVersionId) => objectVersionId === 'abandoned-version-3' ? 'unreferenced' : 'settled')
    expect(await drainFileScanResults(f.dependencies)).toBe(1)
    expect(f.settledVersions).toEqual([`${objectKey}@object-version-1`, `${objectKey}@abandoned-version-3`])
    expect(f.acknowledged).toEqual(['h-0', 'h-1', 'h-2', 'h-3'])
    expect(f.telemetry).toEqual(['settled:object-version-1'])
  })
  test('keeps a malformed message and a failed verdict queued, and fails the run for the failure', async () => {
    const f = fixture([
      'not json',
      scanResultEvent(),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: 'object-version-2' }),
    ], async (objectVersionId) => {
      if (objectVersionId === 'object-version-1') throw new Error('Tag update was denied.')
      return 'settled'
    })
    await expect(drainFileScanResults(f.dependencies)).rejects.toThrow('File scan result processing requires attention.')
    expect(f.acknowledged).toEqual(['h-2'])
    expect(f.telemetry).toEqual(['invalid', 'Tag update was denied.', 'settled:object-version-2'])
  })
  test('keeps a verdict that cannot be decided yet queued without failing the run', async () => {
    const f = fixture([
      scanResultEvent(),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: 'object-version-2' }),
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: 'object-version-3' }),
    ], async (objectVersionId) => {
      if (objectVersionId === 'object-version-1') return 'file-not-found'
      return objectVersionId === 'object-version-2' ? 'verdict-not-visible' : 'settled'
    })
    expect(await drainFileScanResults(f.dependencies)).toBe(1)
    expect(f.acknowledged).toEqual(['h-2'])
    expect(f.telemetry).toEqual(['file-not-found', 'verdict-not-visible', 'settled:object-version-3'])
  })
  test('drains more than one receive and stops on an empty queue', async () => {
    const f = fixture(Array.from({ length: 12 }, (_, index) =>
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: `object-version-${index}` })))
    expect(await drainFileScanResults(f.dependencies)).toBe(12)
    expect(f.acknowledged).toHaveLength(12)
  })
  test('goes on to the waiting messages after a failed acknowledgement, then fails the run', async () => {
    const f = fixture(Array.from({ length: 12 }, (_, index) =>
      scanResultEvent('NO_THREATS_FOUND', { bucketName, objectKey, versionId: `object-version-${index}` })), undefined, 1)
    await expect(drainFileScanResults(f.dependencies)).rejects.toThrow('File scan result processing requires attention.')
    expect(f.settledVersions).toHaveLength(12)
    expect(f.acknowledged).toEqual(['h-10', 'h-11'])
    expect(f.telemetry.filter((entry) => entry.startsWith('acknowledge:'))).toEqual(['acknowledge:Deletion was throttled.'])
  })
})
