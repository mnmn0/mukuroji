import { DescribeTableCommand } from '@aws-sdk/client-dynamodb'
import { DynamoDBStreamsClient } from '@aws-sdk/client-dynamodb-streams'
import { createScheduledJobsDispatcher } from '../app/composition/scheduled-jobs'
import { createAwsSdkClient } from '../infrastructure/aws/aws-sdk-client'
import { createDynamoDbClient } from '../infrastructure/aws/dynamodb-client'
import type { DynamoStreamRecord } from '../infrastructure/aws/dynamodb-stream'
import { createSqsClient } from '../infrastructure/aws/sqs-client'
import { loadServerConfig } from '../infrastructure/config/server-config'
import { isSoftwareFactoryDeployed } from '../infrastructure/config/software-factory'
import { prepareOnpremPlatform } from '../infrastructure/onprem/onprem-platform'
import { DynamoDbStreamSource } from '../infrastructure/onprem/worker/dynamodb-stream-source'
import { pollQueue, type QueueEvent } from '../infrastructure/onprem/worker/queue-consumer'
import { ScheduleRunner, type WorkerSchedule } from '../infrastructure/onprem/worker/schedule-runner'
import { pause, StreamConsumer, type StreamConsumerDefinition } from '../infrastructure/onprem/worker/stream-consumer'
import { WorkerLeases } from '../infrastructure/onprem/worker/worker-lease'
import { createWorkerLog, describeWorkerError } from '../infrastructure/onprem/worker/worker-log'
import { assertWorkerSchema } from '../infrastructure/onprem/worker/worker-schema'
import { withWorkTimeout, WorkerTimeoutError } from '../infrastructure/onprem/worker/work-timeout'
import type { BatchResponse } from '../infrastructure/aws/dynamodb-stream'

/** Lifetime of a lease without a renewal, so also the longest wait after a worker is killed. */
const LEASE_MILLISECONDS = 30_000

/** Longest run of one periodic job, the timeout of the AWS scheduled-jobs Lambda. */
const SCHEDULE_TIMEOUT_MILLISECONDS = 15 * 60_000

/** Pause between two checks for due periodic jobs. */
const SCHEDULE_CHECK_MILLISECONDS = 5_000

/** Pause after a queue could not be polled or a message failed. */
const QUEUE_RETRY_MILLISECONDS = 5_000

/** How long one receive waits for a message. */
const QUEUE_WAIT_SECONDS = 10

/** Audit entity type of runtime-control switch events, which AWS filters out of the same consumers. */
const RUNTIME_CONTROL_AUDIT_ENTITY_TYPE = 'runtime-control'

/** One SQS queue the worker consumes. */
interface WorkerQueue {
  /** Name used in logs. */
  readonly name: string
  /** Environment variable that holds the queue URL. */
  readonly urlVariable: string
  /** Longest time one message may take, the timeout of the AWS Lambda. */
  readonly timeoutMilliseconds: number
  /** Lambda batch handler. */
  readonly handle: (event: QueueEvent) => Promise<BatchResponse>
}

/**
 * Returns whether the audit consumers handle a record, like the AWS event source filter.
 *
 * @param record - AuditEvents stream record.
 * @returns `false` only for runtime-control switch events.
 */
function acceptsAuditRecord(record: DynamoStreamRecord): boolean {
  return record.dynamodb?.NewImage?.entityType?.S !== RUNTIME_CONTROL_AUDIT_ENTITY_TYPE
}

/**
 * Reads a variable the worker cannot run without.
 *
 * @param name - Variable name.
 * @returns The value.
 */
