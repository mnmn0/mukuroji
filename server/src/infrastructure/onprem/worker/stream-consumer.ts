import type { BatchResponse, DynamoStreamEvent, DynamoStreamRecord } from '../../aws/dynamodb-stream'
import { RuntimeControlBlockedError } from '../../runtime/runtime-control'
import type { PostgresDatabase, PostgresQueryable } from '../dynamodb-compat/postgres-store'
import { StreamRemovedError, type StreamSource } from './dynamodb-stream-source'
import type { HeldWorkerLease, WorkerLeases } from './worker-lease'
import { describeWorkerError, type WorkerLog } from './worker-log'
import { storeHandlerOutcome, withWorkTimeout } from './work-timeout'

/** Most records one handler call gets, as in the AWS event source mappings. */
const BATCH_SIZE = 10

/** Tries one record gets before it becomes a dead letter: the first one and three retries, as on AWS. */
const MAXIMUM_ATTEMPTS = 4

/** Handler of one stream consumer. */
export interface StreamConsumerDefinition {
  /** Stable consumer name, also its lease name and checkpoint key. */
  readonly name: string
  /** Longest time one batch may take. */
  readonly timeoutMilliseconds: number
  /**
   * Returns whether the consumer handles a record; other records are passed over.
   *
   * @param record - Stream record.
   */
  readonly accepts: (record: DynamoStreamRecord) => boolean
  /**
   * Processes a batch with the Lambda partial batch response contract.
   *
   * @param event - Accepted records in sequence order.
   */
  readonly handle: (event: DynamoStreamEvent) => Promise<BatchResponse>
}

/** Collaborators and timing of a stream consumer. */
export interface StreamConsumerOptions {
  /** Database that stores the checkpoints and dead letters. */
  readonly database: PostgresDatabase
  /** Leases of this process. */
  readonly leases: WorkerLeases
  /** Stream to read. */
  readonly source: StreamSource
  /** What to do with the records. */
  readonly consumer: StreamConsumerDefinition
  /** Worker logger. */
  readonly log: WorkerLog
  /** Aborted when the process should stop after the current batch. */
  readonly signal: AbortSignal
  /** Stops the process after a batch that cannot be cancelled ran too long. */
  readonly onTimeout: (name: string) => void
  /** Stops the process when the stream was removed, because the next start looks up the new one. */
  readonly onStreamRemoved: (name: string) => void
  /** Pause while the stream has nothing new; also the pause between lease attempts. */
  readonly idleMilliseconds?: number
  /** Pause before the first retry of a failed record, doubled for each later one. */
  readonly retryMilliseconds?: number
  /** Pause after the stream or the database could not be reached, or runtime control blocks workers. */
  readonly outageMilliseconds?: number
}

/** Progress of one consumer in one shard. */
interface ShardCheckpoint {
  /** Last processed sequence number, if any. */
  readonly sequenceNumber: string | undefined
  /** Whether the closed shard was read to its end. */
  readonly finished: boolean
  /** Record that failed last, retried alone. */
  readonly failedSequenceNumber: string | undefined
  /** Failed tries of that record. */
  readonly failedAttempts: number
}

/** Position before the first record of a shard. */
const START: ShardCheckpoint = {
  sequenceNumber: undefined,
  finished: false,
  failedSequenceNumber: undefined,
  failedAttempts: 0,
}

/** What one delivery did, used to choose the pause before the next one. */
type DeliveryResult = 'idle' | 'progressed' | 'failed' | 'blocked'

/**
 * Feeds a change stream to one handler, in shard order, from one worker process at a time.
 *
 * The lease is held while the process runs, and the checkpoint moves in a transaction that commits
 * only while the lease is held. The checkpoint moves after the handler succeeds, so a process that
 * dies between the two makes the next holder deliver those records again; handlers have to be
 * idempotent, as they are for Lambda.
 */
export class StreamConsumer {
  /** Collaborators given at construction. */
  private readonly options: StreamConsumerOptions
  /** Checkpoints by shard ID, read when the lease is taken. */
  private checkpoints = new Map<string, ShardCheckpoint>()

