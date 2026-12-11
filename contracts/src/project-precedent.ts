import { PROJECT_CHARTER_TEXT_MAX_LENGTH } from './project-charter'
import type { ProjectRaidEntryKind } from './project-raid-log'
import type { PlanningHealth } from './planning'
import type { ProjectRetrospectiveLessonKind } from './project-retrospective'
import type { WorkflowStatusCategory } from './work-item-configuration'

/** Current schema version of the past Project's procedure (#865, ADR 0136). */
export const PROJECT_PRECEDENT_SCHEMA_VERSION = 1

/** Most Work Items whose links are read for one procedure, so a large Project stays one quick read. */
export const PROJECT_PRECEDENT_MAX_LINK_READS = 200

/**
 * Most Work Items placed in one procedure, in WBS order, so the response stays well under the API
 * response size limit for a large Project; the rest mark the procedure incomplete.
 */
export const PROJECT_PRECEDENT_MAX_WORK_ITEMS = 1000

/**
 * Most links shown in one procedure, in WBS order of their Work Items, so the response stays well
 * under the API response size limit; the rest mark the procedure incomplete.
 */
export const PROJECT_PRECEDENT_MAX_LINKS = 500

/** Most status updates read for one procedure, newest first. */
export const PROJECT_PRECEDENT_MAX_UPDATES = 50

/** A Work Item that was done in a step. */
export type ProjectPrecedentWorkItem = {
  /** Work Item ID. */
  workItemId: string
  /** Title. */
  title: string
  /** Screen of the Work Item. */
  href: string
  /** Status category when the procedure was read. */
  statusCategory: WorkflowStatusCategory
  /** Actual start date in `YYYY-MM-DD`, when recorded. */
  actualStartDate?: string
  /** Actual end date in `YYYY-MM-DD`, when recorded. */
  actualEndDate?: string
  /**
   * Set when the Work Item kept acceptance criteria and a pull request link, so the same work
   * can be handed to an agent next time even if no agent did it then.
   */
  agentReady?: true
}

/** A risk, issue, or change request the Project ran into. */
export type ProjectPrecedentStumble = {
  /** Entry ID in the Project log. */
  id: string
  /** Whether it was a risk, an issue, or a change request. */
  kind: ProjectRaidEntryKind
  /** Short name of the entry. */
  title: string
  /** How it was handled, when written down. */
  response?: string
  /** When it was recorded, as an ISO timestamp. */
  createdAt: string
}

/** A decision made during the Project. */
export type ProjectPrecedentDecision = {
  /** Entry ID in the decision log. */
  id: string
  /** Short summary of what was decided. */
  title: string
  /** Why it was decided, when written down. */
  rationale?: string
  /** When it was decided, as an ISO timestamp. */
  decidedAt: string
}

/** A link left on a Work Item, such as a pull request or a document. */
export type ProjectPrecedentDeliverable = {
  /** `http` or `https` URL. */
  url: string
  /** Display title, when saved with one. */
  title?: string
  /** Work Item the link was left on. */
  workItemId: string
}

/** A status update of the Project. */
export type ProjectPrecedentUpdate = {
  /** Update ID. */
  id: string
  /** When it was published, as an ISO timestamp. */
  createdAt: string
  /** Health reported in the update. */
  health: PlanningHealth
  /** What the update said. */
  summary: string
}

/** One step of the past Project, built from a top of its WBS. */
export type ProjectPrecedentStep = {
  /** Work Item that heads the step. */
  workItemId: string
  /** WBS number of that Work Item. */
  wbsNumber: string
  /** Title of the step. */
  title: string
  /** Screen of the Work Item. */
  href: string
  /** Earliest actual start of the step, in `YYYY-MM-DD`, when recorded. */
  actualStartDate?: string
  /** Latest actual end of the step, in `YYYY-MM-DD`, when recorded. */
  actualEndDate?: string
  /** What was done: the step's Work Items, in WBS order. */
  done: ProjectPrecedentWorkItem[]
  /** What the step ran into. */
  stumbles: ProjectPrecedentStumble[]
  /** What was decided along the way. */
  decisions: ProjectPrecedentDecision[]
  /** What the step left behind. */
  deliverables: ProjectPrecedentDeliverable[]
  /** Status updates published while the step ran. */
  updates: ProjectPrecedentUpdate[]
}

/** A member who worked on the past Project. */
export type ProjectPrecedentMember = {
  /** Workspace member key. */
  memberKey: string
  /** Display name, when known. */
  name?: string
  /** Whether the member is still in the Workspace, so they can still be asked. */
  active: boolean
  /** Work Items of the Project the member owned or contributed to. */
  workItemCount: number
}

/** A lesson from the Project's retrospective. */
export type ProjectPrecedentLesson = {
  /** Whether to change it or keep it next time. */
  kind: ProjectRetrospectiveLessonKind
  /** The lesson. */
  text: string
}

