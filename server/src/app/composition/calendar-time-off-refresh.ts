import {
  CalendarTimeOffRefresher,
  DynamoDbMemberTimeOffRepository,
  MemberTimeOffService,
  MicrosoftGraphOutlookCalendarReader,
  SecretsManagerOutlookCalendarConfigSource,
  type CalendarTimeOffRefreshResult,
  type OutlookCalendarConfigSource,
} from '../../modules/capacity-planning'
import { DynamoDbWorkspaceAccessClient } from '../../modules/workspace-access/workspace-access'
import { createDynamoDbClient, createDynamoDbDocumentClient } from '../../infrastructure/aws/dynamodb-client'
import { createSecretsManagerClient } from '../../infrastructure/aws/secrets-manager-client'

/** Ports of one scheduled calendar read. */
export type CalendarTimeOffRefreshRunPorts = {
  /** Source of the organization's Outlook app registration. */
  outlookConfig: OutlookCalendarConfigSource
  /** Lists the members of a Workspace. */
  listMembers(workspaceId: string): Promise<ReadonlyArray<{
    /** Member key. */
    memberKey: string
    /** Mail address. */
    email: string
    /** Access state. */
    status: string
    /** When access ends, in ISO 8601. */
    accessExpiresAt?: string
  }>>
  /** Reads and stores members' calendars. */
  refresher: Pick<CalendarTimeOffRefresher, 'refreshMembers'>
  /** Clock. */
  now: () => Date
}

/**
 * Creates the scheduled read of the organization's calendars.
 *
 * Only the Workspace named by the Outlook app registration is read, and only its active members.
 * The run fails when every read failed, so a broken registration reaches the DLQ alarm.
 *
 * @param ports - Registration, members, refresher, and clock.
 * @returns A run that reports how many calendars were read.
 */
export function createCalendarTimeOffRefreshRun(ports: CalendarTimeOffRefreshRunPorts): () => Promise<CalendarTimeOffRefreshResult> {
  return async () => {
    const config = await ports.outlookConfig.read()
    if (!config) return { read: 0, failed: 0 }
    const now = ports.now().getTime()
    const members = (await ports.listMembers(config.workspaceId)).filter((member) =>
      member.status === 'active' && !(member.accessExpiresAt && Date.parse(member.accessExpiresAt) <= now))
    const result = await ports.refresher.refreshMembers(
      config.workspaceId,
      members.map((member) => ({ memberId: member.memberKey, email: member.email })),
    )
    if (result.failed > 0) console.warn(JSON.stringify({ message: 'Some calendar time-off reads failed.', ...result }))
    // When nothing could be read, the registration itself is broken (an expired secret or revoked
    // consent), so the run fails and reaches the scheduled-jobs DLQ alarm. A few failing mailboxes
    // stay visible on the members' connections and in the log above.
    if (result.read === 0 && result.failed > 0) {
      throw new Error(`Every calendar time-off read failed (${result.failed}).`)
    }
    return result
  }
}

/**
 * Creates the production run of the scheduled calendar read (ADR 0135).
 *
 * @param environment - Process environment with the capacity planning and Workspace access tables.
 * @returns The run.
 */
export function createProductionCalendarTimeOffRefreshRun(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): () => Promise<CalendarTimeOffRefreshResult> {
  const capacityPlanningTableName = environment.CAPACITY_PLANNING_TABLE_NAME?.trim()
  if (!capacityPlanningTableName) throw new Error('CAPACITY_PLANNING_TABLE_NAME is required.')
  const workspaceAccessTableName = environment.WORKSPACE_ACCESS_TABLE_NAME?.trim()
  if (!workspaceAccessTableName) throw new Error('WORKSPACE_ACCESS_TABLE_NAME is required.')
  const documentClient = createDynamoDbDocumentClient(createDynamoDbClient())
  const outlookConfig = new SecretsManagerOutlookCalendarConfigSource(createSecretsManagerClient())
  const timeOff = new MemberTimeOffService(new DynamoDbMemberTimeOffRepository(capacityPlanningTableName, documentClient))
  // Read-only: the run lists members for their mail addresses.
  const workspaceAccess = new DynamoDbWorkspaceAccessClient(workspaceAccessTableName, documentClient)
  return createCalendarTimeOffRefreshRun({
    outlookConfig,
    listMembers: async (workspaceId) => await workspaceAccess.listMembers(workspaceId),
    refresher: new CalendarTimeOffRefresher([new MicrosoftGraphOutlookCalendarReader(outlookConfig)], timeOff),
    now: () => new Date(),
  })
}
