import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type {
  AiAssistanceCitation,
  AiSummaryDraft,
  CuratedContextSource,
} from '@mukuroji/contracts'
import { MarkdownAttachmentReactContext } from '../../files/ui/markdownAttachmentContext'
import type { FileArtifactsController } from '../../files/mutations/useFileArtifacts'
import { createTranslator, type Locale, type MessageKey } from '../../shared/i18n/i18n'
import { WatchIcon } from '../../shared/ui/icons'
import type { WorkspaceMember } from '../../workspace/api'
import type { IssueCollaborationController } from '../mutations/useIssueCollaboration'
import type { TeamIssueActivityEvent, TeamIssueComment } from '../api'
import {
  issueCollaborationTabs,
  resolveIssueCollaborationTabTarget,
  type IssueCollaborationRoute,
  type IssueCollaborationTab,
} from '../model/collaborationTabs'
import {
  createActivityContextSource,
  isAiSummaryAdoptionCurrent,
  type IssueContextDraft,
} from '../model/contextDrafts'
import {
  createIssueSourceEntries,
  resolveIssueSourceFocus,
  type IssueSourceTarget,
} from '../model/contextSources'
import { formatAiSummaryContextBody } from '../model/aiSummaryContextBody'
import { IssueConversationTab } from './IssueConversationTab'
import { IssueDecisionsTab } from './IssueDecisionsTab'
import { IssueSourcesTab } from './IssueSourcesTab'
import type { WorkItemTimelineRecords } from '../queries/useWorkItemTimelineRecords'
import type { ProjectRiskPromotion } from '../../projects/mutations/usePromoteProjectRisk'

/**
 * Feature-owned Brief slot for an optional Work Item collaboration tab.
 *
 * The slot is supplied only after the parent route has resolved the current
 * viewer's permission-safe context and keeps feature composition outside this
 * domain panel.
 */
export type IssueSummaryAiAssistance = {
  /** Stable source-and-revision key owned by the feature composition boundary. */
  sessionKey: string
  /**
   * Renders the feature-owned Brief assistant and receives a local draft callback.
   * Passing an undefined callback hides adoption when the existing editor cannot create.
   */
  renderBrief: (
    onAdopt: ((draft: AiSummaryDraft, citations: readonly AiAssistanceCitation[]) => void) | undefined,
    onOperationPendingChange: IssueSummaryAiOperationPendingChange | undefined,
  ) => ReactNode
}

/** Reports an AI operation state together with the Brief session that started it. */
export type IssueSummaryAiOperationPendingChange = (
  sessionKey: string,
  pending: boolean,
) => void

/** Tracks one mounted Brief session's in-flight operation state. */
type AiSummaryOperationPendingState = {
  /** Brief source-and-revision key that owns the operation. */
  sessionKey: string
  /** Whether that session currently has a generation, decision, or feedback request. */
  pending: boolean
}

/** Exposes the session-aware operation guard used by adjacent promotion flows. */
type AiSummaryOperationPendingController = {
  /** Whether the currently rendered Brief session has an active operation. */
  isPending: boolean
  /** Receives operation transitions from a keyed Brief assistant. */
  report: IssueSummaryAiOperationPendingChange
}

/**
 * Props for the Work Item collaboration panel.
 *
 * The panel owns presentation and local draft promotion while existing
 * collaboration controllers remain the only mutation boundary.
 */
export type IssueCollaborationPanelProps = {
  /** Optional AI summary access; omission removes the Brief tab and its source from markup. */
  aiAssistance?: IssueSummaryAiAssistance
  /** Adds a curated risk to the Work Item's Project log; absent when the Work Item has no Project. */
  riskPromotion?: ProjectRiskPromotion
  /** Locale used for all collaboration messages. */
  locale: Locale
  /** Workspace members used for mentions, actors, and presence. */
  members: WorkspaceMember[]
  /** Current Workspace member key. */
  currentMemberKey?: string
  /** Existing conversation, watch, presence, and activity controller. */
  controller: IssueCollaborationController
  /** Optional file controller used for comment attachments. */
  artifacts?: FileArtifactsController
  /** Reason the current viewer cannot mutate conversation content. */
  readOnlyMessage?: string
  /** Comment targeted by a notification deep link. */
  focusedCommentId?: string
  /** Root comment required to page toward a focused reply. */
  focusedRootCommentId?: string
  /** Route-owned collaboration state for this detail pane. */
  route?: IssueCollaborationRoute
  /** Optional initial tab for uncontrolled rendering. */
  defaultTab?: IssueCollaborationTab
  /** External document or chat source draft opened by an adjacent integration. */
  contextDraft?: IssueContextDraft
  /** Called after an externally supplied source draft is opened. */
  onContextDraftConsumed?: () => void
  /** Receives whether the mounted Brief assistant is performing an AI operation. */
  onAiSummaryOperationPendingChange?: (pending: boolean) => void
  /** Receives whether a root, reply, or edit composer has unsaved input. */
  onCommentDraftDirtyChange?: (isDirty: boolean) => void
  /** Optional outer layout class name. */
  className?: string
  /** Renders extra read-only details under a comment body, such as an agent report. */
  renderCommentDetails?: (comment: TeamIssueComment) => ReactNode
  /**
   * Identifies this Work Item's new-comment input, so an unsent comment survives an ended
   * session and comes back after the same account signs in again.
   */
  commentSessionDraftKey?: string
  /** Agent Runs and time entries the timeline places next to the comments, activity, and curated items. */
  timelineRecords?: WorkItemTimelineRecords
}