  /**
   * @param options - Collaborators and timing.
   */
  constructor(options: StreamConsumerOptions) {
    this.options = options
  }

  /**
   * Waits for the lease and consumes the stream until the signal aborts.
   *
   * @returns Resolves after the current batch once the signal aborts.
   */
  async run(): Promise<void> {
    const { consumer, leases, log, signal, idleMilliseconds = 1_000, outageMilliseconds = 5_000 } = this.options
    while (!signal.aborted) {
      try {
        const outcome = await leases.runWithLease(`stream:${consumer.name}`, async (lease) => {
          log('info', 'worker.stream.acquired', { consumer: consumer.name })
          await this.consume(lease)
          log('info', 'worker.stream.released', { consumer: consumer.name })
        })
        if (!outcome.acquired) await pause(idleMilliseconds, signal)
      } catch (error) {
        log('error', 'worker.stream.interrupted', { consumer: consumer.name, error: describeWorkerError(error) })
        if (error instanceof StreamRemovedError) this.options.onStreamRemoved(consumer.name)
        await pause(outageMilliseconds, signal)
      }
    }
  }

  /**
   * Consumes the stream while this process holds the lease.
   *
   * @param lease - Held lease.
   */
  private async consume(lease: HeldWorkerLease): Promise<void> {
    const {
      signal, source, idleMilliseconds = 1_000, outageMilliseconds = 5_000, retryMilliseconds = 1_000,
    } = this.options
    this.checkpoints = await this.loadCheckpoints()
    await this.forgetRemovedShards(lease)
    while (!signal.aborted) {
      const shards = await source.listShards()
      const results: DeliveryResult[] = []
      for (const shard of shards) {
        if (signal.aborted) return
        if (this.checkpoint(shard.id).finished) continue
        // Records of a child shard are newer than every record of its parent.
        if (shard.parentId !== undefined && !this.checkpoint(shard.parentId).finished) continue
        const result = await this.deliverNext(lease, shard.id)
        results.push(result)
        if (result === 'failed') {
          await pause(retryMilliseconds * 2 ** (this.checkpoint(shard.id).failedAttempts - 1), signal)
        }
      }
      if (results.includes('blocked')) await pause(outageMilliseconds, signal)
      else if (!results.includes('progressed') && !results.includes('failed')) await pause(idleMilliseconds, signal)
    }
  }

  /**
   * Delivers the next batch of one shard and stores the result.
   *
   * @param lease - Held lease.
   * @param shardId - Shard to continue.
   * @returns What happened.
   */
  private async deliverNext(lease: HeldWorkerLease, shardId: string): Promise<DeliveryResult> {
    const { consumer, log, source, onTimeout } = this.options
    const checkpoint = this.checkpoint(shardId)
    // A failed record is retried alone, so it cannot use up the tries of the records after it.
    const limit = checkpoint.failedAttempts > 0 ? 1 : BATCH_SIZE
    const page = await source.read(shardId, checkpoint.sequenceNumber, limit)
    if (page.gap) {
      log('error', 'worker.stream.gap', { consumer: consumer.name, shard: shardId })
    }
    const last = page.records.at(-1)
    if (last === undefined) {
      if (page.end) await this.save(lease, shardId, { ...checkpoint, finished: true })
      return page.end ? 'progressed' : 'idle'
    }
    const accepted = page.records.filter(consumer.accepts)
    const outcome = await this.handle(accepted)
    if (outcome.blocked) return 'blocked'
    const { failed } = outcome
    if (failed === undefined) {
      const sequenceNumber = requireSequenceNumber(last)
      await this.save(lease, shardId, { ...START, sequenceNumber, finished: page.end })
      if (accepted.length > 0) {
        log('info', 'worker.stream.delivered', {
          consumer: consumer.name, shard: shardId, records: accepted.length,
          first: requireSequenceNumber(accepted[0]), last: requireSequenceNumber(accepted.at(-1)),
        })
      }
      return 'progressed'
    }
    await storeHandlerOutcome(
      outcome.error,
      () => this.recordFailure(lease, shardId, checkpoint, page.records, failed, outcome.error),
      () => onTimeout(consumer.name),
    )
    return 'failed'
  }

