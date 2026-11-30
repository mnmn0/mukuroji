import { createHash } from 'node:crypto'
import {
  GITHUB_ACTIVITY_EXCERPT_MAX_LENGTH,
  parseWorkItemKey,
  type GitHubActivityItem,
  type GitHubActivityKind,
} from '@mukuroji/contracts'

/** Longest stored text of an issue, pull request, comment, review, check suite, or commit. */
export const GITHUB_ACTIVITY_BODY_MAX_LENGTH = 8_000

/** Longest stored text of a repository document. */
export const GITHUB_DOCUMENT_BODY_MAX_LENGTH = 32_000

/** Most Work Item keys and issue references read from one item, together. */
export const GITHUB_ACTIVITY_REFERENCE_LIMIT = 20

/** Days a tombstone of a deleted item keeps stale jobs from writing it back. */
export const GITHUB_ACTIVITY_TOMBSTONE_DAYS = 15

/** File extensions of the repository documents that are ingested. */
const DOCUMENT_EXTENSIONS = ['.md', '.mdx', '.markdown', '.txt', '.adoc', '.rst']

/** Candidate Work Item keys written in uppercase, not inside a longer word. */
const KEY_CANDIDATE_PATTERN = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}(?![A-Za-z0-9_])/gu

/** `owner/repo#123` or `#123`, not inside a longer word. */
const ISSUE_REFERENCE_PATTERN =
  /(?<![A-Za-z0-9_/#-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}))?#([1-9][0-9]{0,9})(?![A-Za-z0-9_])/gu

/** Stored item types; a pull request is an `issue`, as GitHub numbers both alike. */
export type GitHubActivityItemType = 'issue' | 'comment' | 'review' | 'review-comment' | 'check-suite' | 'commit' | 'document'

/** Issue or pull request another item refers to. */
export type GitHubIssueReference = {
  /** Repository ID. */
  repositoryId: string
  /** Issue or pull request number. */
  number: number
}

/** Read-only copy of one GitHub item (ADR 0112). */
export type GitHubActivityRecord = {
  /** Repository ID. */
  repositoryId: string
  /** `owner/repo` when the item was read. */
  repository: string
  /** Stored type. */
  itemType: GitHubActivityItemType
  /** Number, comment or review ID, check suite ID, commit SHA, or document path hash. */
  itemId: string
  /** Kind shown to readers. */
  kind: GitHubActivityKind
  /** Issue or pull request the item belongs to. */
  number?: number
  /** Title. */
  title: string
  /** Text, cut to its limit. */
  body: string
  /** Whether the text was cut. */
  bodyTruncated: boolean
  /** Author's GitHub login. */
  authorLogin?: string
  /** Link to the item on GitHub. */
  url: string
  /** State GitHub reports. */
  state?: string
  /** Branch of a pull request, check suite, or commit. */
  branch?: string
  /** Path of a repository document. */
  path?: string
  /** Git blob SHA of a repository document, which tells whether the file changed. */
  blobSha?: string
  /** When GitHub created the item. */
  createdAt?: string
  /** When GitHub last changed the item. */
  updatedAt: string
  /** Work Item keys the item mentions. */
  workItemKeys: string[]
  /** Issues and pull requests the item refers to. */
  references: GitHubIssueReference[]
  /** When Mukuroji read the item; a write with an older read loses. */
  syncedAt: string
}

/** Item as GitHub returned it, before references are extracted. */
export type GitHubActivityRead = Omit<GitHubActivityRecord, 'workItemKeys' | 'references' | 'body' | 'bodyTruncated'> & {
  /** Full text. */
  text: string
}

/**
 * Builds the stored identity of an item.
 *
 * @param itemType - Stored type.
 * @param itemId - Item ID within the type.
 * @returns `<type>#<id>`.
 */
export function githubActivityItemKey(itemType: GitHubActivityItemType, itemId: string): string {
  return `${itemType}#${itemId}`
}

/**
 * Builds the item ID of a repository document: the SHA-256 of its path, which fits a record key
 * whatever characters the path holds.
 *
 * @param path - File path.
 * @returns Lowercase hexadecimal digest.
 */
export function githubDocumentItemId(path: string): string {
  return createHash('sha256').update(path).digest('hex')
}

/**
 * Lists the distinct Work Item keys and issue references an item mentions, in first-appearance
 * order, up to {@link GITHUB_ACTIVITY_REFERENCE_LIMIT} together.
 *
 * Keys are read in uppercase from text, so words such as `utf-8` are not keys; a branch name is
 * read in any case, as branches are usually lowercase. A reference to a repository that is not
 * linked is dropped, because only linked repositories are ingested.
 *
 * @param input - Texts and branch of the item, its repository, and the linked repository names.
 * @param input.texts - Title, body, or commit message.
 * @param input.branch - Branch name, when the item has one.
 * @param input.repositoryId - Repository of the item, which a bare `#123` refers to.
 * @param input.repositoryIdsByName - Linked repository IDs by lowercase `owner/repo`.
 * @param input.number - The item's own issue or pull request number, which is not a reference.
 * @returns Keys and references.
 */
export function extractGitHubActivityReferences(input: {
  texts: readonly string[]
  branch?: string
  repositoryId: string
  repositoryIdsByName: ReadonlyMap<string, string>
  number?: number
}): { workItemKeys: string[], references: GitHubIssueReference[] } {
  const workItemKeys: string[] = []
  const references: GitHubIssueReference[] = []
  const full = () => workItemKeys.length + references.length >= GITHUB_ACTIVITY_REFERENCE_LIMIT
  const addKey = (candidate: string) => {
    const key = parseWorkItemKey(candidate)?.key
    if (key && !workItemKeys.includes(key) && !full()) workItemKeys.push(key)
  }
  if (input.branch) {
    for (const match of input.branch.toUpperCase().matchAll(KEY_CANDIDATE_PATTERN)) addKey(match[0])
  }
  /**
   * Adds an issue reference unless it is the item itself, a repeat, or past the limit.
   *
   * @param match - `owner/repo#123` or `#123` match.
   */
  const addReference = (match: RegExpMatchArray) => {
    const name = match[1]
    const repositoryId = name === undefined ? input.repositoryId : input.repositoryIdsByName.get(name.toLowerCase())
    const number = Number(match[2])
    if (
      repositoryId === undefined ||
      !Number.isSafeInteger(number) ||
      (repositoryId === input.repositoryId && number === input.number) ||
      references.some((reference) => reference.repositoryId === repositoryId && reference.number === number) ||
      full()
    ) {
      return
    }
    references.push({ repositoryId, number })
  }
  for (const text of input.texts) {
    // Keys and references count towards one limit in the order they appear in the text.
    const matches = [
      ...[...text.matchAll(KEY_CANDIDATE_PATTERN)].map((match) => ({ match, key: true })),
      ...[...text.matchAll(ISSUE_REFERENCE_PATTERN)].map((match) => ({ match, key: false })),
    ].sort((a, b) => (a.match.index ?? 0) - (b.match.index ?? 0))
    for (const { match, key } of matches) {
      if (key) addKey(match[0])
      else addReference(match)
    }
  }
  return { workItemKeys, references }
}

/**
 * Lists the repositories that `owner/repo#123` references in texts name, lowercased.
 *
 * @param texts - Texts to scan.
 * @returns Distinct repository names.
 */
export function qualifiedGitHubRepositoryNames(texts: readonly string[]): string[] {
  const names = new Set<string>()
  for (const text of texts) {
    for (const match of text.matchAll(ISSUE_REFERENCE_PATTERN)) {
      if (match[1] !== undefined) names.add(match[1].toLowerCase())
    }
  }
  return [...names]
}

/**
 * Turns an item read from GitHub into its stored copy: reads its references from the whole text
 * and cuts the text it keeps.
 *
 * @param read - Item as read.
 * @param repositoryIdsByName - Linked repository IDs by lowercase `owner/repo`.
 * @returns The stored copy.
 */
export function toGitHubActivityRecord(
  read: GitHubActivityRead,
  repositoryIdsByName: ReadonlyMap<string, string>,
): GitHubActivityRecord {
  const { text, ...rest } = read
  const limit = read.itemType === 'document' ? GITHUB_DOCUMENT_BODY_MAX_LENGTH : GITHUB_ACTIVITY_BODY_MAX_LENGTH
  const body = text.length > limit ? text.slice(0, limit) : text
  // References are read from the whole text, so one past the stored length still links the item.
  const { workItemKeys, references } = extractGitHubActivityReferences({
    texts: [read.title, text],
    ...(read.branch === undefined ? {} : { branch: read.branch }),
    repositoryId: read.repositoryId,
    repositoryIdsByName,
    ...(read.number === undefined || read.itemType !== 'issue' ? {} : { number: read.number }),
  })
  return { ...rest, body, bodyTruncated: text.length > limit, workItemKeys, references }
}

/**
 * Builds what the Work Item screen shows of a stored item.
 *
 * @param record - Stored copy.
 * @returns The listing item.
 */
export function toGitHubActivityItem(record: GitHubActivityRecord): GitHubActivityItem {
  const flat = record.body.replace(/\s+/gu, ' ').trim()
  return {
    repositoryId: record.repositoryId,
    repository: record.repository,
    kind: record.kind,
    ...(record.number === undefined ? {} : { number: record.number }),
    title: record.title,
    excerpt: flat.length > GITHUB_ACTIVITY_EXCERPT_MAX_LENGTH ? `${flat.slice(0, GITHUB_ACTIVITY_EXCERPT_MAX_LENGTH - 1)}…` : flat,
    ...(record.authorLogin === undefined ? {} : { authorLogin: record.authorLogin }),
    url: record.url,
    ...(record.state === undefined ? {} : { state: record.state }),
    ...(record.branch === undefined ? {} : { branch: record.branch }),
    ...(record.path === undefined ? {} : { path: record.path }),
    updatedAt: record.updatedAt,
  }
}

/**
 * Checks whether a repository file is a document to ingest: a text document whose path matches
 * one of the link's patterns.
 *
 * In a pattern, `*` matches any characters within one path segment and a `**` segment matches
 * any number of segments, including none.
 *
 * @param path - File path relative to the repository root.
 * @param patterns - The link's document path patterns.
 * @returns Whether the file is ingested.
 */
export function isGitHubDocumentPath(path: string, patterns: readonly string[]): boolean {
  const lower = path.toLowerCase()
  if (!DOCUMENT_EXTENSIONS.some((extension) => lower.endsWith(extension))) return false
  const segments = path.split('/')
  return patterns.some((pattern) => matchSegments(pattern.split('/'), segments))
}

/**
 * Matches path segments against pattern segments.
 *
 * @param pattern - Pattern segments.
 * @param path - Path segments.
 * @returns Whether the whole path matches.
 */
function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  if (pattern.length === 0) return path.length === 0
  const [head, ...rest] = pattern
  if (head === '**') {
    for (let skip = 0; skip <= path.length; skip += 1) {
      if (matchSegments(rest, path.slice(skip))) return true
    }
    return false
  }
  const [segment, ...remaining] = path
  return segment !== undefined && head !== undefined && matchSegment(head, segment) && matchSegments(rest, remaining)
}

/**
 * Matches one path segment against a pattern segment with `*` wildcards.
 *
 * @param pattern - Pattern segment.
 * @param segment - Path segment.
 * @returns Whether the segment matches.
 */
function matchSegment(pattern: string, segment: string): boolean {
  const source = pattern.split('*').map((part) => part.replace(/[.+^${}()|[\]\\]/gu, '\\$&')).join('[^/]*')
  return new RegExp(`^${source}$`, 'u').test(segment)
}

/**
 * Reads a document's title: its first Markdown or AsciiDoc heading, or else its file name.
 *
 * @param path - File path.
 * @param text - File text.
 * @returns The title.
 */
export function readGitHubDocumentTitle(path: string, text: string): string {
  const heading = /^(?:#{1,6}|={1,6})\s+(.+?)\s*#*\s*$/mu.exec(text.slice(0, 4_000))?.[1]
  if (heading) return heading.slice(0, 200)
  return path.split('/').at(-1) ?? path
}
