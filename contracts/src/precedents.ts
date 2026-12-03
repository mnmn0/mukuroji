import { AI_ASK_MAX_QUESTION_LENGTH } from './ai-assistance'

/** Current schema version of the precedent search response (ADR 0136). */
export const PRECEDENT_SEARCH_SCHEMA_VERSION = 1

/** Most precedents one search returns. */
export const PRECEDENT_SEARCH_MAX_RESULTS = 10

/** Most matches listed for one precedent, so the reason stays short. */
export const PRECEDENT_MAX_MATCHES = 5

/** Most matched Work Items listed for one precedent. */
export const PRECEDENT_MAX_MATCHED_WORK_ITEMS = 5

/** Longest matched text returned with one match, in characters. */
export const PRECEDENT_MATCH_TEXT_MAX_LENGTH = 200

/** Request of `POST /api/precedents/search`. */
export type PrecedentSearchRequest = {
  /** What the member is looking for, in their own words. */
  question: string
}

/**
 * Validates a precedent search request.
 *
 * @param value - Untrusted request body.
 * @returns The request with the question trimmed.
 * @throws TypeError When the question is missing, blank, or too long.
 */
export function parsePrecedentSearchRequest(value: unknown): PrecedentSearchRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('The request must be an object.')
  }
  const question = 'question' in value ? value.question : undefined
  if (typeof question !== 'string' || !question.trim()) throw new TypeError('A question is required.')
  if (question.length > AI_ASK_MAX_QUESTION_LENGTH) {
    throw new TypeError(`A question can be at most ${AI_ASK_MAX_QUESTION_LENGTH} characters.`)
  }
  return { question: question.trim() }
}

/** Where in a closed Project a search term was found. */
export type PrecedentMatchField =
  | 'name'
  | 'tag'
  | 'purpose'
  | 'description'
  | 'summary'
  | 'lesson'
  | 'work-item'

/** Every match field, in the order a reason lists them. */
export const PRECEDENT_MATCH_FIELDS: readonly PrecedentMatchField[] = [
  'name',
  'tag',
  'purpose',
  'description',
  'summary',
  'lesson',
  'work-item',
]

/** One search term found in one place of a precedent. */
export type PrecedentMatch = {
  /** Where the term was found. */
  field: PrecedentMatchField
  /** Search term, as taken from the question. */
  term: string
  /** The text it was found in, cut to {@link PRECEDENT_MATCH_TEXT_MAX_LENGTH} characters. */
  text: string
}

/** A completed Work Item of the precedent whose title matched a term. */
export type PrecedentWorkItem = {
  /** Work Item ID. */
  workItemId: string
  /** Title. */
  title: string
  /** Application-relative location of the Work Item. */
  href: string
}

/** Whether the manager confirmed the retrospective when the Project closed (ADR 0130). */
export type PrecedentRetrospectiveState = 'confirmed' | 'unconfirmed'

/** What the precedent kept, so a reader sees what is there and what is missing before opening it. */
export type PrecedentRecords = {
  /** `unconfirmed` when there is no retrospective or it stayed a draft. */
  retrospective: PrecedentRetrospectiveState
  /** Lessons in the retrospective, confirmed or not. */
  lessonCount: number
  /** Work Items the caller can read; absent when the Team had more Work Items than one search reads. */
  workItemCount?: number
  /** Completed Work Items among them. */
  completedWorkItemCount?: number
  /** Work Items with an actual start or finish date. */
  actualDatesCount?: number
}

/** One closed Project close to the question. */
export type Precedent = {
  /** Team that owns the Project. */
  teamId: string
  /** Project ID. */
  projectId: string
  /** Project name. */
  name: string
  /** Application-relative location of the Project. */
  href: string
  /** Classification tags of the charter. */
  tags: string[]
  /** Planned start date in `YYYY-MM-DD`, when the charter has one. */
  plannedStartDate?: string
  /** Planned end date in `YYYY-MM-DD`, when the charter has one. */
  plannedEndDate?: string
  /** ISO 8601 time of the last charter or lifecycle change, which for a closed Project is usually the close. */
  closedAt?: string
  /** Why it is close: the terms found and where, best first. */
  matches: PrecedentMatch[]
  /** Completed Work Items whose titles matched. */
  matchedWorkItems: PrecedentWorkItem[]
  /** What the precedent kept. */
  records: PrecedentRecords
}

/** Response of `POST /api/precedents/search`. */
export type PrecedentSearchResponse = {
  /** Public schema version. */
  schemaVersion: typeof PRECEDENT_SEARCH_SCHEMA_VERSION
  /** Search terms taken from the question. */
  terms: string[]
  /** Precedents, closest first, at most {@link PRECEDENT_SEARCH_MAX_RESULTS}. */
  precedents: Precedent[]
  /** Present when a Team had more Work Items than one search reads, so its Work Items were not compared. */
  incomplete?: true
}