/**
 * Renders one detail-pane collaboration workspace with accessible section tabs.
 *
 * @remarks The optional Brief tab is permission-gated and its Add as draft
 * action opens the existing Decisions editor without writing a ledger entry.
 *
 * @param props - Collaboration data, locale, deep-link targets, and actions.
 * @returns The collaboration panel.
 */
export function IssueCollaborationPanel({
  aiAssistance,
  artifacts,
  className = '',
  commentSessionDraftKey,
  contextDraft: externalContextDraft,
  controller,
  currentMemberKey,
  defaultTab = 'conversation',
  focusedCommentId,
  focusedRootCommentId,
  locale,
  members,
  onContextDraftConsumed,
  onAiSummaryOperationPendingChange,
  onCommentDraftDirtyChange,
  readOnlyMessage,
  renderCommentDetails,
  riskPromotion,
  route,
  timelineRecords,
}: IssueCollaborationPanelProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const markdownAttachments = useMemo(
    () => artifacts ? { controller: artifacts, t } : undefined,
    [artifacts, t],
  )
  const [uncontrolledTab, setUncontrolledTab] = useState(defaultTab)
  const [promotedContextDraft, setPromotedContextDraft] =
    useState<IssueContextDraft>()
  const [selectedSource, setSelectedSource] = useState<IssueSourceTarget>()
  const [hasOverriddenDraftTab, setHasOverriddenDraftTab] = useState(false)
  const [hasConversationDraft, setHasConversationDraft] = useState(false)
  const [openedDecisionId, setOpenedDecisionId] = useState<string>()
  const contextDraft = externalContextDraft ?? promotedContextDraft
  const panelIdPrefix = useId()
  const aiAssistantSessionKey = aiAssistance?.sessionKey
  const contextController = useMemo(() => {
    if (!readOnlyMessage) return controller.context

    return {
      ...controller.context,
      capabilities: {
        ...controller.context.capabilities,
        canAcceptResolution: false,
        canCreate: false,
        canEdit: false,
        canReplace: false,
      },
    }
  }, [controller.context, readOnlyMessage])
  const visibleTabs = aiAssistance
    ? [...issueCollaborationTabs]
    : issueCollaborationTabs.filter((tab) => tab !== 'brief')
  const requestedTab = contextDraft && !hasOverriddenDraftTab
    ? 'decisions'
    : route?.collaborationTab ?? uncontrolledTab
  const selectedTab = requestedTab === 'brief' && !aiAssistance
    ? 'conversation'
    : requestedTab

  const {
    isPending: isAiSummaryOperationPending,
    report: handleAiSummaryOperationPendingChange,
  } = useAiSummaryOperationPendingController(
    aiAssistantSessionKey,
    onAiSummaryOperationPendingChange,
  )

  const handleAiSummaryAdopt = useAiSummaryAdoptionHandler(
    aiAssistantSessionKey,
    contextDraft,
    openAiSummaryDraft,
  )
  const uniquePresence = useMemo(
    () =>
      Array.from(
        new Map(
          controller.presence.map((presence) => [presence.memberKey, presence]),
        ).values(),
      ),
    [controller.presence],
  )
  const visiblePresence = uniquePresence.filter(
    (presence) => presence.memberKey !== currentMemberKey,
  )
  const threadCount = controller.comments.filter(
    (comment) => !comment.parentCommentId,
  ).length
  const tabCounts: Record<IssueCollaborationTab, number> = {
    brief: 0,
    conversation: threadCount,
    decisions: controller.context.items.length,
    sources: createIssueSourceEntries(controller.context.items).length,
  }
  const sourceFocus = resolveIssueSourceFocus(
    {
      contextItemId: route?.focusedContextItemId,
      kind: route?.focusedSourceKind,
      sourceId: route?.focusedSourceId,
    },
    route?.onCollaborationSourceChange ? undefined : selectedSource,
  )

  /**
   * Opens a human-curated editor backed by immutable source provenance.
   *
   * @param source - Comment or activity evidence captured by the caller.
   */
  function promoteSource(source: CuratedContextSource) {
    const nextDraft = { body: '', kind: 'context', source, title: '' } satisfies IssueContextDraft
    setPromotedContextDraft(nextDraft)
    setHasOverriddenDraftTab(false)
    if (route?.collaborationTab === undefined) {
      setUncontrolledTab('decisions')
    } else {
      route.onCollaborationTabChange?.('decisions')
    }
  }

  /**
   * Opens a context draft backed by one captured comment snapshot.
   *
   * @param comment - Permission-filtered comment selected by the viewer.
   */
  function promoteCommentSource(comment: TeamIssueComment) {
    const actorKey = comment.authorMemberKey
    const actor = members.find(
      (member) =>
        member.memberKey === actorKey ||
        member.id === actorKey ||
        member.email === actorKey,
    )
    const originalBody = comment.bodyMarkdown
    promoteSource({
      actor: {
        displayName: actor?.name?.trim() || actor?.email || actorKey,
        id: actorKey,
      },
      availability: comment.deletedAt ? 'deleted' : 'available',
      availabilityReason: comment.deletedAt
        ? t('collaboration.sources.commentDeletedReason')
        : undefined,
      capturedRevision: comment.version,
      containerId: comment.rootCommentId,
      kind: 'comment',
      occurredAt: comment.createdAt,
      originalBody,
      permalink: `?commentId=${encodeURIComponent(
        comment.id,
      )}&rootCommentId=${encodeURIComponent(comment.rootCommentId)}`,
      quote: originalBody
        ? {
            endOffset: originalBody.length,
            startOffset: 0,
            text: originalBody,
          }
        : undefined,
      sourceId: comment.id,
    })
  }

  /**
   * Opens a context draft backed by one canonical activity snapshot.
   *
   * @param event - Permission-filtered audit event selected by the viewer.
   */
  function promoteActivitySource(event: TeamIssueActivityEvent) {
    const actor = members.find(
      (member) =>
        member.memberKey === event.actorUserId ||
        member.id === event.actorUserId ||
        member.email === event.actorUserId,
    )
    promoteSource(
      createActivityContextSource(event, {
        displayName:
          actor?.name?.trim() || actor?.email || event.actorUserId,
        id: event.actorUserId,
      }),
    )
  }

  /** Opens an approved AI summary in the existing human-owned context editor. */
  function openAiSummaryDraft(
    draft: AiSummaryDraft,
    citations: readonly AiAssistanceCitation[],
  ) {
    const nextDraft = {
      body: formatAiSummaryContextBody(draft, citations, t),
      kind: 'context',
      title: t('ai.summary.contextDraftTitle'),
    } satisfies IssueContextDraft
    setPromotedContextDraft(nextDraft)
    setHasOverriddenDraftTab(false)
    if (route?.collaborationTab === undefined) {
      setUncontrolledTab('decisions')
    } else {
      route.onCollaborationTabChange?.('decisions')
    }
  }

  /**
   * Opens one curated item in the Decisions tab. A routed panel keeps the item in the URL, so
   * browser history and later links stay the owner of the focus.
   *
   * @param itemId - Curated item to focus.
   */
  function openDecision(itemId: string) {
    if (route?.onCollaborationDecisionChange) {
      if (contextDraft) setHasOverriddenDraftTab(true)
      route.onCollaborationDecisionChange(itemId)
      return
    }
    setOpenedDecisionId(itemId)
    selectTab('decisions')
  }

  /**
   * Selects a tab in controlled or uncontrolled mode.
   *
   * @param tab - Collaboration tab to display.
   */
  function selectTab(tab: IssueCollaborationTab) {
    if (contextDraft) setHasOverriddenDraftTab(true)
    if (route?.collaborationTab === undefined) setUncontrolledTab(tab)
    route?.onCollaborationTabChange?.(tab)
  }

  /**
   * Applies the WAI-ARIA tab keyboard convention and moves DOM focus.
   *
   * @param event - Keyboard event raised by a tab.
   * @param tab - Tab that currently owns focus.
   */
  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    tab: IssueCollaborationTab,
  ) {
    const target = resolveIssueCollaborationTabTarget(
      tab,
      event.key,
      visibleTabs,
    )
    if (!target) return

    event.preventDefault()
    selectTab(target)
    document.getElementById(createCollaborationTabId(panelIdPrefix, target))?.focus()
  }

  return (
    <MarkdownAttachmentReactContext.Provider value={markdownAttachments}>
    <section
      className={`border-t border-[var(--workbench-border)] bg-surface ${className}`}
      data-testid="issue-collaboration-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
        <div className="min-w-0">
          <h2 className="workbench-eyebrow text-[var(--workbench-muted)]">
            {t('collaboration.title')}
          </h2>
          {visiblePresence.length > 0 ? (
            <p
              className="mt-1.5 truncate text-xs font-medium text-[var(--workbench-muted)]"
              data-testid="collaboration-presence"
            >
              {t('collaboration.presence.viewing').replace(
                '{count}',
                String(visiblePresence.length),
              )}
            </p>
          ) : null}
        </div>
        {controller.watch ? (
          <button
            aria-pressed={controller.watch.subscribed}
            data-testid="issue-watch-toggle"
            className={`inline-flex min-h-[44px] items-center gap-2 rounded-md border px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-55 ${
              controller.watch.subscribed
                ? 'border-tone-72c9bf bg-tone-e5f7f4 text-fg-116b63'
                : 'border-[var(--workbench-border)] bg-surface text-[var(--workbench-muted)] hover:border-tone-99d7cf hover:text-[var(--workbench-text)]'
            }`}
            disabled={Boolean(readOnlyMessage) || !controller.capabilities.canWatch}
            onClick={() => void controller.toggleWatch()}
            title={formatWatchTitle(
              controller.watch.subscribed ? controller.watch.reasons : [],
              t,
            )}
            type="button"
          >
            <WatchIcon
              className="h-4 w-4 stroke-current stroke-[1.8] [stroke-linecap:round] [stroke-linejoin:round]"
              filled={controller.watch.subscribed}
            />
            {t(
              controller.watch.subscribed
                ? 'collaboration.watch.watching'
                : 'collaboration.watch.watch',
            )}
            <span className="text-[0.68rem] opacity-75">
              {controller.watch.watcherCount}
            </span>
          </button>
        ) : null}
      </div>

      {controller.watch?.subscribed && controller.watch.automatic ? (
        <p className="mx-5 -mt-2 mb-3 text-xs font-medium text-[var(--workbench-muted)]">
          {t('collaboration.watch.automatic')}
        </p>
      ) : null}
      {controller.watch?.projectSubscribed !== undefined &&
      controller.toggleProjectWatch ? (
        <div className="mx-5 -mt-2 mb-3">
          <button
            aria-pressed={controller.watch.projectSubscribed}
            className="min-h-[44px] text-xs font-semibold text-[var(--workbench-primary-text)] underline underline-offset-2 disabled:opacity-55"
            data-testid="project-watch-toggle"
            disabled={Boolean(readOnlyMessage) || !controller.capabilities.canWatch}
            onClick={() => void controller.toggleProjectWatch?.()}
            type="button"
          >
            {t(
              controller.watch.projectSubscribed
                ? 'collaboration.watch.projectWatchingButton'
                : 'collaboration.watch.projectWatch',
            )}{' '}
            ({controller.watch.projectWatcherCount ?? 0})
          </button>
        </div>
      ) : null}

      <div className="sticky top-0 z-10 border-y border-[var(--workbench-border)] bg-surface px-3">
        <div
          aria-label={t('collaboration.tabs.aria')}
          className="flex min-w-0 gap-0 overflow-x-auto"
          role="tablist"
        >
          {visibleTabs.map((tab) => (
            <button
              aria-controls={createCollaborationPanelId(panelIdPrefix)}
              aria-selected={selectedTab === tab}
              className={`relative inline-flex min-h-[44px] flex-none items-center gap-1.5 whitespace-nowrap px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--workbench-primary)] ${
                selectedTab === tab
                  ? 'text-[var(--workbench-primary-text)]'
                  : 'text-[var(--workbench-muted)] hover:text-[var(--workbench-text)]'
              }`}
              id={createCollaborationTabId(panelIdPrefix, tab)}
              key={tab}
              onClick={() => selectTab(tab)}
              onKeyDown={(event) => handleTabKeyDown(event, tab)}
              role="tab"
              tabIndex={selectedTab === tab ? 0 : -1}
              type="button"
            >
              {t(`collaboration.tabs.${tab}`)}
              {tab === 'brief' ? null : (
                <span className="text-[0.65rem] text-[var(--workbench-muted-soft)]">
                  {tabCounts[tab]}
                </span>
              )}
              {selectedTab === tab ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-3 bottom-0 h-0.5 bg-[var(--workbench-primary)]"
                />
              ) : null}
            </button>
          ))}
        </div>
      </div>

      <div
        aria-labelledby={createCollaborationTabId(panelIdPrefix, selectedTab)}
        id={createCollaborationPanelId(panelIdPrefix)}
        role="tabpanel"
      >
        {selectedTab === 'conversation' || hasConversationDraft ? (
          <div
            aria-hidden={selectedTab !== 'conversation'}
            className={selectedTab === 'conversation' ? undefined : 'hidden'}
          >
          <IssueConversationTab
            activityTimeline={{
              ...(timelineRecords ? { records: timelineRecords } : {}),
              onOpenDecision: openDecision,
              ...(selectedTab === 'conversation' && route?.focusedActivityEventId
                ? { focusedActivityEventId: route.focusedActivityEventId }
                : {}),
              ...(!readOnlyMessage && controller.context.capabilities.canCreate && !isAiSummaryOperationPending
                ? { onPromoteActivity: promoteActivitySource }
                : {}),
            }}
            artifacts={artifacts}
            renderCommentDetails={renderCommentDetails}
            {...(commentSessionDraftKey ? { sessionDraftKey: commentSessionDraftKey } : {})}
            canAcceptResolution={
              !readOnlyMessage && controller.context.capabilities.canAcceptResolution
            }
            controller={controller}
            currentMemberKey={currentMemberKey}
            focusedCommentId={selectedTab === 'conversation' ? focusedCommentId : undefined}
            focusedRootCommentId={selectedTab === 'conversation' ? focusedRootCommentId : undefined}
            hasResolutionError={controller.context.hasResolutionMutationError}
            locale={locale}
            members={members}
            onPromoteComment={
              !readOnlyMessage &&
              controller.context.capabilities.canCreate &&
              !isAiSummaryOperationPending
                ? promoteCommentSource
                : undefined
            }
            onSetAcceptedResolution={async (
              rootComment,
              sourceComment,
              summary,
            ) => {
              if (readOnlyMessage) return false

              const succeeded =
                await controller.context.setAcceptedResolution(
                  rootComment.id,
                  {
                    commentId: sourceComment.id,
                    expectedThreadVersion: rootComment.version,
                    summary,
                  },
              )
              if (succeeded) {
                try {
                  await controller.refresh()
                } catch (refreshError) {
                  console.error(
                    'Issue collaboration revalidation failed after accepted resolution:',
                    refreshError,
                  )
                }
              }
              return succeeded
            }}
            readOnlyMessage={readOnlyMessage}
            resolutionErrorStatus={
              controller.context.resolutionMutationErrorStatus
            }
            onDraftDirtyChange={(isDirty) => {
              setHasConversationDraft(isDirty)
              onCommentDraftDirtyChange?.(isDirty)
            }}
          />
          </div>
        ) : null}
        {aiAssistance && aiAssistantSessionKey ? (
          <div
            aria-hidden={selectedTab !== 'brief'}
            className={selectedTab === 'brief' ? 'px-5 py-5' : 'hidden'}
          >
            {aiAssistance.renderBrief(
              !readOnlyMessage &&
              controller.context.capabilities.canCreate &&
              !contextDraft
                ? handleAiSummaryAdopt
                : undefined,
              handleAiSummaryOperationPendingChange,
            )}
          </div>
        ) : null}
        {selectedTab === 'decisions' ? (
          <IssueDecisionsTab
            controller={contextController}
            decisionsTabId={createCollaborationTabId(panelIdPrefix, 'decisions')}
            draft={contextDraft}
            focusedContextItemId={route?.onCollaborationDecisionChange
              ? route.focusedContextItemId
              : openedDecisionId ?? route?.focusedContextItemId}
            locale={locale}
            members={members}
            onDraftConsumed={() => {
              setPromotedContextDraft(undefined)
              onContextDraftConsumed?.()
            }}
            {...(riskPromotion ? { riskPromotion } : {})}
            onOpenSource={(item, source) => {
              const target = {
                contextItemId: item.id,
                kind: source.kind,
                sourceId: source.sourceId,
              }
              if (route?.onCollaborationSourceChange) {
                // The controlled route callback persists the source and tab in one
                // search-parameter update. Calling selectTab afterward would clear
                // the exact contextItemId that was just written.
                route.onCollaborationSourceChange(target)
              } else {
                setSelectedSource(target)
                selectTab('sources')
              }
            }}
          />
        ) : null}
        {selectedTab === 'sources' ? (
          <IssueSourcesTab
            controller={contextController}
            focusedContextItemId={sourceFocus.contextItemId}
            focusedSourceId={sourceFocus.sourceId}
            focusedSourceKind={sourceFocus.kind}
            locale={locale}
          />
        ) : null}
      </div>
    </section>
    </MarkdownAttachmentReactContext.Provider>
  )
}

