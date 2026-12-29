import { describe, expect, test } from 'bun:test'
import { createProductionFileScanResultHandler } from './file-scan-results'

describe('File scan result handler', () => {
  test('does nothing without a configured scan result queue', async () => {
    const previous = process.env.FILE_SCAN_RESULT_QUEUE_URL
    delete process.env.FILE_SCAN_RESULT_QUEUE_URL
    try {
      expect(await createProductionFileScanResultHandler()()).toBe(0)
    } finally {
      if (previous !== undefined) process.env.FILE_SCAN_RESULT_QUEUE_URL = previous
    }
  })
})
