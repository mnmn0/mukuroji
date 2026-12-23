import type { EnterpriseIdentitySnapshot } from '@mukuroji/contracts'
import { listEnterpriseProjectManagerKeys } from '../../modules/enterprise-identity'
import type { WeeklyReportTeamRoster } from '../../modules/notifications'

/**
 * Adds to each Project of the rosters the members an Enterprise role makes managers of that
 * Project, so the workload overload check tells them as it tells manager members (ADR 0135).
 *
 * Only management assignments scoped to the Project itself count, and only while the member's direct
 * roles, combined, also grant `work-items.read` on the Project: delivery and the Inbox show a member's
 * load only to readers of the Work Items of a Project the member writes in, so a manager without it
 * would be chosen and then dropped. A
 * Team-wide Enterprise manager is still left out, as the workload guide says, and a role given to a
 * directory group is left out because group membership is known only from the member's sign-in,
 * which the background job does not have.
 *
 * @param rosters - Each Team's active Projects with their writers and manager members.
 * @param snapshot - Enterprise state of the Workspace.
 * @returns The rosters with the Project-scoped Enterprise managers added, without duplicates.
 */
export function addEnterpriseProjectManagers(
  rosters: readonly WeeklyReportTeamRoster[],
  snapshot: Pick<EnterpriseIdentitySnapshot, 'customRoles' | 'roleAssignments'>,
): WeeklyReportTeamRoster[] {
  return rosters.map((roster) => ({
    ...roster,
    projects: roster.projects.map((project) => ({
      ...project,
      managerMemberKeys: [...new Set([
        ...project.managerMemberKeys,
        ...listEnterpriseProjectManagerKeys(snapshot, roster.teamId, project.projectId, {
          projectScopeOnly: true,
          alsoRequired: ['work-items.read'],
        })
          .map((key) => key.trim().toLowerCase()),
      ])].sort(),
    })),
  }))
}