/**
 * Keeps a Brief adoption callback current across source and editor transitions.
 *
 * @param expectedSessionKey - Session key captured by the rendered Brief assistant.
 * @param currentDraft - Human-owned draft currently open in the panel.
 * @param openDraft - Domain-owned callback for opening the existing editor.
 * @returns A guarded local adoption callback for the feature-owned Brief slot.
 */
function useAiSummaryAdoptionHandler(
  expectedSessionKey: string | undefined,
  currentDraft: IssueContextDraft | undefined,
  openDraft: (draft: AiSummaryDraft, citations: readonly AiAssistanceCitation[]) => void,
): (draft: AiSummaryDraft, citations: readonly AiAssistanceCitation[]) => void {
  const sessionRef = useRef(expectedSessionKey)
  const contextDraftRef = useRef(currentDraft)
  useLayoutEffect(() => {
    sessionRef.current = expectedSessionKey
  }, [expectedSessionKey])
  useLayoutEffect(() => {
    contextDraftRef.current = currentDraft
  }, [currentDraft])
  return useCallback((draft, citations) => {
    if (!isAiSummaryAdoptionCurrent(
      sessionRef.current,
      expectedSessionKey,
      contextDraftRef.current,
    )) return
    openDraft(draft, citations)
  }, [expectedSessionKey, openDraft])
}