/** Records that fit no single step. */
export type ProjectPrecedentUnplaced = {
  /** Risks, issues, and change requests tied to no step. */
  stumbles: ProjectPrecedentStumble[]
  /** Decisions tied to no step. */
  decisions: ProjectPrecedentDecision[]
  /** Status updates published outside every step. */
  updates: ProjectPrecedentUpdate[]
  /** Links left on Work Items outside every step, such as the single top that holds the steps. */
  deliverables: ProjectPrecedentDeliverable[]
}

/** Response of `GET /api/teams/{teamId}/projects/{projectId}/precedent`. */
export type ProjectPrecedentResponse = {
  /** Response schema version. */
  schemaVersion: typeof PROJECT_PRECEDENT_SCHEMA_VERSION
  /** Team that owns the Project. */
  teamId: string
  /** Project ID. */
  projectId: string
  /** Project name. */
  name: string
  /** Tags of the charter. */
  tags: string[]
  /** Purpose in the charter, when written. */
  purpose?: string
  /** Whether the Project is closed. */
  closed: boolean
  /** Whether a retrospective was confirmed at the time. */
  retrospective: 'confirmed' | 'unconfirmed'
  /** Retrospective summary, when written. */
  summary?: string
  /** Lessons of the retrospective. */
  lessons: ProjectPrecedentLesson[]
  /** Steps in the order they were carried out. */
  steps: ProjectPrecedentStep[]
  /** Records that fit no single step. */
  unplaced: ProjectPrecedentUnplaced
  /** Members who worked on the Project, those still here first. */
  members: ProjectPrecedentMember[]
  /** Set when part of the records could not be read, such as links of a very large Project. */
  incomplete?: true
}

/** Longest name of a Project created from a precedent. */
export const PROJECT_PRECEDENT_COPY_NAME_MAX_LENGTH = 80

/** Request of `POST /api/teams/{teamId}/projects/{projectId}/precedent/copies`. */
export type CreateProjectFromPrecedentRequest = {
  /** Name of the new Project. */
  name: string
  /** Day the new Project starts, in `YYYY-MM-DD`; the steps are laid out from it. */
  startDate: string
  /** Steps to carry over, by the Work Item that heads each, in the order shown. */
  stepWorkItemIds: string[]
  /** What the new Project delivers, such as the lessons of the precedent; at most 2,000 characters. */
  description?: string
}

/** Response of `POST /api/teams/{teamId}/projects/{projectId}/precedent/copies`. */
export type CreateProjectFromPrecedentResponse = {
  /** Team that owns both Projects. */
  teamId: string
  /** The new, proposed Project. */
  projectId: string
  /** Name of the new Project. */
  name: string
  /** Screen of the new Project. */
  href: string
  /** Work Items created in the new Project. */
  workItemCount: number
}

/**
 * Validates a request to create a Project from a precedent.
 *
 * @param value - Untrusted request body.
 * @returns The request with the name trimmed and duplicate steps removed.
 * @throws TypeError When a field is missing or malformed.
 */
export function parseCreateProjectFromPrecedentRequest(value: unknown): CreateProjectFromPrecedentRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('The request must be an object.')
  }
  const name = 'name' in value && typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > PROJECT_PRECEDENT_COPY_NAME_MAX_LENGTH) {
    throw new TypeError(`A name of 1-${PROJECT_PRECEDENT_COPY_NAME_MAX_LENGTH} characters is required.`)
  }
  const startDate = 'startDate' in value ? value.startDate : undefined
  if (!isCalendarDate(startDate)) {
    throw new TypeError('startDate must be a YYYY-MM-DD date.')
  }
  const steps = 'stepWorkItemIds' in value ? value.stepWorkItemIds : undefined
  if (!Array.isArray(steps) || steps.length === 0 || steps.some((id) => typeof id !== 'string' || !id)) {
    throw new TypeError('Choose at least one step.')
  }
  const description = 'description' in value ? value.description : undefined
  if (description !== undefined && (typeof description !== 'string' || description.length > PROJECT_CHARTER_TEXT_MAX_LENGTH)) {
    throw new TypeError(`description must be a string of at most ${PROJECT_CHARTER_TEXT_MAX_LENGTH} characters.`)
  }
  const trimmedDescription = description?.trim()
  return {
    name,
    startDate,
    stepWorkItemIds: [...new Set(steps.filter((id): id is string => typeof id === 'string'))],
    ...(trimmedDescription ? { description: trimmedDescription } : {}),
  }
}

/**
 * Checks whether a value is a real calendar date in `YYYY-MM-DD`.
 *
 * @param value - Value to check.
 * @returns Whether the value is a valid date string.
 */
function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}
