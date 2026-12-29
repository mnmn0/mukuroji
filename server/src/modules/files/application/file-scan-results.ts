/** One malware scan verdict message waiting in the queue. */
export type FileScanResultMessage = {
  /** Queue handle used to acknowledge the message. */
  handle: string
  /** Raw message body, the scanner's event as JSON text. */
  body: string
}

/** Queue of the scan verdicts the scanner published for the file bucket. */
export type FileScanResultQueue = {
  /** Receives at most `limit` messages; transient failures reject. */
  receive(limit: number): Promise<FileScanResultMessage[]>
  /** Removes handled messages so they are not received again. */
  acknowledge(messages: FileScanResultMessage[]): Promise<void>
}

/** What marking one clean object version came to. */
export type ScannedFileVersionOutcome =
  /** A completed upload references the version, and it was marked. */
  | 'settled'
  /** The File exists and no completed upload references the version, so it keeps the pending tag. */
  | 'unreferenced'
  /** No File was found for the object key; its index entry may not have arrived yet. */
  | 'file-not-found'
  /** The object version does not carry the clean verdict tag yet, so nothing was decided. */
  | 'verdict-not-visible'

/** Why a clean verdict is kept in the queue without counting as a failure. */
export type FileScanResultUnresolvedReason = Exclude<ScannedFileVersionOutcome, 'settled' | 'unreferenced'>

/** Marks a clean object version that a completed upload references. */
export type ScannedFileVersionSettler = {
  /**
   * Takes the version out of the abandoned-upload lifecycle when a completed upload references it.
   * Returns what it came to; transient failures reject.
   */
  settleScannedVersion(objectKey: string, objectVersionId: string): Promise<ScannedFileVersionOutcome>
}

/** Safe logs for scan verdict processing, without object keys. */
export type FileScanResultTelemetry = {
  /** Reports one version the run marked, by its storage version ID, so one upload can be traced. */
  reportSettled(objectVersionId: string): void
  /** Reports a message that cannot be read; it stays queued until the dead-letter queue takes it. */
  reportInvalid(): void
  /** Reports a verdict that cannot be decided yet; it stays queued and is tried again. */
  reportUnresolved(reason: FileScanResultUnresolvedReason): void
  /** Reports a verdict whose version could not be marked; it stays queued and is tried again. */
  reportFailure(error: unknown): void
  /**
   * Reports handled messages that could not be removed from the queue. They are received again and
   * decided again: a marked version is marked once more, and a discarded verdict is discarded
   * again. The one exception is a clean verdict for the file bucket whose version a completed
   * upload has pinned since; that version is marked.
   */
  reportAcknowledgeFailure(error: unknown): void
}

/** Ports of the scan verdict drain. */
export type FileScanResultDependencies = {
  /** Scan verdict queue. */
  queue: FileScanResultQueue
  /** File bucket the verdicts must name. */
  bucketName: string
  /** Marker of referenced clean versions. */
  files: ScannedFileVersionSettler
  /** Safe telemetry. */
  telemetry: FileScanResultTelemetry
  /** Clock used for the run deadline. */
  now(): Date
}

/** What one scan verdict event means for the upload lifecycle tag. */
export type FileScanResult =
  | {
    /** The scanner found no threat in one object version. */
    kind: 'clean'
    /** Bucket that holds the object. */
    bucketName: string
    /** Key of the scanned object. */
    objectKey: string
    /** Immutable version that was scanned. */
    objectVersionId: string
  }
  | {
    /** The verdict is not clean, so the version keeps its pending tag. */
    kind: 'ignore'
  }
  | {
    /** The event is malformed and needs operator attention. */
    kind: 'invalid'
  }

/** Most receive calls in one run; each takes at most ten messages. */
const MAX_RECEIVES_PER_RUN = 10

/** Time after which a run starts no new receive. */
const RUN_DEADLINE_MS = 30_000

