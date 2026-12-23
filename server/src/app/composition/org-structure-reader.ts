import { DynamoDbProjectDirectoryClient, type ProjectDirectoryClient } from '../../modules/directory'

/** Reads the Workspace OrgUnit structure that notification recipients are expanded with. */
export type OrgStructureReader = Pick<ProjectDirectoryClient, 'getOrgStructure'>

/**
 * Builds the OrgUnit structure reader for the collaboration projection.
 * @param projectDirectoryTableName - Project directory table name, or undefined when the directory is not deployed.
 * @returns The reader, or undefined so the projection skips OrgUnit expansion.
 */
export function createConfiguredOrgStructureReader(
  projectDirectoryTableName: string | undefined,
): OrgStructureReader | undefined {
  if (!projectDirectoryTableName) return undefined
  return new DynamoDbProjectDirectoryClient(projectDirectoryTableName)
}
