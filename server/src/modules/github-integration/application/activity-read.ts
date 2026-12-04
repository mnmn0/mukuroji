import { GITHUB_ACTIVITY_LIST_LIMIT, type GitHubActivityResponse } from '@mukuroji/contracts'
import { githubActivityItemKey, toGitHubActivityItem, type GitHubActivityRecord } from '../domain/activity'
import type { GitHubActivityItemIdentity, GitHubActivityStore, GitHubIntegrationStore, GitHubRepositoryLinkRecord, GitHubStoredDocumentSummary } from './ports'

/** Most key index rows one listing reads. */
const KEY_INDEX_READ_MAX = 200

/** Most issues and pull requests whose referring items one listing follows. */
const FOLLOWED_ISSUES_MAX = 10

/** Most reference index rows read for one followed issue. */
const REFERENCE_INDEX_READ_MAX = 20

/** Most copies one batch read asks for. */
const BATCH_READ_MAX = 100

/** Who reads, and what they may read. */
export type GitHubActivityReader = {
  /**
   * Reports whether the caller may read a repository's copies under its current link.
   *
   * @param link - Current link: its Team, and its Project when it names one.
   * @returns Whether the caller is a viewer of that Team or Project.
   */
  canReadLink(link: GitHubRepositoryLinkRecord): Promise<boolean>
}

/** One copy the caller may read, with the repository link it is read under. */
export type ReadableGitHubActivity = {
  /** The copy. */
  record: GitHubActivityRecord
  /** The repository's current link. */
  link: GitHubRepositoryLinkRecord
}

/**
 * Lists the ingested GitHub items that mention a Work Item key, and the items that refer to the
 * issues and pull requests among them (ADR 0112).
 *
 * The key index is read at the Work Item's current key. Each item is shown only while its
 * repository is linked and the caller may read the link's Team or Project, so a link change applies
 * at once to copies stored before it.
 *
 * @param dependencies - Links and copies.
 * @param dependencies.links - Repository links.
 * @param dependencies.store - Copies and indexes.
 * @param workspaceId - Workspace.
 * @param workItemKey - The Work Item's current key.
 * @param reader - Caller's read check.
 * @returns Items the caller may read, newest first.
 */
export async function listWorkItemGitHubActivity(
  dependencies: { links: GitHubIntegrationStore, store: GitHubActivityStore },
  workspaceId: string,
  workItemKey: string,
  reader: GitHubActivityReader,
): Promise<GitHubActivityResponse> {
  const { items, truncated } = await listReadableWorkItemGitHubActivity(dependencies, workspaceId, workItemKey, reader)
  return {
    items: items.map(({ record }) => toGitHubActivityItem(record)),
    ...(truncated ? { truncated: true } : {}),
  }
}

/**
 * Lists the copies {@link listWorkItemGitHubActivity} shows, each with the link it is read under,
 * so a caller can cite one and later check that the link has not changed (ADR 0128).
 *
 * @param dependencies - Links and copies.
 * @param dependencies.links - Repository links.
 * @param dependencies.store - Copies and indexes.
 * @param workspaceId - Workspace.
 * @param workItemKey - The Work Item's current key.
 * @param reader - Caller's read check.
 * @returns Copies the caller may read, newest first, at most the listing limit, and whether more exist.
 */
