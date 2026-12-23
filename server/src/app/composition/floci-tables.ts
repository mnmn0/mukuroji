import { createDynamoDbClient } from '../../infrastructure/aws/dynamodb-client'
import { ensureLocalAuditEventsTable } from '../../modules/audit'
import { ensureLocalAutomationTable } from '../../modules/automation'
import { DynamoDbCustomerClient } from '../../modules/customers'
import { ensureLocalPlanningTable } from '../../modules/planning/planning'
import { createProductionWorkItemDependencies } from './api-dependencies'

/** Tables of the Floci emulator that the server defines instead of the CDK table list. */
export interface FlociTablesInput {
  /** AuditEvents table name. */
  readonly auditEventsTableName: string
  /** Automation table name. */
  readonly automationTableName: string
  /** Planning table name. */
  readonly planningTableName: string
  /** Workspace used by the reads that create a table on first use. */
  readonly workspaceId: string
}

/**
 * Creates the tables that Floci's own setup does not create.
 *
 * Each client creates its table on first use in a local runtime. Doing it once here keeps API and
 * worker pods from creating the same table together, and keeps the worker from handling audit
 * records before the tables it reads exist. The reads change no data.
 *
 * @param input - Table names and Workspace.
 */
export async function ensureFlociTables(input: FlociTablesInput): Promise<void> {
  const { workspaceId } = input
  const dynamoDb = createDynamoDbClient()
  await ensureLocalAuditEventsTable(input.auditEventsTableName, dynamoDb)
  await ensureLocalAutomationTable(input.automationTableName, dynamoDb)
  await ensureLocalPlanningTable(input.planningTableName, dynamoDb)
  const dependencies = createProductionWorkItemDependencies()
  const initializer = 'onprem-init'
  // The Work Item client also creates its event history table.
  await dependencies.teamIssues.listWorkItemKeyPrefixes(workspaceId)
  await dependencies.requestIntake.listForms(workspaceId)
  await dependencies.workItemConfigurations.getWorkspaceConfiguration(workspaceId)
  await dependencies.documents.getAuthorizationRevision(workspaceId)
  await dependencies.focusState.getState({ workspaceId, memberKey: initializer, teamIds: [] })
  await dependencies.fileProofing.findFileById(
    workspaceId,
    { memberKey: initializer, kind: 'service', guest: true, canWrite: false, canManage: false },
    initializer,
  )
  await new DynamoDbCustomerClient().listCustomers(workspaceId)
}
