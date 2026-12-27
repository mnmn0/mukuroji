import { DescribeTableCommand } from '@aws-sdk/client-dynamodb'
import { DynamoDBStreamsClient } from '@aws-sdk/client-dynamodb-streams'
import { createAwsSdkClient } from '../../infrastructure/aws/aws-sdk-client'
import { createDynamoDbClient } from '../../infrastructure/aws/dynamodb-client'
import type { BatchResponse, DynamoStreamRecord } from '../../infrastructure/aws/dynamodb-stream'
import { createSqsClient } from '../../infrastructure/aws/sqs-client'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { isSoftwareFactoryDeployed } from '../../infrastructure/config/software-factory'
import { prepareOnpremPlatform, requireChangeStream } from '../../infrastructure/onprem/onprem-platform'
import { DynamoDbStreamSource } from '../../infrastructure/onprem/worker/dynamodb-stream-source'
import { consumeQueue, type QueueEvent } from '../../infrastructure/onprem/worker/queue-consumer'
import { ScheduleRunner, type WorkerSchedule } from '../../infrastructure/onprem/worker/schedule-runner'
import { pause, StreamConsumer, type StreamConsumerDefinition } from '../../infrastructure/onprem/worker/stream-consumer'
import { WorkerLeases } from '../../infrastructure/onprem/worker/worker-lease'
import { createWorkerLog, describeWorkerError } from '../../infrastructure/onprem/worker/worker-log'
import { assertWorkerSchema, workerSchemaVersion } from '../../infrastructure/onprem/worker/worker-schema'
import { runtimeControlAllowsExecution, type RuntimeControlWorkerSurface } from '../../infrastructure/runtime/runtime-control'
import { createProductionRuntimeControlProvider } from './runtime-control'
import { getSafeRuntimeControlSnapshot } from './runtime-control-safety'
import { createScheduledJobsDispatcher, type ScheduledJob } from './scheduled-jobs'

/** Lifetime of a lease without a renewal, so also the longest wait after a worker is killed. */
const LEASE_MILLISECONDS = 30_000

/** Longest run of one periodic job, the timeout of the AWS scheduled-jobs Lambda. */
const SCHEDULE_TIMEOUT_MILLISECONDS = 15 * 60_000

/** Pause between two checks for due periodic jobs. */
const SCHEDULE_CHECK_MILLISECONDS = 5_000

/** Longest time one Work Item import message may take, the timeout of the AWS Lambda. */
export const WORK_ITEM_IMPORT_TIMEOUT_SECONDS = 15 * 60

/**
 * How long a Work Item import message stays hidden after a worker received it or last extended it.
 *
 * A worker that finds the import's lease held by another worker deletes the message, and the lease
 * lasts 20 minutes after the import's last step. So the message of a worker that died must come back
 * only after that lease has run out, or the import would stay unfinished. The handler may record
 * steps until its time limit, so the time set at the receive alone has to outlast the limit plus the
 * lease: the extensions may all fail while the import still moves on. The AWS queue hides its
 * messages for 90 minutes for the same reason.
 */
export const WORK_ITEM_IMPORT_VISIBILITY_SECONDS = 40 * 60

/** Audit entity type of runtime-control switch events, which AWS filters out of the same consumers. */
const RUNTIME_CONTROL_AUDIT_ENTITY_TYPE = 'runtime-control'

