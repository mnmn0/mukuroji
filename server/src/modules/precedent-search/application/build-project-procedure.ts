import type {
  PlanningHealth,
  ProjectPrecedentDecision,
  ProjectPrecedentDeliverable,
  ProjectPrecedentMember,
  ProjectPrecedentStep,
  ProjectPrecedentStumble,
  ProjectPrecedentUnplaced,
  ProjectPrecedentUpdate,
  ProjectPrecedentWorkItem,
  ProjectRaidEntryKind,
  WorkflowStatusCategory,
} from '@mukuroji/contracts'
import { projectTaskHref } from './precedent-hrefs'

/** One readable Work Item of the Project, in WBS (depth-first) order. */
export type ProcedureWorkItemSource = {
  /** Work Item ID. */
  id: string
  /** Title. */
  title: string
  /** Parent Work Item ID among the Project's readable Work Items, or `null` at the top. */
  parentId: string | null
  /** WBS number. */
  wbsNumber: string
  /** Status category. */
  statusCategory: WorkflowStatusCategory
  /** Actual start date in `YYYY-MM-DD`, when recorded. */
  actualStartDate?: string
  /** Actual end date in `YYYY-MM-DD`, when recorded. */
  actualEndDate?: string
  /** Member key of the accountable owner. */
  assigneeKey: string
  /** Display name stored on the Work Item for the owner, when known. */
  assigneeName?: string
  /** Member keys of the contributors. */
  contributorKeys: string[]
  /** Whether the Work Item kept at least one acceptance criterion. */
  hasAcceptanceCriteria: boolean
}

/** A decision of the Project log. */
export type ProcedureDecisionSource = ProjectPrecedentDecision & {
  /** Work Items the decision concerns. */
  relatedWorkItemIds: readonly string[]
  /** Members who made the decision. */
  deciderKeys: readonly string[]
}

/** A risk, issue, or change request of the Project log. */
export type ProcedureStumbleSource = {
  /** Entry ID. */
  id: string
  /** Kind of the entry. */
  kind: ProjectRaidEntryKind
  /** Short name. */
  title: string
  /** How it was handled. */
  response?: string
  /** When it was recorded, as an ISO timestamp. */
  createdAt: string
  /** Work Items the entry affects. */
  relatedWorkItemIds: readonly string[]
  /** Member responsible for the entry. */
  ownerKey?: string
}

/** A status update of the Project. */
export type ProcedureUpdateSource = {
  /** Update ID. */
  id: string
  /** When it was published, as an ISO timestamp. */
  createdAt: string
  /** Reported health. */
  health: PlanningHealth
  /** What the update said. */
  summary: string
}

/** A link left on a Work Item. */
export type ProcedureLinkSource = {
  /** URL. */
  url: string
  /** Display title. */
  title?: string
}

/** A Workspace member as the procedure shows them. */
export type ProcedureMemberSource = {
  /** Display name. */
  name?: string
  /** Whether the member is still in the Workspace. */
  active: boolean
}

/** Everything the procedure is built from. */
export type ProcedureSources = {
  /** Team ID. */
  teamId: string
  /** Project ID. */
  projectId: string
  /** The Project's readable Work Items in WBS order. */
  workItems: readonly ProcedureWorkItemSource[]
  /** Decisions of the Project, withdrawn ones left out by the caller. */
  decisions: readonly ProcedureDecisionSource[]
  /** Risks, issues, and change requests of the Project. */
  stumbles: readonly ProcedureStumbleSource[]
  /** Status updates of the Project. */
  updates: readonly ProcedureUpdateSource[]
  /** Links by Work Item ID; a Work Item that was not read has no entry. */
  links: ReadonlyMap<string, readonly ProcedureLinkSource[]>
  /** Workspace members by lower-cased member key. */
  members: ReadonlyMap<string, ProcedureMemberSource>
}

/** The procedure built from the sources. */
export type ProjectProcedure = {
  /** Steps in the order they were carried out. */
  steps: ProjectPrecedentStep[]
  /** Records that fit no single step. */
  unplaced: ProjectPrecedentUnplaced
  /** Members who worked on the Project. */
  members: ProjectPrecedentMember[]
}