  /**
   * Calls the handler and finds the first record it did not process.
   *
   * @param records - Accepted records.
   * @returns The first failed record with its error, or that runtime control blocks workers.
   */
  private async handle(records: readonly DynamoStreamRecord[]): Promise<{
    /** Whether runtime control stopped the handler before it started. */
    readonly blocked: boolean
    /** First record that was not processed. */
    readonly failed?: DynamoStreamRecord
    /** Error the handler threw, if it did not return a batch response. */
    readonly error?: unknown
  }> {
    const { consumer } = this.options
    if (records.length === 0) return { blocked: false }
    try {
      const response = await withWorkTimeout(
        consumer.timeoutMilliseconds,
        () => consumer.handle({ Records: [...records] }),
      )
      if (response.batchItemFailures.length === 0) return { blocked: false }
      const failures = new Set(response.batchItemFailures.map((failure) => failure.itemIdentifier))
      // An unknown identifier fails the whole batch, as Lambda does.
      const failed = records.find((record) => failures.has(record.dynamodb?.SequenceNumber ?? '')) ?? records[0]
      return { blocked: false, failed, error: new Error('The handler reported the record as failed.') }
    } catch (error) {
      if (error instanceof RuntimeControlBlockedError) return { blocked: true }
      return { blocked: false, failed: records[0], error }
    }
  }

  /**
   * Moves the checkpoint up to a failed record, and past it once it used all its tries.
   *
   * @param lease - Held lease.
   * @param shardId - Shard of the record.
   * @param checkpoint - Position before the batch.
   * @param records - Records of the batch, including passed-over ones.
   * @param failed - First record that was not processed.
   * @param error - Why it failed.
   */
  private async recordFailure(
    lease: HeldWorkerLease,
    shardId: string,
    checkpoint: ShardCheckpoint,
    records: readonly DynamoStreamRecord[],
    failed: DynamoStreamRecord,
    error: unknown,
  ): Promise<void> {
    const { consumer, log, source } = this.options
    const failedSequenceNumber = requireSequenceNumber(failed)
    const attempts = checkpoint.failedSequenceNumber === failedSequenceNumber ? checkpoint.failedAttempts + 1 : 1
    const before = records[records.indexOf(failed) - 1]
    const fields = {
      consumer: consumer.name, shard: shardId, sequence: failedSequenceNumber, attempts, error: describeWorkerError(error),
    }
    if (attempts < MAXIMUM_ATTEMPTS) {
      await this.save(lease, shardId, {
        sequenceNumber: before ? requireSequenceNumber(before) : checkpoint.sequenceNumber,
        finished: false,
        failedSequenceNumber,
        failedAttempts: attempts,
      })
      log('error', 'worker.stream.failed', fields)
      return
    }
    // The next read finds the end of the shard when this was its last record.
    await this.save(lease, shardId, { ...START, sequenceNumber: failedSequenceNumber }, async (transaction) => {
      await transaction.query(
        `insert into mukuroji_worker_dead_letters
           (consumer, stream_arn, shard_id, sequence_number, event_id, item_keys, error, attempts, failed_at)
         values ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8, clock_timestamp())
         on conflict (consumer, stream_arn, shard_id, sequence_number) do nothing`,
        [
          consumer.name, source.arn, shardId, failedSequenceNumber, failed.eventID ?? null,
          failed.dynamodb?.Keys ? JSON.stringify(failed.dynamodb.Keys) : null,
          describeWorkerError(error), attempts,
        ],
      )
    })
    log('error', 'worker.stream.dead-lettered', fields)
  }