/**
 * Marks every queued clean version that a completed upload references, then acknowledges the
 * messages. A malformed message and a verdict that cannot be decided yet (its File is not found, or
 * its tag is not on the object) are left in the queue, so they are received again and reach the
 * dead-letter queue and its alarm after the last try.
 * A failed mark or a failed acknowledgement does not stop the run; the run handles the messages
 * still waiting and then rejects.
 *
 * @param dependencies - Queue, bucket name, marker, telemetry, and clock.
 * @returns Number of versions marked.
 */
export async function drainFileScanResults(dependencies: FileScanResultDependencies): Promise<number> {
  const deadline = dependencies.now().getTime() + RUN_DEADLINE_MS
  let settled = 0
  let failed = false
  for (let receive = 0; receive < MAX_RECEIVES_PER_RUN && dependencies.now().getTime() < deadline; receive += 1) {
    const messages = await dependencies.queue.receive(10)
    if (messages.length === 0) break
    const handled: FileScanResultMessage[] = []
    for (const message of messages) {
      const result = parseFileScanResult(message.body)
      if (result.kind === 'invalid') {
        dependencies.telemetry.reportInvalid()
        continue
      }
      if (result.kind === 'clean' && result.bucketName === dependencies.bucketName) {
        try {
          const outcome = await dependencies.files.settleScannedVersion(result.objectKey, result.objectVersionId)
          if (outcome === 'settled') {
            settled += 1
            dependencies.telemetry.reportSettled(result.objectVersionId)
          }
          if (outcome === 'file-not-found' || outcome === 'verdict-not-visible') {
            // The File index trails the table, and the event can arrive ahead of the verdict tag.
            dependencies.telemetry.reportUnresolved(outcome)
            continue
          }
        } catch (error) {
          // The message stays queued and is received again after its visibility timeout.
          dependencies.telemetry.reportFailure(error)
          failed = true
          continue
        }
      }
      handled.push(message)
    }
    if (handled.length > 0) {
      try {
        await dependencies.queue.acknowledge(handled)
      } catch (error) {
        // The messages are handled. The run goes on to the messages still waiting, then fails.
        dependencies.telemetry.reportAcknowledgeFailure(error)
        failed = true
      }
    }
  }
  if (failed) throw new Error('File scan result processing requires attention.')
  return settled
}

/**
 * Reads one GuardDuty Malware Protection for S3 scan result event, as delivered by EventBridge.
 *
 * @param body - Raw message body.
 * @returns The clean object version, or why the event names none.
 */
export function parseFileScanResult(body: string): FileScanResult {
  let event: unknown
  try {
    event = JSON.parse(body)
  } catch {
    return { kind: 'invalid' }
  }
  if (
    !isRecord(event) || event.source !== 'aws.guardduty' ||
    event['detail-type'] !== 'GuardDuty Malware Protection Object Scan Result' ||
    !isRecord(event.detail) || !isRecord(event.detail.scanResultDetails)
  ) return { kind: 'invalid' }
  const status = event.detail.scanResultDetails.scanResultStatus
  if (typeof status !== 'string' || status === '') return { kind: 'invalid' }
  if (status !== 'NO_THREATS_FOUND') return { kind: 'ignore' }
  const object = event.detail.s3ObjectDetails
  if (!isRecord(object)) return { kind: 'invalid' }
  const { bucketName, objectKey, versionId } = object
  if (!isText(bucketName) || !isText(objectKey) || !isText(versionId)) return { kind: 'invalid' }
  return { kind: 'clean', bucketName, objectKey, objectVersionId: versionId }
}

/**
 * Narrows an unknown value to a non-empty string.
 *
 * @param value - Parsed JSON value.
 * @returns Whether it is a string with at least one character.
 */
function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/**
 * Narrows an unknown value to a plain object.
 *
 * @param value - Parsed JSON value.
 * @returns Whether it is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