function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required by the onprem worker.`)
  return value
}

// onprem worker entry (Bun). It runs the periodic jobs, the queue consumers, and the audit stream
// consumers that AWS runs as Lambdas. The platform is prepared before the handlers are imported.
const { database, dynamoDbBackend } = prepareOnpremPlatform(process.env)
if (dynamoDbBackend !== 'floci') {
  // Notifications and Automation start from the audit stream, which the compatibility layer lacks
  // until #947. Stopping here is safer than a worker that silently never sends them.
  throw new Error('The onprem worker needs MUKUROJI_ONPREM_DYNAMODB=floci until the compatibility layer has a change stream (#947).')
}
await assertWorkerSchema(database)

const holder = `${process.env.HOSTNAME ?? 'worker'}/${crypto.randomUUID().slice(0, 8)}`
const log = createWorkerLog(holder)

/**
 * Stops the process at once because work that cannot be cancelled must not go on.
 *
 * @param event - Why the process stops.
 * @param name - Lease or queue concerned.
 */
function stopNow(event: string, name: string): never {
  log('error', event, { name })
  process.exit(1)
}

const leases = new WorkerLeases(database, {
  holder,
  ttlMilliseconds: LEASE_MILLISECONDS,
  onLost: (name) => stopNow('worker.lease.lost', name),
})

const [{ scheduledJobs, selectDeployedScheduledJobs }, connectors, imports, webhooks, auditProjection, automationEvents] =
  await Promise.all([
    import('./scheduled-jobs-handler'),
    import('./connector-handler'),
    import('./work-item-import.handler'),
    import('./webhook-handler'),
    import('./audit-projection-handler'),
    import('./automation-event-handler'),
  ])

const schedules: readonly WorkerSchedule[] = [
  // Without a key for calendar credentials no calendar can be connected, and this job only fails.
  ...selectDeployedScheduledJobs(scheduledJobs, isSoftwareFactoryDeployed())
    .filter((job) => job.name !== 'calendar-time-off-refresh' || process.env.CALENDAR_CREDENTIAL_KMS_KEY_ID),
  // AWS polls connectors from its own rule and Lambda, with the default two retries.
  { name: 'connector-poll', everyMinutes: 5, attempts: 3, run: () => connectors.pollHandler({}) },
].map((job) => {
  // The dispatcher adds the job's retries; it runs the job because the time is on its interval.
  const dispatch = createScheduledJobsDispatcher([job])
  return {
    name: job.name,
    everyMinutes: job.everyMinutes,
    timeoutMilliseconds: SCHEDULE_TIMEOUT_MILLISECONDS,
    run: (scheduledAt: Date) => dispatch({ time: scheduledAt.toISOString() }),
  }
})

const queues: readonly WorkerQueue[] = [
  { name: 'work-item-import', urlVariable: 'WORK_ITEM_IMPORT_QUEUE_URL', timeoutMilliseconds: 15 * 60_000, handle: imports.workItemImportHandler },
  { name: 'webhook-delivery', urlVariable: 'WEBHOOK_DELIVERY_QUEUE_URL', timeoutMilliseconds: 60_000, handle: webhooks.deliveryHandler },
  { name: 'connector-sync', urlVariable: 'CONNECTOR_SYNC_QUEUE_URL', timeoutMilliseconds: 5 * 60_000, handle: connectors.queueHandler },
]

const streamConsumers: readonly StreamConsumerDefinition[] = [
  { name: 'audit-projection', timeoutMilliseconds: 60_000, accepts: acceptsAuditRecord, handle: auditProjection.handler },
  { name: 'automation-event', timeoutMilliseconds: 2 * 60_000, accepts: acceptsAuditRecord, handle: automationEvents.handler },
]

const stopping = new AbortController()

/**
 * Consumes one queue until the worker stops. Every worker process consumes every queue, because SQS
 * gives a message to one consumer at a time.
 *
 * @param queue - Queue to consume.
 */
async function consumeQueue(queue: WorkerQueue): Promise<void> {
  const url = requireEnvironment(queue.urlVariable)
  while (!stopping.signal.aborted) {
    try {
      await pollQueue(
        sqs,
        url,
        (event) => withWorkTimeout(queue.timeoutMilliseconds, () => queue.handle(event)),
        QUEUE_WAIT_SECONDS,
      )
    } catch (error) {
      log('error', 'worker.queue.failed', { queue: queue.name, error: describeWorkerError(error) })
      if (error instanceof WorkerTimeoutError) stopNow('worker.queue.timeout', queue.name)
      await pause(QUEUE_RETRY_MILLISECONDS, stopping.signal)
    }
  }
}

/** Starts due periodic jobs until the worker stops, then waits for the ones in progress. */
async function runSchedules(): Promise<void> {
  const runner = new ScheduleRunner({
    database, leases, schedules, log,
    onTimeout: (name) => stopNow('worker.schedule.timeout', name),
  })
  while (!stopping.signal.aborted) {
    await runner.tick().catch((error: unknown) => {
      log('error', 'worker.schedule.check-failed', { error: describeWorkerError(error) })
    })
    await pause(SCHEDULE_CHECK_MILLISECONDS, stopping.signal)
  }
  await runner.drain()
}

const config = loadServerConfig()
const sqs = createSqsClient()
const dynamoDb = createDynamoDbClient(config)
const auditTableName = requireEnvironment('AUDIT_EVENTS_TABLE_NAME')
const { Table: auditTable } = await dynamoDb.send(new DescribeTableCommand({ TableName: auditTableName }))
const auditStreamArn = auditTable?.LatestStreamArn
if (!auditStreamArn) throw new Error('The audit table has no stream.')
const streams = createAwsSdkClient(DynamoDBStreamsClient, {
  region: config.awsRegion,
  ...(config.dynamoDbEndpoint ? { endpoint: config.dynamoDbEndpoint } : {}),
})

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    log('info', 'worker.stopping', { signal })
    stopping.abort()
  })
}

const health = Bun.serve({ port: config.port, fetch: () => new Response('ok\n') })
log('info', 'worker.started', { schedules: schedules.length, queues: queues.length, streams: streamConsumers.length })
await Promise.all([
  runSchedules(),
  ...queues.map(consumeQueue),
  ...streamConsumers.map((consumer) => new StreamConsumer({
    database, leases, consumer, log,
    source: new DynamoDbStreamSource(streams, auditStreamArn),
    signal: stopping.signal,
    onTimeout: (name) => stopNow('worker.stream.timeout', name),
    onStreamRemoved: (name) => stopNow('worker.stream.removed', name),
  }).run()),
])
await health.stop()
await database.close()
log('info', 'worker.stopped')
process.exit(0)
