import {
  DescribeStreamCommand,
  GetRecordsCommand,
  GetShardIteratorCommand,
  type DynamoDBStreamsClient,
  type Shard,
} from '@aws-sdk/client-dynamodb-streams'
import type { DynamoStreamRecord } from '../../aws/dynamodb-stream'

/** One shard of a change stream. */
export interface StreamShard {
  /** Shard ID. */
  readonly id: string
  /** Shard whose records come before this one's, if the stream still lists it. */
  readonly parentId?: string
}

/** One read from a shard. */
export interface StreamPage {
  /** Records in sequence order; may be empty while the shard is open. */
  readonly records: readonly DynamoStreamRecord[]
  /** Whether the shard is closed and has no record after this page. */
  readonly end: boolean
  /** Whether records after the requested position were already removed from the stream. */
  readonly gap: boolean
}

/** Ordered change records a worker reads shard by shard. */
export interface StreamSource {
  /** Identity of the stream; checkpoints of another stream do not apply to it. */
  readonly arn: string
  /**
   * Lists the shards that still hold records, parents before children.
   *
   * @returns The shards.
   * @throws StreamRemovedError when the stream no longer exists.
   */
  listShards(): Promise<readonly StreamShard[]>
  /**
   * Reads the records after a position.
   *
   * @param shardId - Shard to read.
   * @param after - Sequence number of the last processed record; `undefined` reads from the oldest.
   * @param limit - Most records to return.
   * @returns The page.
   */
  read(shardId: string, after: string | undefined, limit: number): Promise<StreamPage>
}

/** Error raised when the stream itself no longer exists, as after its table was created again. */
export class StreamRemovedError extends Error {
  /**
   * @param arn - ARN of the removed stream.
   * @param cause - Error of the service.
   */
  constructor(arn: string, cause: unknown) {
    super(`The stream ${arn} no longer exists.`, { cause })
    this.name = 'StreamRemovedError'
  }
}

/** Iterator that continues after a known position. */
interface PositionedIterator {
  /** Position the iterator continues after. */
  readonly after: string | undefined
  /** Iterator for the next read. */
  readonly iterator: string
}

/**
 * Longest one request to the stream may take. Without a limit, a service that vanished without
 * closing its connections would keep this process waiting for minutes while it holds the lease.
 */
const REQUEST_TIMEOUT_MILLISECONDS = 10_000

/**
 * Reads a DynamoDB stream shard by shard.
 */
export class DynamoDbStreamSource implements StreamSource {
  /** @inheritdoc */
  readonly arn: string
  /** Streams client. */
  private readonly client: DynamoDBStreamsClient
  /** Longest one request may take, with the retries of the SDK. */
  private readonly requestTimeoutMilliseconds: number
  /** Iterator to continue each shard with, dropped whenever the caller reads from elsewhere. */
  private readonly iterators = new Map<string, PositionedIterator>()

  /**
   * @param client - DynamoDB Streams client.
   * @param arn - Stream ARN.
   * @param requestTimeoutMilliseconds - Longest one request may take, shortened by tests.
   */
  constructor(client: DynamoDBStreamsClient, arn: string, requestTimeoutMilliseconds = REQUEST_TIMEOUT_MILLISECONDS) {
    this.client = client
    this.arn = arn
    this.requestTimeoutMilliseconds = requestTimeoutMilliseconds
  }

  /** @inheritdoc */
  async listShards(): Promise<readonly StreamShard[]> {
    const shards: Shard[] = []
    let after: string | undefined
    do {
      const { StreamDescription: page } = await this.client.send(
        new DescribeStreamCommand({ StreamArn: this.arn, ExclusiveStartShardId: after }),
        this.requestLimit(),
      ).catch((error: unknown) => {
        throw isNamedError(error, 'ResourceNotFoundException') ? new StreamRemovedError(this.arn, error) : error
      })
      shards.push(...page?.Shards ?? [])
      after = page?.LastEvaluatedShardId
    } while (after)
    const ids = new Set(shards.map((shard) => shard.ShardId))
    return orderParentsFirst(shards.flatMap((shard) => shard.ShardId === undefined ? [] : [{
      id: shard.ShardId,
      ...(shard.ParentShardId && ids.has(shard.ParentShardId) ? { parentId: shard.ParentShardId } : {}),
    }]))
  }

  /** @inheritdoc */
  async read(shardId: string, after: string | undefined, limit: number): Promise<StreamPage> {
    const known = this.iterators.get(shardId)
    this.iterators.delete(shardId)
    let gap = false
    let iterator = known && known.after === after ? known.iterator : undefined
    if (iterator === undefined) {
      try {
        iterator = await this.openIterator(shardId, after)
      } catch (error) {
        if (!isNamedError(error, 'TrimmedDataAccessException')) throw error
        gap = true
        iterator = await this.openIterator(shardId, undefined)
      }
    }
    // An expired or trimmed iterator fails this read; the next one opens a new iterator.
    const page = await this.client.send(new GetRecordsCommand({ ShardIterator: iterator, Limit: limit }), this.requestLimit())
    const records = page.Records ?? []
    const position = records.at(-1)?.dynamodb?.SequenceNumber ?? after
    if (page.NextShardIterator) this.iterators.set(shardId, { after: position, iterator: page.NextShardIterator })
    return { records, end: !page.NextShardIterator, gap }
  }

  /**
   * Creates the time limit of one request.
   *
   * @returns SDK options that abort the request when the limit passes.
   */
  private requestLimit(): { abortSignal: AbortSignal } {
    return { abortSignal: AbortSignal.timeout(this.requestTimeoutMilliseconds) }
  }

  /**
   * Opens an iterator after a position.
   *
   * @param shardId - Shard to read.
   * @param after - Position, or `undefined` for the oldest record.
   * @returns The iterator.
   */
  private async openIterator(shardId: string, after: string | undefined): Promise<string> {
    const { ShardIterator: iterator } = await this.client.send(new GetShardIteratorCommand({
      StreamArn: this.arn,
      ShardId: shardId,
      ...(after === undefined
        ? { ShardIteratorType: 'TRIM_HORIZON' }
        : { ShardIteratorType: 'AFTER_SEQUENCE_NUMBER', SequenceNumber: after }),
    }), this.requestLimit())
    if (!iterator) throw new Error('DynamoDB Streams returned no shard iterator.')
    return iterator
  }
}

/**
 * Orders shards so a parent comes before its children.
 *
 * @param shards - Shards in any order.
 * @returns The same shards.
 */
function orderParentsFirst(shards: readonly StreamShard[]): readonly StreamShard[] {
  const byId = new Map(shards.map((shard) => [shard.id, shard]))
  const ordered = new Map<string, StreamShard>()
  /**
   * Adds a shard after its listed ancestors.
   *
   * @param shard - Shard to add.
   * @param seen - Shards on the way down to this one, which ends a parent cycle.
   */
  const visit = (shard: StreamShard, seen: ReadonlySet<string>) => {
    if (ordered.has(shard.id) || seen.has(shard.id)) return
    const parent = shard.parentId === undefined ? undefined : byId.get(shard.parentId)
    if (parent) visit(parent, new Set([...seen, shard.id]))
    ordered.set(shard.id, shard)
  }
  for (const shard of shards) visit(shard, new Set())
  return [...ordered.values()]
}

/**
 * Checks an AWS error by its stable name.
 *
 * @param error - Thrown value.
 * @param name - Error name.
 * @returns Whether the names match.
 */
function isNamedError(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name
}
