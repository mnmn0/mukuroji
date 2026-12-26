import type {
  PlanningSnapshot,
  WorkItemDependencyEndpoint,
  WorkItemScheduleDependency,
  WorkItemScheduleDependencyPatch,
} from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import type { CurrentUser } from '../../../auth/api'
import {
  canManagePlanningWorkItemDependencyEndpoint,
  createPlanningAccessSnapshot,
} from '../../../planning/model/permissions'
import { createWorkItemDependencyMutationController } from '../../../planning/mutations/createWorkItemDependencyMutationController'
import { usePlanningSnapshot } from '../../../planning/queries/usePlanningSnapshot'
import type { ProjectDirectoryTeam, ProjectMemberRole } from '../../../projects/api'
import { usePlanningProjectRoles } from '../../../projects/queries/useProjectMembers'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { resolveCurrentUserProjectKey } from '../../../tasks/model/taskRoute'
import type { WorkItemDependencyCreateDraft } from '../../../work-items/model/workItemDependencies'

/** Options of {@link usePlanDependencies}. */
export type UsePlanDependenciesOptions = {
  /** Session bearer token. */
  accessToken?: string
  /** Whether the dependencies may be read. */
  enabled: boolean
  /** Whether the viewer may change the plan at all; without it the dependencies are read-only. */
  editable: boolean
  /** Signed-in user, whose endpoint authority is checked before every change. */
  user?: CurrentUser
  /** Teams of the Workspace with their Projects. */
  teams: readonly ProjectDirectoryTeam[]
  /** Applies the Workspace's session handling to one API request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Translation function. */
  t: (key: MessageKey) => string
}

/** Dependency graph of the plan and the changes the viewer may make to it. */
export type PlanDependencies = {
  /** Planning snapshot that holds the graph, once read. */
  snapshot?: PlanningSnapshot
  /** Whether the first read is still running. */
  isLoading: boolean
  /** Error of the snapshot, if its read failed. */
  error: unknown
  /**
   * Errors of every read here, the viewer's Project roles included, for the page's session
   * handling. Without the roles the dependencies stay readable, and only changing them is held.
   */
  sessionErrors: unknown[]
  /** Reads the snapshot and the roles again. */
  retry: () => void
  /** Tells whether the viewer may change dependencies that touch an endpoint. */
  canManageEndpoint: (endpoint: WorkItemDependencyEndpoint) => boolean
  /** Creates a dependency, when the viewer may change the plan. */
  onCreate?: (input: WorkItemDependencyCreateDraft) => Promise<void>
  /** Deletes a dependency, when the viewer may change the plan. */
  onDelete?: (dependency: WorkItemScheduleDependency) => Promise<void>
  /** Changes a dependency's rule, when the viewer may change the plan. */
  onUpdate?: (dependency: WorkItemScheduleDependency, patch: WorkItemScheduleDependencyPatch) => Promise<void>
}

/** Roles used before the viewer's Project roles are read. */
const emptyProjectRoles: Readonly<Record<string, ProjectMemberRole>> = {}

/**
 * Reads the Work Item dependency graph for the plan and offers the same changes the Work Item
 * list offered: creating, changing, and deleting a dependency, each checked against the
 * viewer's authority over both of its Work Items.
 *
 * @param options - Session, viewer, Teams, and whether the plan may be changed.
 * @returns The graph, its load state, and the changes allowed.
 */
export function usePlanDependencies({
  accessToken,
  enabled,
  editable,
  user,
  teams,
  guardEnterpriseSession,
  t,
}: UsePlanDependenciesOptions): PlanDependencies {
  const planning = usePlanningSnapshot(accessToken, enabled)
  const projectScopes = useMemo(
    () => teams.flatMap((team) => team.projects.map((project) => ({ teamId: team.id, projectId: project.id }))),
    [teams],
  )
  const roles = usePlanningProjectRoles(
    accessToken,
    resolveCurrentUserProjectKey(user),
    projectScopes,
    enabled && Boolean(user),
  )
  const [mutationRequestRunner] = useState(() => createMutationRequestRunner())
  const snapshot = planning.data
  const projectRoles = roles.data?.roles ?? emptyProjectRoles
  const planningAccess = useMemo(
    () => createPlanningAccessSnapshot(teams, projectRoles, snapshot?.viewerTeamGrants),
    [projectRoles, snapshot?.viewerTeamGrants, teams],
  )
  const controller = createWorkItemDependencyMutationController({
    accessToken,
    guardEnterpriseSession,
    mutatePlanning: planning.mutate,
    mutationRequestRunner,
    planningAccess,
    planningSnapshot: snapshot,
    t,
    user,
  })
  const canChange = editable && Boolean(snapshot) && Boolean(accessToken)

  return {
    ...(snapshot ? { snapshot } : {}),
    isLoading: planning.isLoading,
    error: planning.error,
    sessionErrors: [planning.error, roles.error, ...(roles.data?.errors ?? [])],
    retry: () => {
      void planning.mutate()
      void roles.mutate()
    },
    canManageEndpoint: (endpoint) => editable && canManagePlanningWorkItemDependencyEndpoint(
      user,
      endpoint,
      snapshot?.workItems ?? [],
      planningAccess,
    ),
    ...(canChange
      ? { onCreate: controller.create, onDelete: controller.delete, onUpdate: controller.update }
      : {}),
  }
}