/**
 * Keeps the collaboration promotion guard scoped to the currently mounted Brief session.
 *
 * @param sessionKey - Current source-and-revision key, if AI Brief is available.
 * @param onChange - Parent callback that gates adjacent context promotion.
 * @returns A session-aware pending state and reporter.
 */
function useAiSummaryOperationPendingController(
  sessionKey: string | undefined,
  onChange: ((pending: boolean) => void) | undefined,
): AiSummaryOperationPendingController {
  const [pendingState, setPendingState] = useState<AiSummaryOperationPendingState>()
  const sessionKeyRef = useRef(sessionKey)
  useLayoutEffect(() => {
    sessionKeyRef.current = sessionKey
  }, [sessionKey])
  const report = useCallback((reportedSessionKey: string, pending: boolean) => {
    // A stale keyed assistant can settle after the source revision changes.
    if (reportedSessionKey !== sessionKeyRef.current) return
    setPendingState({ pending, sessionKey: reportedSessionKey })
  }, [])
  const isPending = pendingState !== undefined &&
    pendingState.sessionKey === sessionKey &&
    pendingState.pending
  useEffect(() => {
    onChange?.(isPending)
  }, [isPending, onChange])
  return { isPending, report }
}

/**
 * Creates a stable collaboration tab ID.
 *
 * @param tab - Collaboration tab.
 * @returns DOM ID for the tab.
 */
function createCollaborationTabId(
  prefix: string,
  tab: IssueCollaborationTab,
): string {
  return `${prefix}-collaboration-tab-${tab}`
}

/**
 * Creates a stable collaboration tabpanel ID.
 *
 * @returns DOM ID for the tabpanel.
 */
function createCollaborationPanelId(prefix: string): string {
  return `${prefix}-collaboration-tabpanel`
}

/**
 * Formats an accessible explanation for automatic watch reasons.
 *
 * @param reasons - Server-provided automatic watch reasons.
 * @param t - Collaboration translator.
 * @returns Visible tooltip content.
 */
function formatWatchTitle(
  reasons: string[],
  t: (key: MessageKey) => string,
): string {
  return reasons.length > 0
    ? `${t('collaboration.watch.automatic')}: ${reasons.join(', ')}`
    : t('collaboration.watch.watch')
}
