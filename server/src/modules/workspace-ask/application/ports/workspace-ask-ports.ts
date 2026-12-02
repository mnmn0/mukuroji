import type {
  WorkspaceAskCandidate,
  WorkspaceAskTimelineAgentRuns,
  WorkspaceAskTimelineEffort,
  WorkspaceAskTimelineEvent,
  WorkspaceSearchResult,
} from '@mukuroji/contracts'

/** A Work Item key the caller can read, with its current location. */
export type WorkspaceAskKeyLocation = {
  /** Current canonical key. */
  key: string
  /** Owning Team. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
}

/** One Workspace search hit the caller can read. */
export type WorkspaceAskSearchHit = {
  /** Stable identity of the hit, used to count the terms it matched. */
  identity: string
  /** Search result handed back to {@link WorkspaceAskPorts.readSearchHit}. */
  result: WorkspaceSearchResult
}

/** Hits for one search term. */
export type WorkspaceAskSearchPage = {
  /** Hits the caller can read. */
  hits: WorkspaceAskSearchHit[]
  /** Whether the search stopped at its read or result limit before it looked at every source. */
  incomplete: boolean
}

/** A Slack message or GitHub item candidate with the number of question terms it contains. */
export type WorkspaceAskScoredCandidate = {
  /** The candidate. */
  candidate: WorkspaceAskCandidate
  /** Question terms the source matched. */
  score: number
}

/** Slack messages found through one Work Item's key. */
export type WorkspaceAskSlackPage = {
  /** Messages the caller can read, newest first. */
  candidates: WorkspaceAskCandidate[]
  /** Whether more messages mention the key than were read. */
  incomplete: boolean
}

/** One GitHub item the caller can read, with the text the question's terms are compared with. */
export type WorkspaceAskGitHubItem = {
  /** The candidate. */
  candidate: WorkspaceAskCandidate
  /** The item's stored title and text. */
  text: string
}

/** GitHub items found through one Work Item's key. */
export type WorkspaceAskGitHubPage = {
  /** Items the caller can read, newest first. */
  candidates: WorkspaceAskGitHubItem[]
  /** Whether the key's items went past what one question reads. */
  incomplete: boolean
}

/** The parts of a Work Item timeline read from the Work Item, its time records, and its Agent Runs. */
export type WorkspaceAskWorkItemHistory = {
  /** Creation, last update, and Agent Run events, in any order. */
  events: WorkspaceAskTimelineEvent[]
  /** Recorded time; absent when the caller cannot read the Team's time records. */
  effort?: WorkspaceAskTimelineEffort
  /** Agent Runs and the AI cost the caller may see. */
  agentRuns: WorkspaceAskTimelineAgentRuns
  /** Whether a read limit cut time entries or runs. */
  incomplete: boolean
}

/**
 * Reads the question use case needs, each evaluated with the caller's current permissions.
 * A source the caller cannot read, or that is gone, is returned as `undefined` or left out.
 */
export type WorkspaceAskPorts = {
  /**
   * Finds a Work Item key the caller can read.
   *
   * @param key - Key written in the question.
   * @returns Its current location, or undefined when it is missing or hidden.
   */
  resolveWorkItemKey(key: string): Promise<WorkspaceAskKeyLocation | undefined>
  /**
   * Reads one Work Item as a candidate at its current revision.
   *
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns The candidate, or undefined when hidden or gone.
   */
  readWorkItem(teamId: string, workItemId: string): Promise<WorkspaceAskCandidate | undefined>
  /**
   * Lists the newest Slack messages that mention a Work Item key, in channels the caller can read.
   *
   * @param key - Current key.
   * @param limit - Most messages.
   * @returns Candidates newest first, and whether more messages mention the key.
   */
  listKeySlackMessages(key: string, limit: number): Promise<WorkspaceAskSlackPage>
  /**
   * Searches Work Items, comments, and Documents for one term.
   *
   * @param term - Search term.
   * @param limit - Most hits.
   * @returns Hits the caller can read, and whether the search stopped at its read or result limit.
   */
  searchWorkspace(term: string, limit: number): Promise<WorkspaceAskSearchPage>
  /**
   * Reads the source of a search hit at its current revision.
   *
   * @param hit - Hit returned by {@link WorkspaceAskPorts.searchWorkspace}.
   * @returns The candidate, or undefined when hidden or gone.
   */
  readSearchHit(hit: WorkspaceAskSearchHit): Promise<WorkspaceAskCandidate | undefined>
  /**
   * Finds stored Slack messages containing the terms, in channels the caller can read.
   *
   * @param terms - Normalized terms.
   * @param limit - Most matches.
   * @returns Matches with the number of terms each contains.
   */
  searchSlack(terms: readonly string[], limit: number): Promise<WorkspaceAskScoredCandidate[]>
  /**
   * Lists the ingested GitHub items that mention a Work Item's current key, and the items that
   * refer to the issues and pull requests among them, in repositories linked to a Team or Project
   * the caller can read (ADR 0112, 0128).
   *
   * @param teamId - Team of a Work Item the caller can read.
   * @param workItemId - Work Item ID.
   * @returns Items newest first, at most the listing limit, and whether more exist.
   */
  listWorkItemGitHubActivity(teamId: string, workItemId: string): Promise<WorkspaceAskGitHubPage>
  /**
   * Reads a Work Item's creation and last update, the time every member recorded on it in the
   * Projects the caller can read, and its Agent Runs with the AI cost the caller may see (ADR 0128).
   *
   * @param teamId - Team of a Work Item the caller can read.
   * @param workItemId - Work Item ID.
   * @returns The history, or undefined when the caller can no longer read the Work Item.
   */
  readWorkItemHistory(teamId: string, workItemId: string): Promise<WorkspaceAskWorkItemHistory | undefined>
}
