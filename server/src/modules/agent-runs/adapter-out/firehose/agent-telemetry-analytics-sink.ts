import { PutRecordBatchCommand } from '@aws-sdk/client-firehose'
import {
  agentAnalyticsMemberKey,
  batchAgentAnalyticsRecords,
  packAgentAnalyticsRecords,
  type AgentAnalyticsEventRow,
  type AgentAnalyticsRunRow,
  type AgentAnalyticsWorkItemRow,
} from '../../domain/agent-telemetry-analytics'

/** Writes analytics rows to the S3 analytics store (ADR 0118). */
export interface AgentTelemetryAnalyticsSink {
  /** Whether the deployment has the analytics store; a disabled sink drops every row. */
  readonly enabled: boolean
  /**
   * Builds the pseudonym of a member.
   * @param workspaceId - Workspace ID.
   * @param memberKey - Member key.
   * @returns Pseudonym that the analytics rows carry instead of the member key, or undefined when
   *   the runtime has no pseudonym key, in which case rows that name a member are not written.
   */
  memberPseudonym(workspaceId: string, memberKey: string): string | undefined
  /**
   * Writes telemetry event rows.
   * @param rows - Event rows.
   * @param signal - Stops the write, including a request in flight, when aborted.
   */
  putEvents(rows: readonly AgentAnalyticsEventRow[], signal?: AbortSignal): Promise<void>
  /**
   * Writes run rows.
   * @param rows - Run rows.
   * @param signal - Stops the write, including a request in flight, when aborted.
   */
  putRuns(rows: readonly AgentAnalyticsRunRow[], signal?: AbortSignal): Promise<void>
  /**
   * Writes Work Item rows.
   * @param rows - Work Item rows.
   * @param signal - Stops the write, including a request in flight, when aborted.
   */
  putWorkItems(rows: readonly AgentAnalyticsWorkItemRow[], signal?: AbortSignal): Promise<void>
}

/** Firehose delivery stream of each analytics table. */
export type AgentTelemetryAnalyticsStreams = {
  /** Stream of the `agent_events` table. */
  events: string
  /** Stream of the `agent_runs` table. */
  runs: string
  /** Stream of the `agent_work_items` table. */
  workItems: string
}

/** Firehose client operations the sink uses. */
export type AgentTelemetryAnalyticsFirehoseClient = {
  /** Sends one batch; an aborted signal stops the request. */
  send(command: PutRecordBatchCommand, options?: { abortSignal?: AbortSignal }): Promise<{
    /** Records Firehose did not accept. */
    FailedPutCount?: number
    /** Per-record results in request order. */
    RequestResponses?: { ErrorCode?: string }[]
  }>
}

/** Times a batch's refused records are sent again before the write fails. */
const resendAttempts = 2

/** Error raised when Firehose kept refusing records. */
export class AgentTelemetryAnalyticsWriteError extends Error {
  /**
   * Creates the error.
   * @param refused - Records still refused.
   */
  constructor(refused: number) {
    super(`Firehose refused ${refused} analytics records.`)
    this.name = 'AgentTelemetryAnalyticsWriteError'
  }
}

/** Sink that writes rows to Amazon Data Firehose, one stream per table. */
export class FirehoseAgentTelemetryAnalyticsSink implements AgentTelemetryAnalyticsSink {
  /** @inheritdoc */
  readonly enabled = true
  /** Firehose client. */
  readonly #client: AgentTelemetryAnalyticsFirehoseClient
  /** Stream names. */
  readonly #streams: AgentTelemetryAnalyticsStreams
  /** Workspace audit pseudonym key, when the runtime has it. */
  readonly #pseudonymKey: string | undefined

  /**
   * Creates the sink.
   * @param client - Firehose client.
   * @param streams - Stream names.
   * @param pseudonymKey - Workspace audit pseudonym key (64 hexadecimal characters), when the runtime has it.
   */
  constructor(client: AgentTelemetryAnalyticsFirehoseClient, streams: AgentTelemetryAnalyticsStreams, pseudonymKey: string | undefined) {
    this.#client = client
    this.#streams = streams
    this.#pseudonymKey = pseudonymKey
  }

  /** @inheritdoc */
  memberPseudonym(workspaceId: string, memberKey: string): string | undefined {
    return this.#pseudonymKey === undefined ? undefined : agentAnalyticsMemberKey(this.#pseudonymKey, workspaceId, memberKey)
  }

  /** @inheritdoc */
  async putEvents(rows: readonly AgentAnalyticsEventRow[], signal?: AbortSignal): Promise<void> {
    await this.#put(this.#streams.events, rows, signal)
  }

  /** @inheritdoc */
  async putRuns(rows: readonly AgentAnalyticsRunRow[], signal?: AbortSignal): Promise<void> {
    await this.#put(this.#streams.runs, rows, signal)
  }

  /** @inheritdoc */
  async putWorkItems(rows: readonly AgentAnalyticsWorkItemRow[], signal?: AbortSignal): Promise<void> {
    await this.#put(this.#streams.workItems, rows, signal)
  }

  /**
   * Packs rows into records and sends them, sending refused records again.
   * @param stream - Delivery stream name.
   * @param rows - Rows to send.
   * @param signal - Stops the write before the next request and aborts a request in flight.
   */
  async #put(stream: string, rows: readonly object[], signal: AbortSignal | undefined): Promise<void> {
    for (const batch of batchAgentAnalyticsRecords(packAgentAnalyticsRecords(rows))) {
      let pending = batch
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        // A stopped write sends nothing later, so a frozen runtime cannot deliver it after closure.
        signal?.throwIfAborted()
        const result = await this.#client.send(new PutRecordBatchCommand({
          DeliveryStreamName: stream,
          Records: pending.map((Data) => ({ Data })),
        }), signal === undefined ? undefined : { abortSignal: signal })
        if ((result.FailedPutCount ?? 0) === 0) break
        const responses = result.RequestResponses ?? []
        const refused = pending.filter((_, index) => responses[index]?.ErrorCode !== undefined)
        // Without per-record results every record is sent again; Athena removes duplicates by ID.
        pending = refused.length === 0 ? pending : refused
        if (attempt === resendAttempts) throw new AgentTelemetryAnalyticsWriteError(pending.length)
      }
    }
  }
}

/** Sink of a deployment without the analytics store. */
export const disabledAgentTelemetryAnalyticsSink: AgentTelemetryAnalyticsSink = Object.freeze({
  enabled: false,
  /** Returns no pseudonym; no row is written. */
  memberPseudonym: () => undefined,
  /** Drops the rows. */
  async putEvents() {},
  /** Drops the rows. */
  async putRuns() {},
  /** Drops the rows. */
  async putWorkItems() {},
})