/** One SQS queue the worker consumes. */
interface WorkerQueue {
  /** Name used in logs, which is also the runtime-control surface of the handler. */
  readonly name: Extract<RuntimeControlWorkerSurface, 'work-item-import' | 'webhook-delivery' | 'connector-sync'>
  /** Environment variable that holds the queue URL. */
  readonly urlVariable: string
  /** Longest time one message may take, the timeout of the AWS Lambda. */
  readonly timeoutMilliseconds: number
  /** How long a received message stays hidden, when the consumer's default is too short for the queue. */
  readonly visibilitySeconds?: number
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

/** Application handlers the worker runs, the same ones the AWS Lambdas export. */
export interface OnpremWorkerHandlers {
  /** Returns the periodic jobs of this deployment, given whether the Software factory is deployed. */
  readonly scheduledJobs: (softwareFactoryDeployed: boolean) => readonly ScheduledJob[]
  /** Schedules the Connector synchronizations that are due. */
  readonly pollConnectors: () => Promise<unknown>
  /** Imports Work Items named by queue messages. */
  readonly importWorkItems: WorkerQueue['handle']
  /** Sends the Webhook deliveries named by queue messages. */
  readonly deliverWebhooks: WorkerQueue['handle']
  /** Runs the Connector synchronizations named by queue messages. */
  readonly syncConnectors: WorkerQueue['handle']
  /** Projects audit events into notifications and the other read models. */
  readonly projectAudit: StreamConsumerDefinition['handle']
  /** Runs the Automation rules that audit events match. */
  readonly runAutomations: StreamConsumerDefinition['handle']
}

/**
 * Runs the periodic jobs, the queue consumers, and the audit stream consumers that AWS runs as
 * Lambdas, until the process is told to stop.
 *
 * The platform is prepared before the handlers are loaded, because loading them creates AWS SDK
 * clients. Work that cannot be cancelled ends the process with exit code 1.
 *
 * @param environment - Mutable process environment.
 * @param loadHandlers - Imports the application handlers.
 */
export async function runOnpremWorker(
  environment: Record<string, string | undefined>,
  loadHandlers: () => Promise<OnpremWorkerHandlers>,
): Promise<void> {
  const { database, dynamoDbBackend } = prepareOnpremPlatform(environment)
  requireChangeStream(dynamoDbBackend)
  await assertWorkerSchema(database)

  const holder = `${environment.HOSTNAME ?? 'worker'}/${crypto.randomUUID().slice(0, 8)}`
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

  const handlers = await loadHandlers()

  const schedules: readonly WorkerSchedule[] = [
    // Without a key for calendar credentials no calendar can be connected, and this job only fails.
    ...handlers.scheduledJobs(isSoftwareFactoryDeployed())
      .filter((job) => job.name !== 'calendar-time-off-refresh' || environment.CALENDAR_CREDENTIAL_KMS_KEY_ID),
    // AWS polls connectors from its own rule and Lambda, with the default two retries.
    { name: 'connector-poll', everyMinutes: 5, attempts: 3, run: () => handlers.pollConnectors() },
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
    {
      name: 'work-item-import', urlVariable: 'WORK_ITEM_IMPORT_QUEUE_URL',
      timeoutMilliseconds: WORK_ITEM_IMPORT_TIMEOUT_SECONDS * 1_000,
      visibilitySeconds: WORK_ITEM_IMPORT_VISIBILITY_SECONDS, handle: handlers.importWorkItems,
    },
    { name: 'webhook-delivery', urlVariable: 'WEBHOOK_DELIVERY_QUEUE_URL', timeoutMilliseconds: 60_000, handle: handlers.deliverWebhooks },
    { name: 'connector-sync', urlVariable: 'CONNECTOR_SYNC_QUEUE_URL', timeoutMilliseconds: 5 * 60_000, handle: handlers.syncConnectors },
  ]

  const streamConsumers: readonly StreamConsumerDefinition[] = [
    { name: 'audit-projection', timeoutMilliseconds: 60_000, accepts: acceptsAuditRecord, handle: handlers.projectAudit },
    { name: 'automation-event', timeoutMilliseconds: 2 * 60_000, accepts: acceptsAuditRecord, handle: handlers.runAutomations },
  ]

  /**
   * Reads a variable the worker cannot run without.
   *
   * @param name - Variable name.
   * @returns The value.
   */
  function requireEnvironment(name: string): string {
    const value = environment[name]?.trim()
    if (!value) throw new Error(`${name} is required by the onprem worker.`)
    return value
  }

  const stopping = new AbortController()

  /**
   * Consumes one queue until the worker stops. Every worker process consumes every queue, because SQS
   * gives a message to one consumer at a time.
   *
   * @param queue - Queue to consume.
   */
  async function consume(queue: WorkerQueue): Promise<void> {
    const runtimeControl = createProductionRuntimeControlProvider(queue.name)
    await consumeQueue({
      client: sqs,
      name: queue.name,
      queueUrl: requireEnvironment(queue.urlVariable),
      timeoutMilliseconds: queue.timeoutMilliseconds,
      visibilitySeconds: queue.visibilitySeconds,
      handle: queue.handle,
      isAllowed: async () => runtimeControlAllowsExecution(await getSafeRuntimeControlSnapshot(runtimeControl)),
      log,
      signal: stopping.signal,
      onTimeout: (name) => stopNow('worker.queue.timeout', name),
    })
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
  // The schema version tells an operator whether this release survives a migration that ends support for older ones.
  log('info', 'worker.started', {
    schedules: schedules.length, queues: queues.length, streams: streamConsumers.length, schemaVersion: workerSchemaVersion,
  })
  await Promise.all([
    runSchedules(),
    ...queues.map(consume),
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
}