  /**
   * Returns the position in a shard.
   *
   * @param shardId - Shard ID.
   * @returns The checkpoint, or the start of the shard.
   */
  private checkpoint(shardId: string): ShardCheckpoint {
    return this.checkpoints.get(shardId) ?? START
  }

  /**
   * Reads the stored checkpoints of this consumer and stream.
   *
   * @returns Checkpoints by shard ID.
   */
  private async loadCheckpoints(): Promise<Map<string, ShardCheckpoint>> {
    const { consumer, database, source } = this.options
    const rows = await database.query(
      `select shard_id, sequence_number, finished, failed_sequence_number, failed_attempts
       from mukuroji_worker_stream_checkpoints where consumer = $1 and stream_arn = $2`,
      [consumer.name, source.arn],
    )
    return new Map(rows.map((row) => [String(row.shard_id), {
      sequenceNumber: row.sequence_number === null ? undefined : String(row.sequence_number),
      finished: row.finished === true,
      failedSequenceNumber: row.failed_sequence_number === null ? undefined : String(row.failed_sequence_number),
      failedAttempts: Number(row.failed_attempts),
    }]))
  }

  /**
   * Stores a checkpoint, with other writes in the same transaction, while the lease is held.
   *
   * @param lease - Held lease.
   * @param shardId - Shard ID.
   * @param checkpoint - New position.
   * @param alongside - Other writes of the transaction.
   */
  private async save(
    lease: HeldWorkerLease,
    shardId: string,
    checkpoint: ShardCheckpoint,
    alongside?: (transaction: PostgresQueryable) => Promise<void>,
  ): Promise<void> {
    const { consumer, source } = this.options
    await lease.fenced(async (transaction) => {
      await alongside?.(transaction)
      await transaction.query(
        `insert into mukuroji_worker_stream_checkpoints
           (consumer, stream_arn, shard_id, sequence_number, finished, failed_sequence_number, failed_attempts, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
         on conflict (consumer, stream_arn, shard_id) do update set
           sequence_number = excluded.sequence_number, finished = excluded.finished,
           failed_sequence_number = excluded.failed_sequence_number, failed_attempts = excluded.failed_attempts,
           updated_at = excluded.updated_at`,
        [
          consumer.name, source.arn, shardId, checkpoint.sequenceNumber ?? null, checkpoint.finished,
          checkpoint.failedSequenceNumber ?? null, checkpoint.failedAttempts,
        ],
      )
    })
    this.checkpoints.set(shardId, checkpoint)
  }

  /**
   * Deletes old checkpoints of shards the stream no longer lists.
   *
   * A stream drops a shard after 24 hours; the extra day keeps the position of a shard that one
   * listing left out by mistake.
   *
   * @param lease - Held lease.
   */
  private async forgetRemovedShards(lease: HeldWorkerLease): Promise<void> {
    const { consumer, source } = this.options
    const listed = new Set((await source.listShards()).map((shard) => shard.id))
    for (const shardId of [...this.checkpoints.keys()].filter((id) => !listed.has(id))) {
      await lease.fenced((transaction) => transaction.query(
        `delete from mukuroji_worker_stream_checkpoints
         where consumer = $1 and stream_arn = $2 and shard_id = $3 and updated_at < clock_timestamp() - interval '2 days'`,
        [consumer.name, source.arn, shardId],
      ))
    }
  }
}

/**
 * Reads the sequence number every stream record has.
 *
 * @param record - Stream record.
 * @returns The sequence number.
 * @throws Error when it is missing.
 */
function requireSequenceNumber(record: DynamoStreamRecord | undefined): string {
  const sequenceNumber = record?.dynamodb?.SequenceNumber
  if (!sequenceNumber) throw new Error('The stream record has no sequence number.')
  return sequenceNumber
}

/**
 * Waits for a time or until the worker stops.
 *
 * @param milliseconds - Time to wait.
 * @param signal - Aborted when the worker stops.
 * @returns Resolves at whichever comes first.
 */
export function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    /** Resolves once and removes the other trigger. */
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    signal.addEventListener('abort', finish)
  })
}
