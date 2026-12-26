import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import type { DynamoStreamEvent, DynamoStreamRecord } from '../../aws/dynamodb-stream'
import { RuntimeControlBlockedError } from '../../runtime/runtime-control'
import { openTestPostgresDatabase } from '../dynamodb-compat/dynamodb-test-backend'
import { StreamRemovedError, type StreamPage, type StreamShard, type StreamSource } from './dynamodb-stream-source'
import { ScheduleRunner, type WorkerSchedule } from './schedule-runner'
import { StreamConsumer, type StreamConsumerDefinition } from './stream-consumer'
import { WorkerLeaseLostError, WorkerLeases } from './worker-lease'
import type { WorkerLog } from './worker-log'
import { assertWorkerSchema, assertWorkerSchemaCompatible, migrateWorkerSchema, WorkerSchemaError, workerSchemaMigrations } from './worker-schema'

// Uses PGlite, or a disposable server named by MUKUROJI_TEST_POSTGRES_URL.
const database = openTestPostgresDatabase()

/** Discards every log entry. */
const silent: WorkerLog = () => undefined

/** Removes the worker tables and creates them again. */
async function resetSchema() {
  for (const table of ['schema', 'leases', 'schedule_runs', 'stream_checkpoints', 'dead_letters']) {
    await database.query(`drop table if exists mukuroji_worker_${table}`, [])
  }
  await migrateWorkerSchema(database)
}

beforeEach(resetSchema)
afterAll(() => database.close())

/** Leases of one simulated worker process, with the names it lost. */
function worker(holder: string, ttlMilliseconds = 60_000) {
  const lost: string[] = []
  return { lost, leases: new WorkerLeases(database, { holder, ttlMilliseconds, onLost: (name) => lost.push(name) }) }
}

/** Promise that a test settles from outside. */
function deferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((settle) => { resolve = settle })
  return { promise, resolve }
}

/** Makes a held lease look expired, as after its holder stopped renewing. */
async function expireLeases() {
  await database.query(`update mukuroji_worker_leases set expires_at = clock_timestamp() - interval '1 second'`, [])
}

describe('worker schema', () => {
  test('applies each migration once, also from concurrent initialization Jobs', async () => {
    await database.query('drop table mukuroji_worker_schema, mukuroji_worker_leases, mukuroji_worker_schedule_runs, mukuroji_worker_stream_checkpoints, mukuroji_worker_dead_letters', [])
    await expect(assertWorkerSchema(database)).rejects.toThrow('Run the initialization Job first')
    expect(await assertWorkerSchemaCompatible(database)).toEqual({ version: 0, compatibleFrom: 0 })
    expect(await database.query("select to_regclass('mukuroji_worker_schema') is null as absent", [])).toEqual([{ absent: true }])
    const applied = await Promise.all([migrateWorkerSchema(database), migrateWorkerSchema(database)])
    expect(applied.flat()).toEqual(workerSchemaMigrations.map((migration) => migration.version))
    await assertWorkerSchema(database)
  })

  test('an older release runs after an additive migration and refuses an incompatible one', async () => {
    const additive = { version: 2, compatibleFrom: 1, statements: ['alter table mukuroji_worker_leases add column note text'] }
    await migrateWorkerSchema(database, [...workerSchemaMigrations, additive])
    expect(await migrateWorkerSchema(database)).toEqual([])
    await assertWorkerSchema(database)

    const breaking = { version: 3, compatibleFrom: 3, statements: ['alter table mukuroji_worker_leases drop column note'] }
    await migrateWorkerSchema(database, [...workerSchemaMigrations, additive, breaking], true)
    await expect(migrateWorkerSchema(database)).rejects.toThrow(WorkerSchemaError)
    await expect(assertWorkerSchemaCompatible(database)).rejects.toThrow(WorkerSchemaError)
    await expect(assertWorkerSchema(database)).rejects.toThrow('restore the database backup')
  })

  test('ends support for an older release only when the operator allows it', async () => {
    const breaking = { version: 2, compatibleFrom: 2, statements: ['alter table mukuroji_worker_leases add column note text'] }
    const migrations = [...workerSchemaMigrations, breaking]
    await expect(migrateWorkerSchema(database, migrations)).rejects.toThrow('initialization.allowIncompatibleSchema=true')
    expect(await assertWorkerSchemaCompatible(database)).toEqual({ version: 1, compatibleFrom: 1 })
    // The refusal names the bound after every pending migration: they all commit together.
    const later = { version: 4, compatibleFrom: 3, statements: ['alter table mukuroji_worker_leases add column later text'] }
    const additive = { version: 3, compatibleFrom: 2, statements: ['alter table mukuroji_worker_leases add column extra text'] }
    await expect(migrateWorkerSchema(database, [...migrations, additive, later])).rejects.toThrow(
      'from version 1 to 4 ends support for releases older than schema version 3,',
    )
    expect(await assertWorkerSchemaCompatible(database)).toEqual({ version: 1, compatibleFrom: 1 })
    expect(await migrateWorkerSchema(database, migrations, true)).toEqual([2])
    // A new installation has no older release to cut off.
    await database.query('drop table mukuroji_worker_schema, mukuroji_worker_leases, mukuroji_worker_schedule_runs, mukuroji_worker_stream_checkpoints, mukuroji_worker_dead_letters', [])
    expect(await migrateWorkerSchema(database, migrations)).toEqual([1, 2])
  })

  test('a failed migration leaves the earlier version in place', async () => {
    const broken = { version: 2, compatibleFrom: 1, statements: ['create table mukuroji_worker_extra (id text)', 'not sql'] }
    await expect(migrateWorkerSchema(database, [...workerSchemaMigrations, broken])).rejects.toThrow()
    const [row] = await database.query(`select to_regclass('mukuroji_worker_extra') is null as absent, (select max(version) from mukuroji_worker_schema) as version`, [])
    expect(row).toEqual({ absent: true, version: 1 })
  })
})

