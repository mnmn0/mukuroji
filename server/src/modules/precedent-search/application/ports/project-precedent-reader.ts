import type { ProjectCharterState, ProjectRetrospective, WorkItemScheduleCalendarPolicy } from '@mukuroji/contracts'
import type {
  ProcedureDecisionSource,
  ProcedureLinkSource,
  ProcedureMemberSource,
  ProcedureStumbleSource,
  ProcedureUpdateSource,
  ProcedureWorkItemSource,
} from '../build-project-procedure'

/** The Project a procedure is read for, after the caller was authorized to read it. */
export type PrecedentProject = {
  /** Project name. */
  name: string
  /** Lifecycle state in the directory listing. */
  lifecycleState?: string
}

/** A decision of the Project, with whether it was withdrawn. */
export type PrecedentDecisionEntry = ProcedureDecisionSource & {
  /** Whether the decision was withdrawn; a withdrawn decision is not part of the procedure. */
  withdrawn: boolean
}

/** A readable Work Item of the Project, with what its links are read by. */
export type PrecedentProcedureWorkItem = ProcedureWorkItemSource & {
  /** When the Work Item was created, as an ISO timestamp. */
  createdAt: string
  /** Calendar the Work Item's schedule counted working days with. */
  calendarPolicy?: WorkItemScheduleCalendarPolicy
}

/** A part of the Project's records, and whether some of it was left out. */
/** The Project's Work Items as one read of them gave them. */
export type PrecedentWorkItemsRead = PartialRead<readonly PrecedentProcedureWorkItem[]> & {
  /**
   * Whether the Team's WBS could be read only with the extra Work Items the reader was allowed
   * past the usual hierarchy limit.
   */
  beyondHierarchyLimit?: boolean
}

export type PartialRead<T> = {
  /** What was read. */
  value: T
  /** Whether the read was over a limit and some records were left out. */
  incomplete: boolean
}

/**
 * Reads one Project's records for its procedure, bound to one caller, Team, and Project. Every
 * read is limited to what that caller may see; {@link ProjectPrecedentReader.requireProject} is
 * the authorization check and runs first.
 */
export interface ProjectPrecedentReader {
  /**
   * Authorizes the caller to read the Project.
   *
   * @returns The Project.
   * @throws When the Team is hidden (403) or the Project is missing or hidden (404).
   */
  requireProject(): Promise<PrecedentProject>
  /**
   * Reads the Project's charter.
   *
   * @returns The charter state.
   */
  readCharter(): Promise<ProjectCharterState>
  /**
   * Reads the Project's retrospective (ADR 0130).
   *
   * @returns The retrospective, or undefined when none was saved.
   */
  readRetrospective(): Promise<ProjectRetrospective | undefined>
  /**
   * Lists the Project's decisions.
   *
   * @returns Decisions, withdrawn ones included.
   */
  listDecisions(): Promise<readonly PrecedentDecisionEntry[]>
  /**
   * Lists the Project's risks, issues, and change requests.
   *
   * @returns Log entries.
   */
  listStumbles(): Promise<readonly ProcedureStumbleSource[]>
  /**
   * Reads the Project's latest status updates the caller can see.
   *
   * @param limit - Most updates read, newest first.
   * @returns Updates, incomplete when older ones were left out or could not be read.
   */
  readUpdates(limit: number): Promise<PartialRead<readonly ProcedureUpdateSource[]>>
  /**
   * Reads the Project's readable Work Items in WBS order.
   *
   * @returns Work Items, incomplete when the WBS or the Work Items were over the read limit.
   */
  readWorkItems(): Promise<PrecedentWorkItemsRead>
  /**
   * Reads the current links of the given Work Items.
   *
   * @param workItems - Work Items whose links are read.
   * @returns Links by Work Item ID.
   */
  readLinks(workItems: readonly PrecedentProcedureWorkItem[]): Promise<ReadonlyMap<string, readonly ProcedureLinkSource[]>>
  /**
   * Reads the Workspace's members, deactivated ones included.
   *
   * @returns Members by lower-cased member key.
   */
  readMembers(): Promise<ReadonlyMap<string, ProcedureMemberSource>>
}
