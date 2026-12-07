import type {
  AiPlanningStatusUpdateDraft,
  CanonicalWorkItem,
  PlanningHealth,
  PlanningRisk,
  PlanningUpdateState,
  ProjectRaidSeverity,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import type { ProjectTabSlug } from '../../shared/routing/paths'
import { resolveWorkflowStatusCategory } from '../../work-items/model/workItemDisplay'
import { PROJECT_ATTENTION_BUDGET_PERCENT, PROJECT_ATTENTION_DELAY_DAYS } from './projectAttention'
import type {
  ProjectOverviewAgentRuns,
  ProjectOverviewRaid,
  ProjectOverviewSchedule,
  ProjectOverviewWorkItemSummary,
} from './projectOverview'

/** Severities of open risks and issues, most severe first, as the draft's risk level reads them. */
const DRAFT_RISK_ORDER: readonly ProjectRaidSeverity[] = ['critical', 'high', 'medium', 'low']

/** In-progress Work Items listed under the overview's current activity. */
export const PROJECT_OVERVIEW_ACTIVITY_LIMIT = 6

/** A problem the overview collects from the Project's own records, with the tab that resolves it. */
export type ProjectOverviewProblem =
  | {
      /** Discriminator: the baseline delay crosses the list threshold. */
      kind: 'delay'
      /** Largest delay against the baseline, in days. */
      days: number
      /** Tab where the delayed work is planned. */
      tab: 'plan'
    }
  | {
      /** Discriminator: budget consumption crosses the list threshold. */
      kind: 'budget'
      /** Budget consumed so far, in percent. */
      percent: number
      /** Tab that shows the budget and costs. */
      tab: 'budget'
    }
  | {
      /** Discriminator: the weekly update is overdue or old, the list's update threshold. */
      kind: 'update'
      /** Freshness of the latest update. */
      state: Extract<PlanningUpdateState, 'overdue' | 'stale'>
      /** The overview itself holds this week's draft. */
      tab: 'overview'
    }
  | {
      /** Discriminator: open Work Items whose due date has passed. */
      kind: 'overdue'
      /** Number of such Work Items. */
      count: number
      /** Tab where the Work Items are planned. */
      tab: 'plan'
    }
  | {
      /** Discriminator: open Work Items blocked by another open Work Item. */
      kind: 'blocked'
      /** Number of such Work Items. */
      count: number
      /** Tab where the Work Items are planned. */
      tab: 'plan'
    }
  | {
      /** Discriminator: open risks or issues of high or critical severity. */
      kind: 'risk'
      /** Number of such open entries, before the overview's display limit. */
      count: number
      /** Highest severity among them. */
      severity: Extract<ProjectRaidSeverity, 'critical' | 'high'>
      /** Tab that hosts the Project log until the records tab has its own screen. */
      tab: 'plan'
    }
  | {
      /** Discriminator: change requests waiting for a decision. */
      kind: 'decision'
      /** Number of such change requests. */
      count: number
      /** Tab that hosts the Project log until the records tab has its own screen. */
      tab: 'plan'
    }
  | {
      /** Discriminator: open log entries whose review date has passed. */
      kind: 'review'
      /** Number of such entries. */
      count: number
      /** Tab that hosts the Project log until the records tab has its own screen. */
      tab: 'plan'
    }
  | {
      /** Discriminator: Work Items whose latest Agent Run failed or stalled. */
      kind: 'agent'
      /** Work Items whose latest run failed. */
      failed: number
      /** Work Items whose run stalled. */
      stalled: number
      /** Agent Runs open on the Team's Factory board, not on a Project tab. */
      tab: 'factory'
    }

/** Destination of a problem: a Project tab, or the Team's Factory board for Agent Runs. */
export type ProjectOverviewProblemTarget = ProjectTabSlug | 'factory'

/** What {@link listProjectOverviewProblems} reads; each source is absent until it is read. */
export type ProjectOverviewProblemSources = {
  /** Largest delay against the schedule baseline, in days. */
  maxDelayDays?: number | undefined
  /** Budget consumed so far, in percent; absent when hidden from the reader or unset. */
  budgetPercent?: number | undefined
  /** Freshness of the latest update. */
  updateState?: PlanningUpdateState | undefined
  /** Work Item counts. */
  workItems?: ProjectOverviewWorkItemSummary | undefined
  /** Project log summary. */
  raid?: ProjectOverviewRaid | undefined
  /** Agent Run lane counts, when Software factory is on. */
  agentRuns?: ProjectOverviewAgentRuns | undefined
}

/**
 * Collects the Project's problems from what the overview read, strongest first: the list's
 * thresholds (delay, budget, update), then late and blocked work, the Project log, and Agent Runs.
 *
 * @param sources - What the overview read.
 * @returns The problems, each with the tab that resolves it.
 */
export function listProjectOverviewProblems(sources: ProjectOverviewProblemSources): ProjectOverviewProblem[] {
  const problems: ProjectOverviewProblem[] = []
  const { agentRuns, budgetPercent, maxDelayDays, raid, updateState, workItems } = sources
  if (maxDelayDays !== undefined && maxDelayDays >= PROJECT_ATTENTION_DELAY_DAYS) {
    problems.push({ kind: 'delay', days: maxDelayDays, tab: 'plan' })
  }
  if (budgetPercent !== undefined && budgetPercent >= PROJECT_ATTENTION_BUDGET_PERCENT) {
    problems.push({ kind: 'budget', percent: budgetPercent, tab: 'budget' })
  }
  if (updateState === 'overdue' || updateState === 'stale') {
    problems.push({ kind: 'update', state: updateState, tab: 'overview' })
  }
  if (workItems && workItems.overdueCount > 0) problems.push({ kind: 'overdue', count: workItems.overdueCount, tab: 'plan' })
  if (workItems && workItems.blockedCount > 0) problems.push({ kind: 'blocked', count: workItems.blockedCount, tab: 'plan' })
  if (raid) {
    // The attention list is sorted most severe first, so its first entry gives the highest severity
    // even when the list is cut; the count comes from every open entry.
    const highest = raid.attention[0]?.severity === 'critical' ? 'critical' : 'high'
    if (raid.severeOpenCount > 0) problems.push({ kind: 'risk', count: raid.severeOpenCount, severity: highest, tab: 'plan' })
    if (raid.pendingDecisionCount > 0) problems.push({ kind: 'decision', count: raid.pendingDecisionCount, tab: 'plan' })
    if (raid.overdueReviewCount > 0) problems.push({ kind: 'review', count: raid.overdueReviewCount, tab: 'plan' })
  }
  if (agentRuns && (agentRuns.laneCounts.failed > 0 || agentRuns.laneCounts.stalled > 0)) {
    problems.push({ kind: 'agent', failed: agentRuns.laneCounts.failed, stalled: agentRuns.laneCounts.stalled, tab: 'factory' })
  }
  return problems
}

/** Tells whether a problem crosses one of the list's thresholds, so the overview shows it strongly. */
export function isProjectOverviewThresholdProblem(problem: ProjectOverviewProblem): boolean {
  return problem.kind === 'delay' || problem.kind === 'budget' || problem.kind === 'update'
}

/** One in-progress Work Item under the overview's current activity. */
export type ProjectOverviewActivityItem = {
  /** Work Item ID. */
  id: string
  /** Short reference such as `ABC-123`, when the Work Item has one. */
  key?: string
  /** Title. */
  title: string
  /** Assignee's display name, when known. */
  assigneeName?: string
  /** Instant of the latest change. */
  updatedAt: string
}

/** Work Items being worked on now, most recently changed first. */
export type ProjectOverviewActivity = {
  /** In-progress Work Items within the overview limit. */
  items: ProjectOverviewActivityItem[]
  /** In-progress Work Items left out because of the limit. */
  hiddenCount: number
}

/**
 * Picks the Project's in-progress Work Items, most recently changed first.
 *
 * @param workItems - Work Items of the Project.
 * @param teamId - Team that owns the Project.
 * @param limit - Most Work Items to list.
 * @returns The listed Work Items and how many were left out.
 */
export function selectProjectOverviewActivity(
  workItems: readonly CanonicalWorkItem[],
  teamId: string,
  limit = PROJECT_OVERVIEW_ACTIVITY_LIMIT,
): ProjectOverviewActivity {
  const started = workItems
    .filter((workItem) => workItem.teamId === teamId && resolveWorkflowStatusCategory(workItem) === 'started')
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
  return {
    items: started.slice(0, limit).map((workItem) => ({
      id: workItem.id,
      ...(workItem.key ? { key: workItem.key } : {}),
      title: workItem.title,
      ...(workItem.assigneeName ? { assigneeName: workItem.assigneeName } : {}),
      updatedAt: workItem.updatedAt,
    })),
    hiddenCount: Math.max(0, started.length - limit),
  }
}

/** Phrases the draft is written in, so the draft follows the reader's locale. */
export type ProjectOverviewDraftPhrases = {
  /** Progress sentence; `{done}`, `{total}`, and `{percent}` are replaced. */
  progress: string
  /** Sentence for in-progress Work Items; `{count}` is replaced. */
  inProgress: string
  /** Sentence for the largest baseline delay; `{days}` is replaced. */
  delay: string
  /** Sentence for late Work Items; `{count}` is replaced. */
  overdue: string
  /** Sentence for blocked Work Items; `{count}` is replaced. */
  blocked: string
  /** Bullet for one open risk or issue; `{title}` is replaced. */
  riskItem: string
  /** Sentence when no risk or issue is open. */
  noRisk: string
  /** Sentence for change requests waiting for a decision; `{count}` is replaced. */
  pendingDecisions: string
  /** Bullet for one recent decision; `{title}` is replaced. */
  decisionItem: string
  /** Sentence when nothing was decided recently and nothing waits. */
  noDecision: string
  /** Request for help with blocked work; `{count}` is replaced. */
  helpBlocked: string
  /** Next action that names the nearest schedule item; `{title}` and `{date}` are replaced. */
  nextMilestone: string
}

/** Message keys of the phrases this week's update is drafted in. */
const draftPhraseKeys: Record<keyof ProjectOverviewDraftPhrases, MessageKey> = {
  progress: 'projects.overview.draft.progress',
  inProgress: 'projects.overview.draft.inProgress',
  delay: 'projects.overview.draft.delay',
  overdue: 'projects.overview.draft.overdue',
  blocked: 'projects.overview.draft.blocked',
  riskItem: 'projects.overview.draft.riskItem',
  noRisk: 'projects.overview.draft.noRisk',
  pendingDecisions: 'projects.overview.draft.pendingDecisions',
  decisionItem: 'projects.overview.draft.decisionItem',
  noDecision: 'projects.overview.draft.noDecision',
  helpBlocked: 'projects.overview.draft.helpBlocked',
  nextMilestone: 'projects.overview.draft.nextMilestone',
}

/**
 * Resolves the phrases of the drafted update in the reader's locale.
 *
 * @param t - Translator.
 * @returns The phrases.
 */
export function createProjectOverviewDraftPhrases(t: (key: MessageKey) => string): ProjectOverviewDraftPhrases {
  return {
    progress: t(draftPhraseKeys.progress),
    inProgress: t(draftPhraseKeys.inProgress),
    delay: t(draftPhraseKeys.delay),
    overdue: t(draftPhraseKeys.overdue),
    blocked: t(draftPhraseKeys.blocked),
    riskItem: t(draftPhraseKeys.riskItem),
    noRisk: t(draftPhraseKeys.noRisk),
    pendingDecisions: t(draftPhraseKeys.pendingDecisions),
    decisionItem: t(draftPhraseKeys.decisionItem),
    noDecision: t(draftPhraseKeys.noDecision),
    helpBlocked: t(draftPhraseKeys.helpBlocked),
    nextMilestone: t(draftPhraseKeys.nextMilestone),
  }
}

/** What {@link draftProjectOverviewUpdate} writes the week's update from. */
export type ProjectOverviewDraftSources = {
  /** Work Item counts. */
  workItems?: ProjectOverviewWorkItemSummary | undefined
  /** Project log summary. */
  raid?: ProjectOverviewRaid | undefined
  /** Phases, Milestones, and Releases, nearest forecast end first. */
  schedule?: ProjectOverviewSchedule | undefined
  /** Problems collected for the overview. */
  problems: readonly ProjectOverviewProblem[]
  /** Whether a source was read only in part, so finding no problem does not mean on track. */
  isIncomplete?: boolean | undefined
  /** Phrases in the reader's locale. */
  phrases: ProjectOverviewDraftPhrases
}

/**
 * Drafts this week's update from the Project's own records. The draft only proposes: the manager
 * reads it, edits what is wrong, and publishes it.
 *
 * Health is off track when a threshold is crossed, at risk when any other problem was found, and
 * on track otherwise. Risk follows the most severe open risk or issue.
 *
 * @param sources - Records and phrases.
 * @returns A draft for the update composer.
 */
export function draftProjectOverviewUpdate(sources: ProjectOverviewDraftSources): AiPlanningStatusUpdateDraft {
  const { isIncomplete = false, phrases, problems, raid, schedule, workItems } = sources
  const summary: string[] = []
  if (workItems && workItems.totalCount > 0) {
    summary.push(fill(phrases.progress, { done: workItems.doneCount, total: workItems.totalCount, percent: workItems.completionRate }))
    if (workItems.inProgressCount > 0) summary.push(fill(phrases.inProgress, { count: workItems.inProgressCount }))
  }
  for (const problem of problems) {
    if (problem.kind === 'delay') summary.push(fill(phrases.delay, { days: problem.days }))
    if (problem.kind === 'overdue') summary.push(fill(phrases.overdue, { count: problem.count }))
  }
  const blocked = problems.find((problem) => problem.kind === 'blocked')
  const decisions = [
    ...(raid && raid.pendingDecisionCount > 0 ? [fill(phrases.pendingDecisions, { count: raid.pendingDecisionCount })] : []),
    ...(raid?.recentDecisions ?? []).map((decision) => fill(phrases.decisionItem, { title: decision.title })),
  ]
  const nextItem = schedule?.items.find((item) => item.status !== 'completed' && item.status !== 'canceled')
  return {
    health: resolveDraftHealth(problems, isIncomplete),
    risk: resolveDraftRisk(raid),
    summary: summary.join('\n'),
    riskSummary: raid && raid.attention.length > 0
      ? raid.attention.map((item) => fill(phrases.riskItem, { title: item.title })).join('\n')
      : phrases.noRisk,
    decisionSummary: decisions.length > 0 ? decisions.join('\n') : phrases.noDecision,
    helpNeeded: blocked && blocked.kind === 'blocked' ? fill(phrases.helpBlocked, { count: blocked.count }) : '',
    nextAction: nextItem ? fill(phrases.nextMilestone, { title: nextItem.title, date: nextItem.forecastEndDate }) : '',
    confidence: 'medium',
    citationIds: [],
  }
}

/**
 * Proposes the health of the draft from the problems found.
 *
 * @param problems - Problems collected for the overview.
 * @param isIncomplete - Whether a source was read only in part.
 * @returns Off track for a crossed threshold, at risk for any other problem, on track otherwise, or unknown when a source was read only in part.
 */
function resolveDraftHealth(problems: readonly ProjectOverviewProblem[], isIncomplete: boolean): PlanningHealth {
  if (problems.some((problem) => problem.kind === 'delay' || problem.kind === 'budget')) return 'off-track'
  if (problems.some((problem) => problem.kind !== 'update')) return 'at-risk'
  return isIncomplete ? 'unknown' : 'on-track'
}

/**
 * Proposes the risk level of the draft from the most severe open risk or issue.
 *
 * @param raid - Project log summary, when read.
 * @returns The most severe level, or none when no risk or issue is open.
 */
function resolveDraftRisk(raid: ProjectOverviewRaid | undefined): PlanningRisk {
  const severities = new Set(raid?.attention.map((item) => item.severity) ?? [])
  for (const severity of DRAFT_RISK_ORDER) {
    if (severities.has(severity)) return severity
  }
  return 'none'
}

/**
 * Replaces `{name}` placeholders in a phrase.
 *
 * @param phrase - Phrase with placeholders.
 * @param values - Values by placeholder name.
 * @returns The phrase with every known placeholder replaced.
 */
function fill(phrase: string, values: Readonly<Record<string, string | number>>): string {
  return phrase.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name]
    return value === undefined ? match : String(value)
  })
}