export async function listReadableWorkItemGitHubActivity(
  dependencies: { links: GitHubIntegrationStore, store: GitHubActivityStore },
  workspaceId: string,
  workItemKey: string,
  reader: GitHubActivityReader,
): Promise<{ items: ReadableGitHubActivity[], truncated: boolean }> {
  const direct = await dependencies.store.listActivityByKey(workspaceId, workItemKey, KEY_INDEX_READ_MAX)
  let truncated = direct.truncated
  const links = new Map((await dependencies.links.listRepositoryLinks(workspaceId)).map((link) => [link.repositoryId, link]))
  const readable = new Map<string, boolean>()
  /**
   * Keeps the copies the caller may read under their repository's current link.
   *
   * @param records - Copies.
   * @returns The readable ones with their links, in order.
   */
  const keepReadable = async (records: readonly GitHubActivityRecord[]): Promise<ReadableGitHubActivity[]> => {
    const kept: ReadableGitHubActivity[] = []
    for (const record of records) {
      const link = links.get(record.repositoryId)
      if (!link) continue
      let allowed = readable.get(link.repositoryId)
      if (allowed === undefined) {
        allowed = await reader.canReadLink(link)
        readable.set(link.repositoryId, allowed)
      }
      if (allowed) kept.push({ record, link })
    }
    return kept
  }
  // An index row can outlive a change of its copy between the two reads, so each copy is checked
  // against what it was listed for. Only issues the caller may read are followed: following one
  // they may not read would show which readable items refer to it.
  const records = await keepReadable((await readRecords(dependencies.store, workspaceId, direct.items))
    .filter((record) => record.workItemKeys.includes(workItemKey)))
  const issues = records.map(({ record }) => record).filter((record) => record.itemType === 'issue' && record.number !== undefined)
  // Items that refer only to the issues past the budget are left out, so the list says it is cut.
  if (issues.length > FOLLOWED_ISSUES_MAX) truncated = true
  const followed = issues.slice(0, FOLLOWED_ISSUES_MAX)
  const referring: GitHubActivityItemIdentity[] = []
  for (const issue of followed) {
    if (issue.number === undefined) continue
    const page = await dependencies.store.listActivityByReference(workspaceId, issue.repositoryId, issue.number, REFERENCE_INDEX_READ_MAX)
    referring.push(...page.items)
    truncated ||= page.truncated
  }
  const seen = new Set(records.map(({ record }) => recordKey(record)))
  const added = await keepReadable((await readRecords(dependencies.store, workspaceId, referring.filter((identity) => !seen.has(recordKey(identity)))))
    .filter((record) => record.references.some((reference) =>
      followed.some((issue) => issue.repositoryId === reference.repositoryId && issue.number === reference.number))))
  const visible = [...records, ...added]
  visible.sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt) || recordKey(a.record).localeCompare(recordKey(b.record)))
  if (visible.length > GITHUB_ACTIVITY_LIST_LIMIT) truncated = true
  return { items: await recheckLinks(dependencies.links, workspaceId, visible.slice(0, GITHUB_ACTIVITY_LIST_LIMIT), reader), truncated }
}

/**
 * Reads the links of the listed copies again just before they are returned, so a link removed or
 * moved while the copies were read hides them at once (ADR 0128). A link that changed is checked
 * again with the caller's read check; the copies are then returned under the current link.
 *
 * @param links - Repository links.
 * @param workspaceId - Workspace.
 * @param items - Copies with the links they were read under.
 * @param reader - Caller's read check.
 * @returns The copies the caller may still read, in order, each with its current link.
 */
async function recheckLinks(
  links: GitHubIntegrationStore,
  workspaceId: string,
  items: readonly ReadableGitHubActivity[],
  reader: GitHubActivityReader,
): Promise<ReadableGitHubActivity[]> {
  const current = new Map<string, GitHubRepositoryLinkRecord | undefined>()
  for (const { link } of items) {
    if (current.has(link.repositoryId)) continue
    const latest = await links.getRepositoryLink(workspaceId, link.repositoryId)
    const allowed = latest ? latest.revision === link.revision || await reader.canReadLink(latest) : false
    current.set(link.repositoryId, latest && allowed ? latest : undefined)
  }
  return items.flatMap(({ record, link }) => {
    const latest = current.get(link.repositoryId)
    return latest ? [{ record, link: latest }] : []
  })
}

/**
 * Reads one ingested copy again for a question that cites it (ADR 0128). The copy is returned only
 * while its repository is linked and the caller may read the link's Team or Project.
 *
 * @param dependencies - Links and copies.
 * @param dependencies.links - Repository links.
 * @param dependencies.store - Copies.
 * @param workspaceId - Workspace.
 * @param identity - Item.
 * @param reader - Caller's read check.
 * @returns The copy with its link; `hidden` when the caller may not read the link's Team or
 *   Project; `undefined` when the repository is no longer linked or the item is gone.
 */
