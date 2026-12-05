import {
  CalendarTimeOffRefresher,
  DynamoDbMemberTimeOffRepository,
  MemberTimeOffService,
  GoogleCalendarTimeOffReader,
  MicrosoftGraphOutlookCalendarReader,
  SecretsManagerOutlookCalendarConfigSource,
  type CalendarTimeOffRefreshResult,
  type GoogleCalendarConfigSource,
  type OutlookCalendarConfigSource,
} from '../../modules/capacity-planning'
import { createGoogleCalendarPorts } from './google-calendar-ports'
import { DynamoDbWorkspaceAccessClient } from '../../modules/workspace-access/workspace-access'
import { DynamoDbTenantAdministrationClient, TenantAdministrationError } from '../../modules/tenant-administration'
import { createDynamoDbClient, createDynamoDbDocumentClient } from '../../infrastructure/aws/dynamodb-client'
import { createSecretsManagerClient } from '../../infrastructure/aws/secrets-manager-client'

/** Ports of one scheduled calendar read. */
export type CalendarTimeOffRefreshRunPorts = {
  /** Source of the organization's Outlook app registration. */
  outlookConfig: OutlookCalendarConfigSource
  /** Source of the Google OAuth client members connect through. */
  googleConfig: GoogleCalendarConfigSource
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
  /** Reports whether the Workspace is active; a closing or closed Workspace is not read. */
  isWorkspaceActive(workspaceId: string): Promise<boolean>
  /** Milliseconds one run may read for, within the scheduled-jobs Lambda timeout. */
  budgetMs: number
  /** Clock. */
  now: () => Date
}

/**
 * Creates the scheduled read of the organization's calendars.
 *
 * Only the Workspaces named by the Outlook app registration and the Google OAuth client are read,
 * only while they are active (checked before each member, so a closure stops the run), and only
 * their active members, stalest first until the budget runs out. Each Workspace gets an equal
 * share of the budget that is left, so a large Workspace cannot use it all and leave another
 * unread; time a Workspace does not use goes to the ones after it. The run fails when every read
 * failed, so a broken registration reaches the DLQ alarm.
 *
 * @param ports - Registrations, members, refresher, and clock.
 * @returns A run that reports how many calendars were read.
 */
export function createCalendarTimeOffRefreshRun(ports: CalendarTimeOffRefreshRunPorts): () => Promise<CalendarTimeOffRefreshResult> {
  return async () => {
    const [outlook, google] = await Promise.all([ports.outlookConfig.read(), ports.googleConfig.read()])
    const workspaceIds = [...new Set([outlook?.workspaceId, google?.workspaceId].filter((id) => id !== undefined))]
    const now = ports.now().getTime()
    const deadline = now + ports.budgetMs
    const result = { read: 0, failed: 0, deferred: 0 }
    for (const [index, workspaceId] of workspaceIds.entries()) {
      if (!await ports.isWorkspaceActive(workspaceId)) continue
      const started = ports.now().getTime()
      // Whole milliseconds: the deadline becomes an AbortSignal timeout, which refuses fractions.
      const workspaceDeadline = started + Math.floor(Math.max(0, deadline - started) / (workspaceIds.length - index))
      const members = (await ports.listMembers(workspaceId)).filter((member) =>
        member.status === 'active' && !(member.accessExpiresAt && Date.parse(member.accessExpiresAt) <= now))
      const read = await ports.refresher.refreshMembers(
        workspaceId,
        members.map((member) => ({ memberId: member.memberKey, email: member.email })),
        { deadline: workspaceDeadline, canContinue: async () => await ports.isWorkspaceActive(workspaceId) },
      )
      result.read += read.read
      result.failed += read.failed
      result.deferred += read.deferred
    }
    if (result.failed > 0 || result.deferred > 0) {
      console.warn(JSON.stringify({ message: 'Some calendar time-off reads failed or were left for the next run.', ...result }))
    }
    // When nothing could be read, the registration itself is broken (an expired secret or revoked
    // consent), so the run fails and reaches the scheduled-jobs DLQ alarm. A few failing mailboxes
    // stay visible on the members' connections and in the log above.
    if (result.read === 0 && result.failed > 0) {
      throw new Error(`Every calendar time-off read failed (${result.failed}).`)
    }
    return { read: result.read, failed: result.failed }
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
  const tenantAdministrationTableName = environment.TENANT_ADMINISTRATION_TABLE_NAME?.trim()
  if (!tenantAdministrationTableName) throw new Error('TENANT_ADMINISTRATION_TABLE_NAME is required.')
  const documentClient = createDynamoDbDocumentClient(createDynamoDbClient())
  const outlookConfig = new SecretsManagerOutlookCalendarConfigSource(createSecretsManagerClient())
  const timeOff = new MemberTimeOffService(new DynamoDbMemberTimeOffRepository(capacityPlanningTableName, documentClient))
  // Read-only: the run lists members for their mail addresses.
  const workspaceAccess = new DynamoDbWorkspaceAccessClient(workspaceAccessTableName, documentClient)
  // Read-only: the run reads the tenant state to stop for a closing or closed Workspace.
  const tenantAdministration = new DynamoDbTenantAdministrationClient(tenantAdministrationTableName, documentClient)
  const google = createGoogleCalendarPorts(capacityPlanningTableName, documentClient, environment, true)
  return createCalendarTimeOffRefreshRun({
    outlookConfig,
    googleConfig: google.config,
    listMembers: async (workspaceId) => await workspaceAccess.listMembers(workspaceId),
    refresher: new CalendarTimeOffRefresher([new MicrosoftGraphOutlookCalendarReader(outlookConfig), new GoogleCalendarTimeOffReader(google)], timeOff),
    isWorkspaceActive: async (workspaceId) => {
      try {
        await tenantAdministration.assertActive(workspaceId)
        return true
      } catch (error) {
        if (error instanceof TenantAdministrationError && (error.code === 'TenantClosing' || error.code === 'TenantClosed')) return false
        throw error
      }
    },
    // The scheduled-jobs Lambda stops after 15 minutes; 12 leaves time for the last write.
    budgetMs: 12 * 60_000,
    now: () => new Date(),
  })
}
