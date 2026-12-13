import type { ProjectCharterState, ProjectRetrospective } from '@mukuroji/contracts'
import type { PrecedentWorkItemSource } from '../rank-precedents'

/** Project as the Workspace directory lists it. */
export type PrecedentProjectEntry = {
  /** Project ID. */
  id: string
  /** Project name, as shown in the results. */
  name: string
  /** The Project's names in the other languages, which a question may use too. */
  otherNames?: readonly string[]
  /** Lifecycle state in the directory listing, which may be stale. */
  lifecycleState?: string
}

/** Team as the Workspace directory lists it. */
export type PrecedentTeamEntry = {
  /** Team ID. */
  id: string
  /** Projects of the Team. */
  projects: readonly PrecedentProjectEntry[]
}

/** Work Items of a Team's closed Projects that the caller may read. */
export type PrecedentWorkItemRead = {
  /**
   * Work Items by Project, with an entry (possibly empty) only for each Project whose Work Items
   * the caller may read; undefined when the Team was over the read limit.
   */
  byProject?: ReadonlyMap<string, readonly PrecedentWorkItemSource[]>
}

/**
 * Reads precedent search needs, bound to one caller. Every read is limited to what that caller may
 * see; {@link PrecedentSearchReader.canReadProject} is the per-Project authorization check.
 */
export interface PrecedentSearchReader {
  /**
   * Lists the Workspace's Teams and their Projects, with each Project's names in every language.
   *
   * @returns Teams in directory order.
   */
  listTeams(): Promise<readonly PrecedentTeamEntry[]>
  /**
   * Checks whether the caller may read a Project's charter.
   *
   * @param teamId - Team that owns the Project.
   * @param projectId - Project ID.
   * @returns Whether the caller may read it; false when it is hidden or gone.
   */
  canReadProject(teamId: string, projectId: string): Promise<boolean>
  /**
   * Reads the current charters and lifecycle states of a Team's Projects.
   *
   * @param teamId - Team ID.
   * @param projectIds - Projects to read.
   * @returns Charter states by Project ID.
   */
  readProjectCharters(teamId: string, projectIds: readonly string[]): Promise<ReadonlyMap<string, ProjectCharterState>>
  /**
   * Lists the saved retrospectives of a Team's Projects (ADR 0130).
   *
   * @param teamId - Team ID.
   * @returns Retrospectives of the Team.
   */
  listRetrospectives(teamId: string): Promise<readonly ProjectRetrospective[]>
  /**
   * Reads the Work Items of a Team's closed Projects that the caller may read.
   *
   * @param teamId - Team ID.
   * @param projectIds - Closed Projects whose charters the caller can read.
   * @returns Work Items by Project, or no map when the Team was over the read limit.
   */
  readWorkItems(teamId: string, projectIds: ReadonlySet<string>): Promise<PrecedentWorkItemRead>
}