export async function readGitHubActivitySource(
  dependencies: { links: GitHubIntegrationStore, store: GitHubActivityStore },
  workspaceId: string,
  identity: GitHubActivityItemIdentity,
  reader: GitHubActivityReader,
): Promise<ReadableGitHubActivity | 'hidden' | undefined> {
  const link = await dependencies.links.getRepositoryLink(workspaceId, identity.repositoryId)
  if (!link) return undefined
  if (!await reader.canReadLink(link)) return 'hidden'
  const stored = await dependencies.store.getActivity(workspaceId, identity)
  return stored?.kind === 'record' ? { record: stored.record, link } : undefined
}

/**
 * Reads copies in batches, keeping the order of the identities.
 *
 * @param store - Copies.
 * @param workspaceId - Workspace.
 * @param identities - Items.
 * @returns The copies that exist.
 */
async function readRecords(
  store: GitHubActivityStore,
  workspaceId: string,
  identities: readonly GitHubActivityItemIdentity[],
): Promise<GitHubActivityRecord[]> {
  const unique = [...new Map(identities.map((identity) => [recordKey(identity), identity])).values()]
  const byKey = new Map<string, GitHubActivityRecord>()
  for (let index = 0; index < unique.length; index += BATCH_READ_MAX) {
    for (const record of await store.getActivities(workspaceId, unique.slice(index, index + BATCH_READ_MAX))) {
      byKey.set(recordKey(record), record)
    }
  }
  return unique.map((identity) => byKey.get(recordKey(identity))).filter((record) => record !== undefined)
}

/**
 * Builds a key that identifies an item across repositories.
 *
 * @param identity - Item.
 * @returns `<repository>#<type>#<id>`.
 */
function recordKey(identity: GitHubActivityItemIdentity): string {
  return `${identity.repositoryId}#${githubActivityItemKey(identity.itemType, identity.itemId)}`
}

/** Most repositories read for one Project's decision candidates. */
const PROJECT_REPOSITORY_LIMIT = 20

/** A document summary with the repository it belongs to. */
export type ProjectGitHubDocument = GitHubStoredDocumentSummary & {
  /** Repository ID. */
  repositoryId: string
}

/**
 * Lists the stored documents, without their text, of the repositories linked to one Project that
 * the caller may read (ADR 0133). A repository whose link changed during the read is left out.
 *
 * @param dependencies - Links and copies.
 * @param dependencies.links - Repository links.
 * @param dependencies.store - Copies.
 * @param workspaceId - Workspace.
 * @param project - Team and Project.
 * @param project.teamId - Team that owns the Project.
 * @param project.projectId - Project.
 * @param reader - Caller's read check.
 * @returns The documents.
 */
export async function listProjectGitHubDocuments(
  dependencies: { links: GitHubIntegrationStore, store: GitHubActivityStore },
  workspaceId: string,
  project: { teamId: string, projectId: string },
  reader: GitHubActivityReader,
): Promise<ProjectGitHubDocument[]> {
  const links = (await dependencies.links.listRepositoryLinks(workspaceId))
    .filter((link) => link.teamId === project.teamId && link.projectId === project.projectId)
    .sort((left, right) => left.repositoryId.localeCompare(right.repositoryId))
    .slice(0, PROJECT_REPOSITORY_LIMIT)
  const documents: ProjectGitHubDocument[] = []
  for (const link of links) {
    if (!await reader.canReadLink(link)) continue
    const summaries = await dependencies.store.listRepositoryDocumentSummaries(workspaceId, link.repositoryId)
    const latest = await dependencies.links.getRepositoryLink(workspaceId, link.repositoryId)
    if (latest?.revision !== link.revision) continue
    documents.push(...summaries.map((summary) => ({ ...summary, repositoryId: link.repositoryId })))
  }
  return documents
}