/** Pull request or merge request addresses of GitHub and GitLab. */
const PULL_REQUEST_URL = /^https?:\/\/(?:github\.com\/[^/]+\/[^/]+\/pull|gitlab\.com\/.+\/-\/merge_requests)\/\d+(?:[/?#]|$)/u

/** A step while it is assembled, with the IDs of its Work Items. */
type DraftStep = {
  /** The step returned. */
  step: ProjectPrecedentStep
  /** Work Items of the step, head included. */
  ids: ReadonlySet<string>
  /** Position of the head in WBS order, the tie-breaker of the order. */
  position: number
}

/**
 * Rebuilds a past Project's procedure from its WBS, actual dates, decisions, issues, and updates.
 *
 * The tops of the WBS are the steps; when the Project has a single top, its children are. Steps
 * run in order of their actual start, then WBS order. A decision or log entry goes to the step of
 * the Work Items it names, otherwise to the step whose actual dates hold its date; a status update
 * goes by date only. Dates are compared as UTC calendar days.
 *
 * @param sources - The Project's records.
 * @returns The steps, the records that fit no step, and the members.
 */
export function buildProjectProcedure(sources: ProcedureSources): ProjectProcedure {
  const drafts = draftSteps(sources)
  const stepped = new Set(drafts.flatMap((draft) => [...draft.ids]))
  const unplaced: ProjectPrecedentUnplaced = {
    stumbles: [],
    decisions: [],
    updates: [],
    deliverables: sources.workItems
      .filter((workItem) => !stepped.has(workItem.id))
      .flatMap((workItem) => toDeliverables(sources, workItem.id)),
  }

  for (const decision of [...sources.decisions].sort((left, right) => left.decidedAt.localeCompare(right.decidedAt))) {
    const target = findStep(drafts, decision.relatedWorkItemIds, decision.decidedAt)
    const entry: ProjectPrecedentDecision = {
      id: decision.id,
      title: decision.title,
      ...(decision.rationale ? { rationale: decision.rationale } : {}),
      decidedAt: decision.decidedAt,
    }
    const list = target?.step.decisions ?? unplaced.decisions
    list.push(entry)
  }
  for (const stumble of [...sources.stumbles].sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
    const target = findStep(drafts, stumble.relatedWorkItemIds, stumble.createdAt)
    const entry: ProjectPrecedentStumble = {
      id: stumble.id,
      kind: stumble.kind,
      title: stumble.title,
      ...(stumble.response ? { response: stumble.response } : {}),
      createdAt: stumble.createdAt,
    }
    const list = target?.step.stumbles ?? unplaced.stumbles
    list.push(entry)
  }
  for (const update of [...sources.updates].sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
    const target = findStep(drafts, [], update.createdAt)
    const entry: ProjectPrecedentUpdate = {
      id: update.id,
      createdAt: update.createdAt,
      health: update.health,
      summary: update.summary,
    }
    const list = target?.step.updates ?? unplaced.updates
    list.push(entry)
  }

  return { steps: drafts.map((draft) => draft.step), unplaced, members: listMembers(sources) }
}

/**
 * Splits the Project's Work Items into steps, ordered as they were carried out.
 *
 * @param sources - The Project's records.
 * @returns The steps with their Work Item IDs.
 */
function draftSteps(sources: ProcedureSources): DraftStep[] {
  const { workItems } = sources
  const tops = workItems.filter((workItem) => workItem.parentId === null)
  const [onlyTop] = tops
  const heads = tops.length === 1 && onlyTop && workItems.some((workItem) => workItem.parentId === onlyTop.id)
    ? workItems.filter((workItem) => workItem.parentId === onlyTop.id)
    : tops
  const drafts = heads.map((head): DraftStep => {
    const position = workItems.indexOf(head)
    const subtree = readSubtree(workItems, position)
    const descendants = subtree.slice(1)
    const done = (descendants.length > 0 ? descendants : subtree).map((workItem) => toDone(sources, workItem))
    const starts = subtree.flatMap((workItem) => workItem.actualStartDate ? [workItem.actualStartDate] : [])
    const ends = subtree.flatMap((workItem) => workItem.actualEndDate ? [workItem.actualEndDate] : [])
    const actualStartDate = starts.sort()[0]
    const actualEndDate = ends.sort().at(-1)
    return {
      position,
      ids: new Set(subtree.map((workItem) => workItem.id)),
      step: {
        workItemId: head.id,
        wbsNumber: head.wbsNumber,
        title: head.title,
        href: projectTaskHref(sources.teamId, sources.projectId, head.id),
        ...(actualStartDate ? { actualStartDate } : {}),
        ...(actualEndDate ? { actualEndDate } : {}),
        done,
        stumbles: [],
        decisions: [],
        deliverables: subtree.flatMap((workItem) => toDeliverables(sources, workItem.id)),
        updates: [],
      },
    }
  })
  return drafts.sort((left, right) => {
    const leftStart = left.step.actualStartDate
    const rightStart = right.step.actualStartDate
    if (leftStart && rightStart && leftStart !== rightStart) return leftStart.localeCompare(rightStart)
    if (leftStart && !rightStart) return -1
    if (!leftStart && rightStart) return 1
    return left.position - right.position
  })
}

/**
 * Reads a Work Item and its descendants by the retained parent links, so a Work Item whose
 * parent could not be read is not taken for a descendant of whatever precedes it.
 *
 * @param workItems - Work Items in depth-first order, each parent before its children.
 * @param position - Position of the head.
 * @returns The head followed by its descendants, in WBS order.
 */
function readSubtree(workItems: readonly ProcedureWorkItemSource[], position: number): ProcedureWorkItemSource[] {
  const head = workItems[position]
  if (!head) return []
  const ids = new Set([head.id])
  const subtree = [head]
  for (const workItem of workItems.slice(position + 1)) {
    if (workItem.parentId === null || !ids.has(workItem.parentId)) continue
    ids.add(workItem.id)
    subtree.push(workItem)
  }
  return subtree
}

/**
 * Describes one Work Item of a step.
 *
 * @param sources - The Project's records.
 * @param workItem - Work Item.
 * @returns What the step shows of it.
 */
function toDone(sources: ProcedureSources, workItem: ProcedureWorkItemSource): ProjectPrecedentWorkItem {
  return {
    workItemId: workItem.id,
    title: workItem.title,
    href: projectTaskHref(sources.teamId, sources.projectId, workItem.id),
    statusCategory: workItem.statusCategory,
    ...(workItem.actualStartDate ? { actualStartDate: workItem.actualStartDate } : {}),
    ...(workItem.actualEndDate ? { actualEndDate: workItem.actualEndDate } : {}),
    ...(isAgentReady(sources, workItem) ? { agentReady: true as const } : {}),
  }
}

/**
 * Tells whether a Work Item kept what an agent needs to redo it: it was completed, and it has
 * acceptance criteria and a pull request that shows what done looked like.
 *
 * @param sources - The Project's records.
 * @param workItem - Work Item.
 * @returns Whether it can be handed to an agent next time.
 */
function isAgentReady(sources: ProcedureSources, workItem: ProcedureWorkItemSource): boolean {
  return workItem.statusCategory === 'completed' &&
    workItem.hasAcceptanceCriteria &&
    (sources.links.get(workItem.id) ?? []).some((link) => PULL_REQUEST_URL.test(link.url))
}

/**
 * Lists the links left on one Work Item.
 *
 * @param sources - The Project's records.
 * @param workItemId - Work Item ID.
 * @returns The links as deliverables.
 */
function toDeliverables(sources: ProcedureSources, workItemId: string): ProjectPrecedentDeliverable[] {
  return (sources.links.get(workItemId) ?? []).map((link) => ({
    url: link.url,
    ...(link.title ? { title: link.title } : {}),
    workItemId,
  }))
}

/**
 * Finds the step a record belongs to: the first step holding a named Work Item, otherwise the
 * first step whose actual dates hold the record's day.
 *
 * @param drafts - Steps in order.
 * @param workItemIds - Work Items the record names.
 * @param timestamp - ISO timestamp of the record.
 * @returns The step, or `undefined` when none fits.
 */
function findStep(drafts: readonly DraftStep[], workItemIds: readonly string[], timestamp: string): DraftStep | undefined {
  const named = drafts.find((draft) => workItemIds.some((id) => draft.ids.has(id)))
  if (named) return named
  const day = timestamp.slice(0, 10)
  return drafts.find(({ step }) => step.actualStartDate !== undefined && step.actualStartDate <= day &&
    day <= (step.actualEndDate ?? step.actualStartDate))
}

/**
 * Lists the members who owned or contributed to the Project's Work Items, decided, or owned a log
 * entry, those still in the Workspace first.
 *
 * @param sources - The Project's records.
 * @returns The members.
 */
function listMembers(sources: ProcedureSources): ProjectPrecedentMember[] {
  const workItemsByMember = new Map<string, Set<string>>()
  const storedNames = new Map<string, string>()
  /** Records a member, with the Work Item they worked on when there is one. */
  const add = (memberKey: string | undefined, workItemId?: string) => {
    const key = memberKey?.trim().toLowerCase()
    if (!key) return
    const workItems = workItemsByMember.get(key) ?? new Set<string>()
    if (workItemId) workItems.add(workItemId)
    workItemsByMember.set(key, workItems)
  }
  for (const workItem of sources.workItems) {
    add(workItem.assigneeKey, workItem.id)
    const assigneeName = workItem.assigneeName?.trim()
    if (assigneeName) storedNames.set(workItem.assigneeKey.trim().toLowerCase(), assigneeName)
    for (const contributor of workItem.contributorKeys) add(contributor, workItem.id)
  }
  for (const decision of sources.decisions) for (const decider of decision.deciderKeys) add(decider)
  for (const stumble of sources.stumbles) add(stumble.ownerKey)

  return [...workItemsByMember].map(([memberKey, workItems]): ProjectPrecedentMember => {
    const member = sources.members.get(memberKey)
    const name = member?.name ?? storedNames.get(memberKey)
    return { memberKey, ...(name ? { name } : {}), active: member?.active ?? false, workItemCount: workItems.size }
  }).sort((left, right) =>
    Number(right.active) - Number(left.active) ||
    right.workItemCount - left.workItemCount ||
    (left.name ?? left.memberKey).localeCompare(right.name ?? right.memberKey))
}