describe('worker leases', () => {
  test('only one process works at a time and the lease is free after it finishes', async () => {
    const release = deferred()
    const started = deferred()
    const first = worker('a').leases.runWithLease('job', async () => { started.resolve(); await release.promise; return 1 })
    await started.promise
    expect(await worker('b').leases.runWithLease('job', async () => 2)).toEqual({ acquired: false })
    release.resolve()
    expect(await first).toEqual({ acquired: true, value: 1 })
    expect(await worker('b').leases.runWithLease('job', async () => 2)).toEqual({ acquired: true, value: 2 })
  })

  test('many leases at once each keep their own result and are all released', async () => {
    const { leases } = worker('a')
    for (let round = 0; round < 10; round += 1) {
      const names = Array.from({ length: 16 }, (_, index) => `job-${round}-${index}`)
      const outcomes = await Promise.all(names.map((name) => leases.runWithLease(name, async (lease) =>
        await lease.fenced((transaction) => transaction.query('select $1::text as name', [name])))))
      expect(outcomes).toEqual(names.map((name) => ({ acquired: true, value: [{ name }] })))
    }
    expect(await database.query('select name from mukuroji_worker_leases where expires_at > clock_timestamp()', [])).toEqual([])
  })

  test('releases the lease when the work fails', async () => {
    const { leases } = worker('a')
    await expect(leases.runWithLease('job', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect((await worker('b').leases.runWithLease('job', async () => 2)).acquired).toBe(true)
  })

  test('a holder that lost its lease cannot store progress or release the new holder', async () => {
    const old = worker('old')
    const takenOver = deferred()
    const finish = deferred()
    const stale = old.leases.runWithLease('job', async (lease) => {
      await takenOver.promise
      await expect(lease.fenced(async () => 'stored')).rejects.toThrow(WorkerLeaseLostError)
    })
    // Let the first acquisition commit before it is made to look expired.
    while ((await database.query('select 1 from mukuroji_worker_leases', [])).length === 0) await Bun.sleep(1)
    await expireLeases()
    const next = worker('new').leases.runWithLease('job', async (lease) => {
      takenOver.resolve()
      await stale
      await finish.promise
      return await lease.fenced(async () => 'stored')
    })
    await stale
    finish.resolve()
    expect(await next).toEqual({ acquired: true, value: 'stored' })
  })

  test('renews while work runs longer than the lease lifetime', async () => {
    const holder = worker('a', 300)
    const other = worker('b', 300)
    const run = holder.leases.runWithLease('job', async (lease) => {
      await Bun.sleep(900)
      return await lease.fenced(async () => 'held')
    })
    await Bun.sleep(600)
    expect((await other.leases.runWithLease('job', async () => undefined)).acquired).toBe(false)
    expect(await run).toEqual({ acquired: true, value: 'held' })
    expect(holder.lost).toEqual([])
  })

  test('reports a taken lease at the next renewal', async () => {
    const holder = worker('a', 300)
    await holder.leases.runWithLease('job', async () => {
      await expireLeases()
      await Bun.sleep(200)
    })
    expect(holder.lost).toEqual(['job'])
  })

  test('reports the loss before the stored expiry when PostgreSQL stops answering', async () => {
    let answering = true
    const lost: number[] = []
    const startedAt = performance.now()
    const leases = new WorkerLeases({
      ...database,
      query: (text, params) => answering ? database.query(text, params) : new Promise(() => undefined),
    }, { holder: 'a', ttlMilliseconds: 300, onLost: () => lost.push(performance.now() - startedAt) })
    const work = deferred()
    void leases.runWithLease('job', async () => { answering = false; await work.promise })
    await Bun.sleep(400)
    expect(lost).toHaveLength(1)
    expect(lost[0]).toBeLessThan(300)
  })
})

describe('schedule runner', () => {
  /** Creates a runner for one simulated process. */
  function runner(holder: string, schedules: readonly WorkerSchedule[], timeouts: string[] = []) {
    return new ScheduleRunner({
      database, schedules, leases: worker(holder).leases, log: silent, onTimeout: (name) => timeouts.push(name),
    })
  }

  test('two processes run each interval of each job once', async () => {
    const runs: string[] = []
    const schedules = ['x', 'y', 'z'].map((name): WorkerSchedule => ({
      // A week keeps the interval from changing while the test runs.
      name, everyMinutes: 10_080, timeoutMilliseconds: 1_000,
      run: async (at) => { runs.push(`${name}@${at.getTime()}`); await Bun.sleep(5) },
    }))
    const processes = [runner('a', schedules), runner('b', schedules)]
    for (let round = 0; round < 5; round += 1) {
      await Promise.all(processes.map((process) => process.tick()))
      await Promise.all(processes.map((process) => process.drain()))
    }
    expect(runs.map((run) => run.split('@')[0]).sort()).toEqual(['x', 'y', 'z'])
    expect(Number(runs[0]?.split('@')[1]) % (10_080 * 60_000)).toBe(0)
  })

  test('runs again in the next interval, also after a recorded failure', async () => {
    let runs = 0
    const process = runner('a', [{
      name: 'x', everyMinutes: 1, timeoutMilliseconds: 1_000, run: async () => { runs += 1; throw new Error('down') },
    }])
    await process.tick()
    await process.drain()
    const [row] = await database.query('select error from mukuroji_worker_schedule_runs', [])
    expect(row).toEqual({ error: 'Error: down' })
    await database.query('update mukuroji_worker_schedule_runs set slot = slot - 1', [])
    await process.tick()
    await process.drain()
    expect(runs).toBe(2)
  })

  test('an interval whose process died is run by the next lease holder', async () => {
    const died = deferred()
    const started = deferred()
    const schedule = (run: () => Promise<unknown>): WorkerSchedule[] => [{ name: 'x', everyMinutes: 10_080, timeoutMilliseconds: 60_000, run }]
    const dead = runner('dead', schedule(async () => { started.resolve(); await died.promise }))
    await dead.tick()
    await started.promise
    let runs = 0
    const next = runner('next', schedule(async () => { runs += 1 }))
    await next.tick()
    await next.drain()
    expect(runs).toBe(0)
    await expireLeases()
    await next.tick()
    await next.drain()
    expect(runs).toBe(1)
    died.resolve()
    await dead.drain()
  })

  test('records a job that ran too long and stops the process', async () => {
    const timeouts: string[] = []
    const process = runner('a', [{
      name: 'x', everyMinutes: 10_080, timeoutMilliseconds: 10, run: () => new Promise(() => undefined),
    }], timeouts)
    await process.tick()
    await process.drain()
    expect(timeouts).toEqual(['x'])
    const [row] = await database.query('select error from mukuroji_worker_schedule_runs', [])
    expect(String(row?.error)).toStartWith('WorkerTimeoutError')
  })

  test('stops the process after a job that ran too long, even when its result cannot be stored', async () => {
    const timeouts: string[] = []
    const process = runner('a', [{
      name: 'x', everyMinutes: 10_080, timeoutMilliseconds: 200,
      run: async () => {
        await database.query('drop table mukuroji_worker_schedule_runs', [])
        await new Promise(() => undefined)
      },
    }], timeouts)
    await process.tick()
    await process.drain()
    expect(timeouts).toEqual(['x'])
  })
})

/** In-memory stream whose shards can be closed. */
class MemoryStream implements StreamSource {
  /** ARN the checkpoints are stored under. */
  readonly arn = 'arn:stream'
  /** Shards in listing order. */
  readonly shards: (StreamShard & { records: DynamoStreamRecord[], closed: boolean })[] = []

  /** Adds a shard holding records with these sequence numbers. */
  add(id: string, sequences: readonly string[], options: { parentId?: string, closed?: boolean } = {}) {
    this.shards.push({
      id, closed: options.closed ?? false, records: sequences.map(record),
      ...(options.parentId ? { parentId: options.parentId } : {}),
    })
  }

  /**
   * Lists the shards added so far.
   *
   * @returns Shards in the order they were added.
   */
  async listShards() {
    return this.shards
  }

  /**
   * Reads the records of a shard after a position.
   *
   * @param shardId - Shard to read.
   * @param after - Sequence number of the last record already read, if any.
   * @param limit - Most records to return.
   * @returns The next records and whether a closed shard ends with them.
   */
  async read(shardId: string, after: string | undefined, limit: number): Promise<StreamPage> {
    const shard = this.shards.find((candidate) => candidate.id === shardId)
    if (!shard) throw new Error('unknown shard')
    const start = after === undefined ? 0 : shard.records.findIndex((entry) => entry.dynamodb?.SequenceNumber === after) + 1
    const records = shard.records.slice(start, start + limit)
    return { records, end: shard.closed && start + limit >= shard.records.length, gap: false }
  }
}

/** Creates a stream record. */
function record(sequence: string): DynamoStreamRecord {
  return { eventID: `event-${sequence}`, dynamodb: { SequenceNumber: sequence, Keys: { id: { S: sequence } } } }
}

/** Lists the sequence numbers of a batch. */
function sequencesOf(event: DynamoStreamEvent): string[] {
  return (event.Records ?? []).map((entry) => entry.dynamodb?.SequenceNumber ?? '')
}

describe('stream consumer', () => {
  /** Runs a consumer until `done` holds, then stops it, also when `done` throws or never holds. */
  async function consume(
    source: StreamSource,
    definition: Partial<StreamConsumerDefinition> & Pick<StreamConsumerDefinition, 'handle'>,
    done: () => boolean | Promise<boolean>,
    holder = 'a',
    stops: string[] = [],
  ) {
    const controller = new AbortController()
    const consumer = new StreamConsumer({
      database, source, log: silent, signal: controller.signal, leases: worker(holder).leases,
      consumer: { name: 'projection', timeoutMilliseconds: 1_000, accepts: () => true, ...definition },
      onTimeout: (name) => stops.push(`timeout ${name}`),
      onStreamRemoved: (name) => stops.push(`removed ${name}`),
      idleMilliseconds: 1, retryMilliseconds: 1, outageMilliseconds: 1,
    })
    const running = consumer.run()
    const deadline = Date.now() + 5_000
    try {
      while (!await done()) {
        if (Date.now() > deadline) throw new Error('The consumer did not finish in time.')
        await Bun.sleep(2)
      }
    } finally {
      // A consumer left running would keep using the tables that the next test recreates.
      controller.abort()
      await running
    }
  }

  /** Reads the stored position of a shard. */
  async function storedPosition(shardId: string) {
    const [row] = await database.query(
      'select sequence_number, finished from mukuroji_worker_stream_checkpoints where shard_id = $1', [shardId],
    )
    return row
  }

  test('delivers a parent shard before its child and resumes after the stored position', async () => {
    const source = new MemoryStream()
    source.add('parent', ['1', '2'], { closed: true })
    source.add('child', ['3'], { parentId: 'parent' })
    const delivered: string[] = []
    const handle = async (event: DynamoStreamEvent) => { delivered.push(...sequencesOf(event)); return { batchItemFailures: [] } }
    await consume(source, { handle }, async () => (await storedPosition('child'))?.sequence_number === '3')
    expect(await storedPosition('parent')).toEqual({ sequence_number: '2', finished: true })
    source.shards[1]?.records.push(record('4'))
    await consume(source, { handle }, async () => (await storedPosition('child'))?.sequence_number === '4', 'b')
    expect(delivered).toEqual(['1', '2', '3', '4'])
  })

  test('two processes deliver every record once', async () => {
    const source = new MemoryStream()
    const sequences = Array.from({ length: 50 }, (_, index) => String(index + 1))
    source.add('shard', sequences)
    const delivered: string[] = []
    const handle = async (event: DynamoStreamEvent) => { delivered.push(...sequencesOf(event)); await Bun.sleep(1); return { batchItemFailures: [] } }
    const done = async () => (await storedPosition('shard'))?.sequence_number === '50'
    await Promise.all([consume(source, { handle }, done, 'a'), consume(source, { handle }, done, 'b')])
    expect(delivered).toEqual(sequences)
  })

  test('keeps the position before a failed record and delivers it again, alone', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1', '2', '3'])
    const batches: string[][] = []
    const handle = async (event: DynamoStreamEvent) => {
      batches.push(sequencesOf(event))
      return { batchItemFailures: batches.length === 1 ? [{ itemIdentifier: '2' }] : [] }
    }
    await consume(source, { handle }, async () => (await storedPosition('shard'))?.sequence_number === '3')
    expect(batches).toEqual([['1', '2', '3'], ['2'], ['3']])
  })

  test('moves a record that keeps failing to the dead letters and goes on', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1', '2', '3'], { closed: true })
    let tries = 0
    const delivered: string[] = []
    const handle = async (event: DynamoStreamEvent) => {
      if (sequencesOf(event).includes('2')) { tries += 1; throw new Error('poison') }
      delivered.push(...sequencesOf(event))
      return { batchItemFailures: [] }
    }
    // The first throw fails the batch at record 1, which then passes alone; record 2 gets four tries.
    await consume(source, { handle }, async () => (await storedPosition('shard'))?.finished === true)
    expect(delivered).toEqual(['1', '3'])
    expect(tries).toBe(1 + 4)
    const letters = await database.query('select consumer, shard_id, sequence_number, event_id, item_keys, error, attempts from mukuroji_worker_dead_letters', [])
    expect(letters).toEqual([{
      consumer: 'projection', shard_id: 'shard', sequence_number: '2', event_id: 'event-2',
      item_keys: { id: { S: '2' } }, error: 'Error: poison', attempts: 4,
    }])
  })

  test('passes over records the consumer does not accept', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1', '2'])
    const delivered: string[] = []
    await consume(source, {
      accepts: (entry) => entry.dynamodb?.SequenceNumber !== '1',
      handle: async (event) => { delivered.push(...sequencesOf(event)); return { batchItemFailures: [] } },
    }, async () => (await storedPosition('shard'))?.sequence_number === '2')
    expect(delivered).toEqual(['2'])
  })

  test('waits without using up tries while runtime control blocks workers', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1'])
    let calls = 0
    await consume(source, {
      handle: async () => {
        calls += 1
        if (calls <= 6) throw new RuntimeControlBlockedError({ mode: 'disabled', status: 'current' })
        return { batchItemFailures: [] }
      },
    }, async () => (await storedPosition('shard'))?.sequence_number === '1')
    expect(await database.query('select 1 from mukuroji_worker_dead_letters', [])).toEqual([])
  })

  test('counts a batch that ran too long as a failed try and stops the process', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1'])
    const stops: string[] = []
    let calls = 0
    await consume(source, {
      timeoutMilliseconds: 10,
      handle: () => {
        calls += 1
        return calls === 1 ? new Promise(() => undefined) : Promise.resolve({ batchItemFailures: [] })
      },
    }, async () => (await storedPosition('shard'))?.sequence_number === '1', 'a', stops)
    expect(stops).toEqual(['timeout projection'])
  })

  test('stops the process after a batch that ran too long, even when the failed try cannot be stored', async () => {
    const source = new MemoryStream()
    source.add('shard', ['1'])
    const stops: string[] = []
    await consume(source, {
      timeoutMilliseconds: 200,
      handle: async () => {
        await database.query('drop table mukuroji_worker_stream_checkpoints', [])
        return await new Promise(() => undefined)
      },
    }, () => stops.length > 0, 'a', stops)
    expect(stops[0]).toBe('timeout projection')
  })

  test('stops the process when the stream was removed', async () => {
    const source = new MemoryStream()
    source.listShards = () => Promise.reject(new StreamRemovedError(source.arn, undefined))
    const stops: string[] = []
    await consume(source, { handle: async () => ({ batchItemFailures: [] }) }, () => stops.length > 0, 'a', stops)
    expect(stops[0]).toBe('removed projection')
  })
})
