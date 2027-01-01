import { WorkItemSlackMessagesPanelContainer } from '../../features/slack-ingest/ui/WorkItemSlackMessagesPanel'
import type {
  AiPlanningDraft,
  AiWorkItemSource,
  CustomerImpactSignal,
  PlanningSnapshot,
  WorkItemConfiguration,
  WorkItemTriageContextSnapshot,
  WorkItemDetailSectionId,
  WorkItemRelation,
  WorkItemSchedule,
  WorkItemScheduleChangePreview,
  WorkItemScheduleOperation,
} from '@mukuroji/contracts'
import {
  DEFAULT_WORK_ITEM_TYPE_ID,
  DEFAULT_WORK_ITEM_TYPE,
  hasWorkItemDetailPanel,
} from '@mukuroji/contracts'
import {
  Fragment,
  type FormEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
  useId,
  type ChangeEvent,
  type ReactNode,
} from 'react'
import { createAiAssistantSessionKey } from '../../features/ai-assistance/model/assistantSessionKey'
import { AiSummaryAssistant } from '../../features/ai-assistance/ui/AiSummaryAssistant'
import { AiWorkItemPlanningAssistant } from '../../features/ai-assistance/ui/AiWorkItemPlanningAssistant'
import { resolveAllowedChildWorkItemTypes } from '../../features/ai-assistance/mutations/useAiPlanningStructureAdoption'
import { IssueArtifactsPanel } from '../../files/ui/IssueArtifactsPanel'
import { type FileArtifactsController } from '../../files/mutations/useFileArtifacts'
import { type Locale, type MessageKey } from '../../shared/i18n/i18n'
import { previewTeamIssueWorkItemType, type TeamIssue, type UpdateTeamIssueInput } from '../api'
import { IssueCollaborationPanel, type IssueSummaryAiAssistance } from './IssueCollaborationPanel'
import { StandaloneIssueWatch } from './IssueWatchToggle'
import { createIssueCommentSessionDraftKey } from '../model/commentSessionDraft'
import { type IssueCollaborationController } from '../mutations/useIssueCollaboration'
import { useDocumentContextPromotion } from '../mutations/useDocumentContextPromotion'
import { type IssueCollaborationRoute } from '../model/collaborationTabs'
import { type ProjectDirectoryTeam, type ProjectMember } from '../../projects/api'
import type { WorkspaceMember } from '../../workspace/api'
import { WorkItemExternalLinksPanelContainer } from '../../work-items/ui/WorkItemExternalLinksPanel'
import { WorkItemWebLinksPanelContainer } from '../../work-items/ui/WorkItemWebLinksPanel'
import { WorkItemGitHubActivityPanelContainer } from '../../features/github-reviews/ui/WorkItemGitHubActivityPanel'
import { useWorkItemTimelineRecords } from '../queries/useWorkItemTimelineRecords'
import { useAgentRunReportCommentDetails } from '../../work-items/ui/useAgentRunReportCommentDetails'
import { WorkItemAgentRunsPanelContainer } from '../../work-items/ui/WorkItemAgentRunsPanel'
import { TaskHandoffPanel } from '../../work-items/ui/TaskHandoffPanel'
import { TaskActualDatesPanel } from '../../tasks/ui/TaskActualDatesPanel'
import { TeamIssueScheduleEditor } from './TeamIssueScheduleEditor'
import { isSchedulePreviewStaleError } from '../../tasks/mutations/createWorkItemListScheduleMutations'
import { TaskScheduleBaselinePanel } from '../../tasks/ui/TaskScheduleBaselinePanel'
import { CustomerImpactPanel } from '../../customers/ui'
import { WorkItemTriageProvenanceContainer } from './WorkItemTriageProvenance'
import { readCompletionGateOverrideSubmission } from '../../work-items/model/completionGateOverride'
import { WorkItemTimePanelContainer } from '../../features/time-tracking/ui/WorkItemTimePanel'
import {
  resolveRecordedRemainingEffortMinutes,
  resolveWorkItemDraftRevision,
  toWorkItemEffortPatch,
  type WorkItemEffortProgressChange,
} from '../../work-items/model/workItemEffort'
import { WorkItemEffortProgressEditor } from '../../work-items/ui/WorkItemEffortProgressEditor'
import { createMyTimePath, createWorkItemKeyPath } from '../../shared/routing/paths'
import { findWorkItemKeys } from '../../work-items/model/workItemKeys'
import { useWorkItemKeyPrefixes } from '../queries/workItemKeyPrefixesContext'
import { WorkItemArchiveButton } from './WorkItemArchiveButton'
import { WorkItemOriginNotice, type WorkItemOriginReviewResult } from '../../work-items/ui/WorkItemOriginNotice'
import { hasUnsavedEditorText } from '../../work-items/ui/unsavedEditorText'
import { WorkItemKeyActions } from './WorkItemKeyActions'
import { MarkdownDescriptionField } from './MarkdownDescriptionField'
import {
  isCustomFieldApplicable,
  parseCustomFieldFormData,
} from '../../work-items/model/customFields'
import { WorkItemFieldsEditor } from '../../work-items/ui/WorkItemFieldsEditor'
import { WorkItemDependencyPanel } from '../../work-items/ui/WorkItemDependencyPanel'
import {
  WorkItemRelationsEditor,
  type WorkItemRelationEditorInput,
} from '../../work-items/ui/WorkItemRelationsEditor'
import {
  createCustomFieldErrorMessages,
  createVisibleCustomFieldValuePatch,
  resolveCreateWorkflowStatuses,
  resolveEditableWorkflowStatuses,
  resolveWorkItemAssignee,
  resolveWorkItemContributorDirectory,
  resolveWorkItemContributorOptions,
  resolveWorkItemPersonOptions,
  resolveWorkItemTypeDefinition,
  resolveWorkItemTypeFormFields,
  resolveWorkItemTypes,
  resolveWorkItemTypeWorkflow,
  resolveWorkItemWorkflowStatusId,
} from '../../work-items/model/workItemDisplay'
import { RelatedDocuments } from '../../documents/ui/RelatedDocuments'
import { createTaskViewItemKey } from '../../task-views/model/taskViewSelection'
import {
  describeTeamIssueSchedule,
  formatProjectMemberOption,
  issuePriorities,
  resolveIssuePriority,
  resolveIssueTitle,
} from '../model/teamIssueDisplay'
import { IssuePriorityBadge, IssueStatusBadge } from './TeamIssueBadges'
import { WorkItemPage, WorkItemPageHeader, type WorkItemPageGroup, type WorkItemPageReveal } from './WorkItemPage'
import { readContributorDraftSubmission } from '../../work-items/model/contributorAssignments'
import {
  WorkItemContributorsEditor,
} from '../../work-items/ui/WorkItemContributorsEditor'
import { useContributorDraft } from '../../work-items/ui/useContributorDraft'
import { readAcceptanceCriteriaDraftSubmission } from '../../work-items/model/acceptanceCriteria'
import { WorkItemAcceptanceCriteriaEditor } from '../../work-items/ui/WorkItemAcceptanceCriteriaEditor'
import { WorkItemCompletionGateStatus } from '../../work-items/ui/WorkItemCompletionGateStatus'
import { useAcceptanceCriteriaDraft } from '../../work-items/ui/useAcceptanceCriteriaDraft'
import {
  type CanManageWorkItemDependencyEndpoint,
  type TeamIssueScreenProps,
  type TeamIssueTypeChangeState,
} from './teamIssueScreenShared'
import { usePromoteProjectRisk } from '../../projects/mutations/usePromoteProjectRisk'
import { RecordDecisionButton } from '../../projects/ui/RecordDecisionButton'


/** Approved AI planning draft copied into the editor, for one editor identity. */
type AiPlanningFormSeed = {
  /** Draft whose supported fields seed the editor; absent before any adoption. */
  draft?: AiPlanningDraft
  /** Editor identity (Team, Work Item, draft revision) the draft was adopted for. */
  identity: string
  /** Increases with each adoption, so the seeded fields remount with the new values. */
  revision: number
  /**
   * Saved workflow status when the draft was adopted. The status is not part of the draft
   * revision, so once another status is saved the draft's status no longer seeds the editor.
   */
  workflowStatusId?: string
  /**
   * True once a status other than the adoption-time one was saved. Saving the adoption-time
   * status again must not bring the draft's status back, so the seed's status stays spent.
   */
  isStatusSpent?: boolean
}
/** Where the Work Item detail renders: beside a list, or as its own page with a right column. */
export type WorkItemDetailLayout = 'pane' | 'page'

/**
 * Renders the detail pane for the selected Team Work Item.
 *
 * @param props - Detail pane props.
 * @returns The detail pane.
 */
export function IssueDetailPane({
  aiAssistanceEnabled = true,
  aiPlanningAssistanceEnabled = false,
  softwareFactoryEnabled = true,
  accessToken,
  assigneeOptions,
  artifacts,
  backLink,
  canAssignUnassigned,
  canManageDependencyEndpoint,
  canCorrectActualDates,
  canManageExternalLinks,
  collaboration,
  collaborationRoute,
  configuration,
  currentWorkspaceMemberKey,
  customerImpact,
  canAccessTriage,
  triageContextSnapshots,
  detailErrorMessage,
  onRetryDetail,
  onPreviewScheduleChange,
  onConfirmScheduleChange,
  detailErrorReveal,
  externalLinksAccessToken,
  focusedCommentId,
  focusedRootCommentId,
  issue,
  isAiSummaryOperationPending,
  isRelationsLoading,
  layout = 'pane',
  locale,
  onAddRelation,
  onAuthenticatedApiError,
  onAiSummaryOperationPendingChange,
  onCommentDraftDirtyChange,
  onCreateScheduleDependency,
  onDeleteRelation,
  onDeleteScheduleDependency,
  onArchiveIssue,
  onDuplicateIssue,
  onUpdateIssue,
  onUpdateScheduleDependency,
  planningSnapshot,
  projects,
  relationCandidates,
  relations,
  t,
  workspaceMembers,
}: {
  /** Whether the saved Workspace AI policy permits the Summary workflow. */
  aiAssistanceEnabled?: boolean
  /** Whether the saved Workspace AI policy permits the Planning workflow. */
  aiPlanningAssistanceEnabled?: boolean
  /** Whether the deployment serves Software factory: agent handoff, Agent Run history, and report chips. */
  softwareFactoryEnabled?: boolean
  /** Access token used to read the related Documents. */
  accessToken?: string
  /** Members offered in the assignee picker. */
  assigneeOptions: ProjectMember[]
  /** Controller for the selected Work Item's files, versions, annotations and approvals. */
  artifacts?: FileArtifactsController
  /** Link back to the list, shown in the page header; only the page layout uses it. */
  backLink?: ReactNode
  /** Whether the current viewer may move this Work Item out of a Project. */
  canAssignUnassigned: boolean
  /** Determines whether the current user may manage one canonical dependency endpoint. */
  canManageDependencyEndpoint?: CanManageWorkItemDependencyEndpoint
  /** Determines whether the current user may correct actual dates and override the completion Gate. */
  canCorrectActualDates?: TeamIssueScreenProps['canCorrectActualDates']
  /** Customer Requests aggregated onto this Work Item. */
  customerImpact?: CustomerImpactSignal
  /** Whether the viewer may open Team Triage, and so see where the Work Item came from there. */
  canAccessTriage?: boolean
  /** Context retained from Triage entries merged into the Work Item. */
  triageContextSnapshots?: readonly WorkItemTriageContextSnapshot[]
  /** Whether external links may be created, updated and removed. */
  canManageExternalLinks: boolean
  /** Controller for the selected Work Item's discussion. */
  collaboration?: IssueCollaborationController
  /** Collaboration section selected by route state. */
  collaborationRoute?: IssueCollaborationRoute
  /** Configuration that applies to the selected Work Item. */
  configuration?: WorkItemConfiguration
  /** The current viewer's Workspace member key. */
  currentWorkspaceMemberKey?: string
  /** Message shown for a failed detail read or change. */
  detailErrorMessage?: string
  /** Reads the Work Item again; given only while the error shown is a failed read. */
  onRetryDetail?: () => void
  /** Previews a change of the Work Item's whole schedule; without it the schedule is not edited here. */
  onPreviewScheduleChange?: (issue: TeamIssue, operation: WorkItemScheduleOperation) => Promise<WorkItemScheduleChangePreview>
  /** Applies a previewed change of the Work Item's schedule with every change the preview showed. */
  onConfirmScheduleChange?: (issue: TeamIssue, operation: WorkItemScheduleOperation, preview: WorkItemScheduleChangePreview) => Promise<unknown>
  /** Page part that the detail mutation error points to, such as Criteria for a completion Gate rejection. */
  detailErrorReveal?: WorkItemPageReveal
  /** Bearer token for the external link management API. */
  externalLinksAccessToken?: string
  /** Comment to focus when opened from a notification link. */
  focusedCommentId?: string
  /** Root comment of the reply a notification link points to. */
  focusedRootCommentId?: string
  /** Work Item to show; nothing is shown without it. */
  issue?: TeamIssue
  /** Whether the mounted Brief assistant currently fences Team Issue navigation. */
  isAiSummaryOperationPending: boolean
  /** Whether relation candidates are still loading. */
  isRelationsLoading: boolean
  /** Whether the Work Item sits beside a list (`pane`) or fills its own page with a right column (`page`). */
  layout?: WorkItemDetailLayout
  /** Locale the detail is shown in. */
  locale: Locale
  /** Adds a relation to the Work Item. */
  onAddRelation?: (issueId: string, input: WorkItemRelationEditorInput) => Promise<void>
  /** Reports an authenticated AI API failure to the route-level session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Reports the keyed Brief operation state to the Team Issue screen. */
  onAiSummaryOperationPendingChange?: (issueKey: string, pending: boolean) => void
  /** Reports retained comment composer input to the Team Issue navigation guard. */
  onCommentDraftDirtyChange?: (isDirty: boolean, issueId?: string) => void
  /** Creates a canonical schedule dependency. */
  onCreateScheduleDependency?: TeamIssueScreenProps['onCreateScheduleDependency']
  /** Removes a relation from the Work Item. */
  onDeleteRelation?: (issueId: string, relation: WorkItemRelation) => Promise<void>
  /** Deletes a canonical schedule dependency. */
  onDeleteScheduleDependency?: TeamIssueScreenProps['onDeleteScheduleDependency']
  /** Archives (true) or restores (false) this Work Item; hidden when undefined. */
  onArchiveIssue?: (issue: TeamIssue, archived: boolean) => Promise<void>
  /** Opens the create form with a draft copied from this Work Item. */
  onDuplicateIssue?: (issue: TeamIssue) => void
  /** Saves a change to the Work Item. */
  onUpdateIssue?: (issueId: string, input: UpdateTeamIssueInput) => Promise<void>
  /** Updates a canonical schedule dependency. */
  onUpdateScheduleDependency?: TeamIssueScreenProps['onUpdateScheduleDependency']
  /** Authoritative canonical dependency graph. */
  planningSnapshot?: PlanningSnapshot
  /** Projects of the Work Item's Team. */
  projects: ProjectDirectoryTeam['projects']
  /** Work Items that may be linked as relations. */
  relationCandidates: TeamIssue[]
  /** The Work Item's current relations. */
  relations: readonly WorkItemRelation[]
  /** Translates a message key for the current locale. */
  t: (key: MessageKey) => string
  /** Members of the Workspace, used for names and mentions. */
  workspaceMembers: WorkspaceMember[]
}) {
  if (!issue) {
    if (layout === 'page') {
      return (
        <article className="min-w-0 px-[clamp(16px,3vw,34px)] py-5" data-testid="team-issue-detail-pane">
          {backLink}
          {/* A Work Item the list leaves out shows from its own detail, so that read decides what the page says. */}
          {detailErrorMessage ? (
            <div className="mt-4 flex flex-wrap items-center gap-3" role="alert">
              <p className="text-sm font-bold text-fg-red-600">{detailErrorMessage}</p>
              {onRetryDetail ? (
                <button className="workbench-button-secondary min-h-[44px] px-3" data-testid="team-issue-detail-retry" onClick={onRetryDetail} type="button">
                  {t('issues.error.retry')}
                </button>
              ) : null}
            </div>
          ) : (
            <p className="mt-4 text-sm font-medium text-[var(--workbench-muted)]">
              {t(isRelationsLoading ? 'issues.loading' : 'issues.page.notFound')}
            </p>
          )}
        </article>
      )
    }
    return (
      <aside className="workbench-detail-pane min-h-0 min-w-0 px-6 py-7 max-[1080px]:border-l-0 max-[1080px]:border-t">
        <p className="text-sm font-medium text-[var(--workbench-muted)]">{t('issues.detail.empty')}</p>
      </aside>
    )
  }

  return (
    <IssueDetailContent
      aiAssistanceEnabled={aiAssistanceEnabled}
      aiPlanningAssistanceEnabled={aiPlanningAssistanceEnabled}
      softwareFactoryEnabled={softwareFactoryEnabled}
      accessToken={accessToken}
      assigneeOptions={assigneeOptions}
      artifacts={artifacts}
      backLink={backLink}
      canAssignUnassigned={canAssignUnassigned}
      canManageDependencyEndpoint={canManageDependencyEndpoint}
      canCorrectActualDates={canCorrectActualDates}
      customerImpact={customerImpact}
      canAccessTriage={canAccessTriage}
      triageContextSnapshots={triageContextSnapshots}
      canManageExternalLinks={canManageExternalLinks}
      collaboration={collaboration}
      collaborationRoute={collaborationRoute}
      configuration={configuration}
      currentWorkspaceMemberKey={currentWorkspaceMemberKey}
      detailErrorMessage={detailErrorMessage}
      {...(onRetryDetail ? { onRetryDetail } : {})}
      {...(onPreviewScheduleChange ? { onPreviewScheduleChange } : {})}
      {...(onConfirmScheduleChange ? { onConfirmScheduleChange } : {})}
      detailErrorReveal={detailErrorReveal}
      externalLinksAccessToken={externalLinksAccessToken}
      focusedCommentId={focusedCommentId}
      focusedRootCommentId={focusedRootCommentId}
      issue={issue}
      isAiSummaryOperationPending={isAiSummaryOperationPending}
      isRelationsLoading={isRelationsLoading}
      key={issue.id}
      layout={layout}
      locale={locale}
      onAddRelation={onAddRelation}
      onAuthenticatedApiError={onAuthenticatedApiError}
      onAiSummaryOperationPendingChange={onAiSummaryOperationPendingChange}
      onCommentDraftDirtyChange={onCommentDraftDirtyChange}
      onCreateScheduleDependency={onCreateScheduleDependency}
      onDeleteRelation={onDeleteRelation}
      onDeleteScheduleDependency={onDeleteScheduleDependency}
      onArchiveIssue={onArchiveIssue}
      onDuplicateIssue={onDuplicateIssue}
      onUpdateIssue={onUpdateIssue}
      onUpdateScheduleDependency={onUpdateScheduleDependency}
      planningSnapshot={planningSnapshot}
      projects={projects}
      relationCandidates={relationCandidates}
      relations={relations}
      t={t}
      workspaceMembers={workspaceMembers}
    />
  )
}

/**
 * Renders the detail of a Work Item that is known to exist, in the pane or page layout.
 *
 * @param props - Detail props, with the Work Item always given.
 * @returns The Work Item detail.
 */
function IssueDetailContent({
  aiAssistanceEnabled = true,
  aiPlanningAssistanceEnabled = false,
  softwareFactoryEnabled = true,
  accessToken,
  assigneeOptions,
  artifacts,
  backLink,
  canAssignUnassigned,
  canManageDependencyEndpoint,
  canCorrectActualDates,
  canManageExternalLinks,
  collaboration,
  collaborationRoute,
  configuration,
  currentWorkspaceMemberKey,
  customerImpact,
  canAccessTriage,
  triageContextSnapshots,
  detailErrorMessage,
  onRetryDetail,
  onPreviewScheduleChange,
  onConfirmScheduleChange,
  detailErrorReveal,
  externalLinksAccessToken,
  focusedCommentId,
  focusedRootCommentId,
  issue,
  isAiSummaryOperationPending,
  isRelationsLoading,
  layout = 'pane',
  locale,
  onAddRelation,
  onAuthenticatedApiError,
  onAiSummaryOperationPendingChange,
  onCommentDraftDirtyChange,
  onCreateScheduleDependency,
  onDeleteRelation,
  onDeleteScheduleDependency,
  onArchiveIssue,
  onDuplicateIssue,
  onUpdateIssue,
  onUpdateScheduleDependency,
  planningSnapshot,
  projects,
  relationCandidates,
  relations,
  t,
  workspaceMembers,
}: {
  /** Whether the saved Workspace AI policy permits the Summary workflow. */
  aiAssistanceEnabled?: boolean
  /** Whether the saved Workspace AI policy permits the Planning workflow. */
  aiPlanningAssistanceEnabled?: boolean
  /** Whether the deployment serves Software factory: agent handoff, Agent Run history, and report chips. */
  softwareFactoryEnabled?: boolean
  /** Related Documents を取得する access token です。 */
  accessToken?: string
  /** 担当者 selector の候補です。 */
  assigneeOptions: ProjectMember[]
  /** 選択中 Issue の file/version/annotation/approval controller です。 */
  artifacts?: FileArtifactsController
  /** Link back to the list, shown in the page header; only the page layout uses it. */
  backLink?: ReactNode
  /** Whether the current viewer may move this Work Item out of a Project. */
  canAssignUnassigned: boolean
  /** Determines whether the current user may manage one canonical dependency endpoint. */
  canManageDependencyEndpoint?: CanManageWorkItemDependencyEndpoint
  /** Determines whether the current user may correct actual dates and override the completion Gate. */
  canCorrectActualDates?: TeamIssueScreenProps['canCorrectActualDates']
  /** Customer Requests aggregated onto this Work Item. */
  customerImpact?: CustomerImpactSignal
  /** Whether the viewer may open Team Triage, and so see where the Work Item came from there. */
  canAccessTriage?: boolean
  /** Context retained from Triage entries merged into the Work Item. */
  triageContextSnapshots?: readonly WorkItemTriageContextSnapshot[]
  /** External link の作成、更新、解除が許可されているかどうかです。 */
  canManageExternalLinks: boolean
  /** 選択中 Issue の discussion controller です。 */
  collaboration?: IssueCollaborationController
  /** Collaboration section selected by route state. */
  collaborationRoute?: IssueCollaborationRoute
  /** 選択中 Issue に適用する configuration です。 */
  configuration?: WorkItemConfiguration
  /** 現在の Workspace member key です。 */
  currentWorkspaceMemberKey?: string
  /** Detail mutation error の表示文言です。 */
  detailErrorMessage?: string
  /** Reads the Work Item again; given only while the error shown is a failed read. */
  onRetryDetail?: () => void
  /** Previews a change of the Work Item's whole schedule; without it the schedule is not edited here. */
  onPreviewScheduleChange?: (issue: TeamIssue, operation: WorkItemScheduleOperation) => Promise<WorkItemScheduleChangePreview>
  /** Applies a previewed change of the Work Item's schedule with every change the preview showed. */
  onConfirmScheduleChange?: (issue: TeamIssue, operation: WorkItemScheduleOperation, preview: WorkItemScheduleChangePreview) => Promise<unknown>
  /** Detail mutation error が指す Work Item ページの部分です(完了 Gate の拒否なら条件)。 */
  detailErrorReveal?: WorkItemPageReveal
  /** External link management API の Bearer token です。 */
  externalLinksAccessToken?: string
  /** notification deep link から focus する comment ID です。 */
  focusedCommentId?: string
  /** notification deep link の reply が属する root comment ID です。 */
  focusedRootCommentId?: string
  /** 編集対象 Issue です。 */
  issue: TeamIssue
  /** Whether the mounted Brief assistant currently fences Team Issue navigation. */
  isAiSummaryOperationPending: boolean
  /** Relation 候補の取得中かどうかです。 */
  isRelationsLoading: boolean
  /** Whether the Work Item sits beside a list (`pane`) or fills its own page with a right column (`page`). */
  layout: WorkItemDetailLayout
  /** 表示 locale です。 */
  locale: Locale
  /** Relation 追加 callback です。 */
  onAddRelation?: (issueId: string, input: WorkItemRelationEditorInput) => Promise<void>
  /** Reports an authenticated AI API failure to the route-level session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Reports the keyed Brief operation state to the Team Issue screen. */
  onAiSummaryOperationPendingChange?: (issueKey: string, pending: boolean) => void
  /** Reports retained comment composer input to the Team Issue navigation guard. */
  onCommentDraftDirtyChange?: (isDirty: boolean, issueId?: string) => void
  /** Creates a canonical schedule dependency. */
  onCreateScheduleDependency?: TeamIssueScreenProps['onCreateScheduleDependency']
  /** Relation 解除 callback です。 */
  onDeleteRelation?: (issueId: string, relation: WorkItemRelation) => Promise<void>
  /** Deletes a canonical schedule dependency. */
  onDeleteScheduleDependency?: TeamIssueScreenProps['onDeleteScheduleDependency']
  /** Archives (true) or restores (false) this Work Item; hidden when undefined. */
  onArchiveIssue?: (issue: TeamIssue, archived: boolean) => Promise<void>
  /** Opens the create form with a draft copied from this Work Item. */
  onDuplicateIssue?: (issue: TeamIssue) => void
  /** Issue 更新 callback です。 */
  onUpdateIssue?: (issueId: string, input: UpdateTeamIssueInput) => Promise<void>
  /** Updates a canonical schedule dependency. */
  onUpdateScheduleDependency?: TeamIssueScreenProps['onUpdateScheduleDependency']
  /** Authoritative canonical dependency graph. */
  planningSnapshot?: PlanningSnapshot
  /** Project selector の候補です。 */
  projects: ProjectDirectoryTeam['projects']
  /** Relation target の候補です。 */
  relationCandidates: TeamIssue[]
  /** 選択中 Issue の relation 一覧です。 */
  relations: readonly WorkItemRelation[]
  /** i18n translator です。 */
  t: (key: MessageKey) => string
  /** Person field と discussion で使う Workspace member 一覧です。 */
  workspaceMembers: WorkspaceMember[]
}) {
  const riskPromotion = usePromoteProjectRisk({
    accessToken,
    teamId: issue.teamId,
    projectId: issue.assignedProjectId,
    workItemId: issue.id,
  })
  const workItemKeyPrefixes = useWorkItemKeyPrefixes()
  const commentDraftDirtyRef = useRef(false)
  // Each assistant of this Work Item reports its own pending state; the shared save guard stays on
  // while any of them is in flight, so one finishing cannot release another's guard.
  const aiOperationPendingRef = useRef(new Set<string>())
  /**
   * Records one assistant's pending state and reports whether any assistant is still in flight.
   *
   * @param operation - Assistant that changed state.
   * @param pending - Whether that assistant is in flight.
   */
  const reportAiOperationPending = (operation: 'brief' | 'collaboration' | 'planning', pending: boolean) => {
    if (pending) aiOperationPendingRef.current.add(operation)
    else aiOperationPendingRef.current.delete(operation)
    onAiSummaryOperationPendingChange?.(
      createTaskViewItemKey(issue.teamId, issue.id),
      aiOperationPendingRef.current.size > 0,
    )
  }
  const [isCommentDraftDirty, setIsCommentDraftDirty] = useState(false)
  /** Reports this Team Issue's comment dirtiness to the owning screen. */
  const handleCommentDraftDirtyChange = useCallback((isDirty: boolean) => {
    commentDraftDirtyRef.current = isDirty
    setIsCommentDraftDirty(isDirty)
    onCommentDraftDirtyChange?.(isDirty, issue.id)
  }, [issue.id, onCommentDraftDirtyChange])
  const timelineRecords = useWorkItemTimelineRecords({
    // The timeline is part of the collaboration panel, so nothing is read without it.
    accessToken: collaboration ? accessToken : undefined,
    includeRuns: softwareFactoryEnabled,
    teamId: issue.teamId,
    workItemId: issue.id,
  })
  const agentRunReports = useAgentRunReportCommentDetails({
    accessToken: softwareFactoryEnabled ? accessToken : undefined,
    canAnswer: collaboration?.capabilities.canComment ?? false,
    commentCount: collaboration?.comments.length ?? 0,
    locale,
    onAnswered: collaboration?.refresh,
    teamId: issue.teamId,
    workItemId: issue.id,
  })
  const aiSummarySource = {
    expectedRevision: issue.revision,
    teamId: issue.teamId,
    type: 'work-item',
    workItemId: issue.id,
  } satisfies AiWorkItemSource
  const collaborationAiAssistance = aiAssistanceEnabled && accessToken
    ? {
        renderBrief: (
          onAdopt: Parameters<IssueSummaryAiAssistance['renderBrief']>[0],
          onOperationPendingChange: Parameters<IssueSummaryAiAssistance['renderBrief']>[1],
        ) => (
          <AiSummaryAssistant
            accessToken={accessToken}
            activityLabel={issue.title}
            adoptLabel={t('ai.summary.adoptContext')}
            key={createAiAssistantSessionKey(aiSummarySource)}
            locale={locale}
            onAdopt={onAdopt}
            onAuthenticatedApiError={onAuthenticatedApiError}
            onOperationPendingChange={(pending) => {
              reportAiOperationPending('brief', pending)
              onOperationPendingChange?.(createAiAssistantSessionKey(aiSummarySource), pending)
            }}
            sources={[aiSummarySource]}
            t={t}
          />
        ),
        sessionKey: createAiAssistantSessionKey(aiSummarySource),
      }
    : undefined
  // The other forms keep their unsaved input when only the estimate, remaining effort, or progress
  // changed, such as after the effort editor saved on its own; any change to a field they edit resets them.
  const [draftBase, setDraftBase] = useState({ item: issue, revision: issue.revision })
  const draftRevision = resolveWorkItemDraftRevision(draftBase, issue, pickTeamIssueDraftFields)
  if (draftBase.item !== issue) setDraftBase({ item: issue, revision: draftRevision })
  const [selectedProject, setSelectedProject] = useState({
    revision: issue.revision,
    value: issue.assignedProjectId ?? '',
  })
  const selectedProjectId = selectedProject.revision === draftRevision
    ? selectedProject.value
    : issue.assignedProjectId ?? ''
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string | undefined>>>({})
  // Part of the page that holds the editor the latest failed save stopped at; a new object each time.
  const [saveFailureReveal, setSaveFailureReveal] = useState<WorkItemPageReveal>()
  // One request per focused comment, so a notification link opens the timeline once at phone width.
  const focusedCommentReveal = useMemo<WorkItemPageReveal | undefined>(
    () => focusedCommentId ? { view: 'timeline', source: { focusedCommentId } } : undefined,
    [focusedCommentId],
  )
  const currentWorkItemTypeId = issue.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID
  const workItemTypes = resolveWorkItemTypes(configuration)
  const typeChangeRequestSequenceRef = useRef(0)
  const [selectedWorkItemType, setSelectedWorkItemType] = useState({
    revision: issue.revision,
    value: currentWorkItemTypeId,
  })
  const selectedWorkItemTypeId = selectedWorkItemType.revision === draftRevision
    ? selectedWorkItemType.value
    : currentWorkItemTypeId
  const workItemTypeSelectionIdentity = `${issue.teamId}:${issue.id}:${issue.revision}`
  const typeChangePreviewIdentity = `${workItemTypeSelectionIdentity}:${selectedProjectId}`
  const [typeChangeState, setTypeChangeState] = useState<TeamIssueTypeChangeState>({
    acknowledgedLostCustomFieldIds: [],
    identity: typeChangePreviewIdentity,
    isPreviewing: false,
    targetWorkItemTypeId: currentWorkItemTypeId,
  })
  const activeTypeChangeState = typeChangeState.identity === typeChangePreviewIdentity &&
      typeChangeState.targetWorkItemTypeId === selectedWorkItemTypeId
    ? typeChangeState
    : {
        acknowledgedLostCustomFieldIds: [],
        identity: typeChangePreviewIdentity,
        isPreviewing: false,
        targetWorkItemTypeId: selectedWorkItemTypeId,
      }
  const documentContextPromotion = useDocumentContextPromotion(
    Boolean(collaboration?.context.capabilities.canCreate && !isAiSummaryOperationPending),
    `${issue.teamId}:${issue.id}`,
    collaborationRoute?.onCollaborationTabChange,
  )
  const isIssueReadOnly = !onUpdateIssue
  // A manager of the Work Item's Team or Project may correct its actual dates and complete it past
  // an unmet completion Gate with a reason.
  const canCorrectIssueActualDates = Boolean(onUpdateIssue && canCorrectActualDates?.(issue))
  // A save in flight locks the editors, so a draft cannot change or be submitted twice
  // before the refreshed issue remounts them.
  const [isIssueUpdatePending, setIssueUpdatePending] = useState(false)
  const hasSelectedAssigneeOption = assigneeOptions.some((member) => member.id === issue.assigneeUserId)
  const currentWorkflowStatusId = resolveWorkItemWorkflowStatusId(issue)
  const selectedWorkItemTypeDefinition = resolveWorkItemTypeDefinition(
    configuration,
    selectedWorkItemTypeId,
  )
  const detailSectionOrder = selectedWorkItemTypeDefinition?.detailSections ??
    DEFAULT_WORK_ITEM_TYPE.detailSections
  const shouldRetainActivityForDraft = isCommentDraftDirty &&
    !detailSectionOrder.includes('activity')
  const renderedDetailSectionOrder: readonly WorkItemDetailSectionId[] = shouldRetainActivityForDraft
    ? [...detailSectionOrder, 'activity']
    : detailSectionOrder
  const collaborationReadOnlyMessage = shouldRetainActivityForDraft
    ? t('collaboration.readOnly')
    : undefined
  const hasOverviewSection = detailSectionOrder.includes('overview')
  const hasDescriptionSection = detailSectionOrder.includes('description')
  const hasCustomFieldSection = detailSectionOrder.includes('custom-fields')
  const hasWorkflowSection = detailSectionOrder.includes('workflow')
  const selectedTypeCustomFieldDefinitions = resolveWorkItemTypeFormFields(
    configuration,
    selectedWorkItemTypeId,
  )
  const customFieldEditorDefinitions = hasCustomFieldSection
    ? selectedTypeCustomFieldDefinitions
    : selectedTypeCustomFieldDefinitions.filter((definition) => definition.required)
  const selectedTypeWorkflow = resolveWorkItemTypeWorkflow(
    configuration,
    selectedWorkItemTypeId,
  )
  const workflowStatuses = selectedWorkItemTypeId === currentWorkItemTypeId
    ? resolveEditableWorkflowStatuses(issue, configuration)
    : resolveCreateWorkflowStatuses(configuration, selectedWorkItemTypeId)
  const selectedTypeStatusFallback = workflowStatuses.some((status) => status.id === currentWorkflowStatusId)
    ? currentWorkflowStatusId
    : selectedTypeWorkflow?.initialStatusId ?? workflowStatuses[0]?.id ?? currentWorkflowStatusId
  const typeChangePreview = activeTypeChangeState.preview
  const isWorkItemTypeChangeRequested = selectedWorkItemTypeId !== currentWorkItemTypeId
  const typeChangeLostFields = typeChangePreview?.lostCustomFieldIds.map((fieldId) =>
    configuration?.customFields.find((definition) => definition.id === fieldId) ?? {
      id: fieldId,
      name: fieldId,
    },
  ) ?? []
  const selectedTypeWorkflowStatusId = activeTypeChangeState.replacementWorkflowStatusId ??
    selectedTypeStatusFallback
  const personOptions = resolveWorkItemPersonOptions(workspaceMembers)
  const contributorOptions = resolveWorkItemContributorOptions(workspaceMembers)
  const contributorDirectory = resolveWorkItemContributorDirectory(workspaceMembers)
  const hasCustomFields = customFieldEditorDefinitions.some((definition) =>
    isCustomFieldApplicable(definition, selectedProjectId || undefined),
  )

  /** Requests a server-authoritative preview before saving a Team Issue type change. */
  async function requestWorkItemTypePreview(targetWorkItemTypeId: string) {
    typeChangeRequestSequenceRef.current += 1
    const requestSequence = typeChangeRequestSequenceRef.current
    if (!onUpdateIssue || !accessToken || targetWorkItemTypeId === currentWorkItemTypeId) return
    setTypeChangeState({
      acknowledgedLostCustomFieldIds: [],
      identity: typeChangePreviewIdentity,
      isPreviewing: true,
      targetWorkItemTypeId,
    })
    try {
      const preview = await previewTeamIssueWorkItemType(
        issue.teamId,
        issue.id,
        accessToken,
        {
          expectedRevision: issue.revision,
          targetWorkItemTypeId,
          assignedProjectId: selectedProjectId || null,
        },
      )
      if (typeChangeRequestSequenceRef.current !== requestSequence) return
      setTypeChangeState({
        acknowledgedLostCustomFieldIds: [],
        isPreviewing: false,
        identity: typeChangePreviewIdentity,
        preview,
        replacementWorkflowStatusId: preview.invalidWorkflowStatusId === undefined
          ? undefined
          : preview.targetInitialWorkflowStatusId,
        targetWorkItemTypeId,
      })
    } catch {
      if (typeChangeRequestSequenceRef.current !== requestSequence) return
      setTypeChangeState({
        acknowledgedLostCustomFieldIds: [],
        errorMessage: t('tasks.detail.typeChange.previewError'),
        identity: typeChangePreviewIdentity,
        isPreviewing: false,
        targetWorkItemTypeId,
      })
    }
  }

  /** Handles a Work Item Type selection from the Team Issue editor. */
  const handleWorkItemTypeChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const nextWorkItemTypeId = event.target.value
    const nextWorkItemTypeDefinition = resolveWorkItemTypeDefinition(
      configuration,
      nextWorkItemTypeId,
    )
    const nextDetailSections = nextWorkItemTypeDefinition?.detailSections ??
      DEFAULT_WORK_ITEM_TYPE.detailSections
    if (
      detailSectionOrder.includes('activity') &&
      !nextDetailSections.includes('activity') &&
      commentDraftDirtyRef.current &&
      !globalThis.window.confirm(t('collaboration.composer.discardConfirm'))
    ) return
    if (detailSectionOrder.includes('activity') && !nextDetailSections.includes('activity')) {
      handleCommentDraftDirtyChange(false)
    }
    setSelectedWorkItemType({
      revision: draftRevision,
      value: nextWorkItemTypeId,
    })
    setFieldErrors((current) => ({ ...current, typeChange: undefined }))
    if (nextWorkItemTypeId === currentWorkItemTypeId) {
      typeChangeRequestSequenceRef.current += 1
      setTypeChangeState({
        acknowledgedLostCustomFieldIds: [],
        identity: typeChangePreviewIdentity,
        isPreviewing: false,
        targetWorkItemTypeId: nextWorkItemTypeId,
      })
      return
    }
    void requestWorkItemTypePreview(nextWorkItemTypeId)
  }
  const editorFormId = useId()
  // True while the description field is still inserting uploaded attachments; saving waits for it.
  const [isDescriptionUploading, setIsDescriptionUploading] = useState(false)
  const editorIdentity = [issue.teamId, issue.id, draftRevision].join(':')
  // An approved AI planning draft seeds the editor's fields once, for the revision it was adopted at.
  const [aiFormSeed, setAiFormSeed] = useState<AiPlanningFormSeed>({ identity: '', revision: 0 })
  const activeAiFormSeed = aiFormSeed.identity === editorIdentity ? aiFormSeed : undefined
  const activeAiDraft = activeAiFormSeed?.draft
  const aiSeedRevision = activeAiFormSeed?.revision ?? 0
  const editorWorkflowStatusId = isWorkItemTypeChangeRequested ? selectedTypeWorkflowStatusId : currentWorkflowStatusId
  // The first saved status change spends the draft's status for good; this adjusts state while rendering.
  if (activeAiFormSeed?.draft?.status && !activeAiFormSeed.isStatusSpent &&
    activeAiFormSeed.workflowStatusId !== currentWorkflowStatusId) {
    setAiFormSeed((current) => current.identity === editorIdentity ? { ...current, isStatusSpent: true } : current)
  }
  const seededWorkflowStatusId = activeAiDraft?.status && !activeAiFormSeed?.isStatusSpent &&
    activeAiFormSeed?.workflowStatusId === currentWorkflowStatusId &&
    workflowStatuses.some((status) => status.id === activeAiDraft.status?.value)
    ? activeAiDraft.status.value
    : editorWorkflowStatusId
  const hasApplicableAiWorkflowStatus = Boolean(activeAiDraft?.status && seededWorkflowStatusId === activeAiDraft.status.value)

  /** Copies the supported fields of an approved planning draft into the editor without saving them. */
  const adoptAiPlanningDraft = (draft: AiPlanningDraft) => {
    if (isIssueUpdatePending || isAiSummaryOperationPending) return
    setAiFormSeed((current) => ({
      draft,
      identity: editorIdentity,
      revision: current.revision + 1,
      ...(currentWorkflowStatusId ? { workflowStatusId: currentWorkflowStatusId } : {}),
    }))
  }

  /** Tells whether the editor holds unsaved edits to a field a planning draft would replace. */
  const hasUnsavedPlanningFieldEdits = (): boolean => {
    if (hasUnsavedEditorText(editorFormId, { title: resolveIssueTitle(issue, t), description: issue.description ?? '' })) return true
    const form = document.getElementById(editorFormId)
    if (!(form instanceof HTMLFormElement)) return false
    const priority = form.elements.namedItem('priority')
    const status = form.elements.namedItem('workflowStatusId')
    return (priority instanceof HTMLSelectElement && priority.value !== issue.priority) ||
      (status instanceof HTMLSelectElement && status.value !== editorWorkflowStatusId)
  }
  // Held here so a Work Item Type change that moves the contributor editor keeps its draft.
  const contributorDraftState = useContributorDraft(editorIdentity)
  const acceptanceCriteriaDraftState = useAcceptanceCriteriaDraft(editorIdentity)

  /** Submits the visible Team Issue controls through the external editor form. */
  const submitEditorForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()

    if (!onUpdateIssue || isAiSummaryOperationPending || isIssueUpdatePending || isDescriptionUploading) {
      return
    }

    if (isWorkItemTypeChangeRequested && !typeChangePreview) {
      if (!activeTypeChangeState.isPreviewing) {
        void requestWorkItemTypePreview(selectedWorkItemTypeId)
      }
      // The preview that has to be confirmed before saving shows beside the type in Details.
      setSaveFailureReveal({ view: 'details', source: {} })
      return
    }

    const formData = new FormData(event.currentTarget)
    const assignedProjectId = hasOverviewSection
      ? String(formData.get('assignedProjectId') ?? '').trim()
      : selectedProjectId
    const selectedAssigneeUserId = String(formData.get('assigneeUserId') ?? '').trim()
    const formWorkflowStatusId = String(
      formData.get('workflowStatusId') ?? currentWorkflowStatusId,
    ).trim()
    const workflowStatusId = isWorkItemTypeChangeRequested && typeChangePreview?.invalidWorkflowStatusId
      ? String(
          formData.get('typeChangeWorkflowStatusId') ?? selectedTypeWorkflowStatusId,
        ).trim()
      : formWorkflowStatusId
    const parsedCustomFields = configuration
      ? parseCustomFieldFormData(formData, customFieldEditorDefinitions, {
          projectId: assignedProjectId || undefined,
        })
      : { errors: [], values: {} }

    if (parsedCustomFields.errors.length > 0) {
      setFieldErrors(createCustomFieldErrorMessages(
        parsedCustomFields.errors,
        customFieldEditorDefinitions,
        locale,
      ))
      setSaveFailureReveal({ view: 'details', source: {} })
      return
    }
    const contributorSubmission = readContributorDraftSubmission(formData)
    if (contributorSubmission && 'error' in contributorSubmission) {
      contributorDraftState.setDraft((current) => ({ ...current, submitError: contributorSubmission }))
      setSaveFailureReveal({ view: 'details', source: {} })
      return
    }
    contributorDraftState.setDraft((current) => current.submitError ? { ...current, submitError: undefined } : current)
    const contributorDraft = contributorSubmission
    const acceptanceCriteriaSubmission = readAcceptanceCriteriaDraftSubmission(formData)
    if (acceptanceCriteriaSubmission && 'error' in acceptanceCriteriaSubmission) {
      acceptanceCriteriaDraftState.setDraft((current) => ({ ...current, submitError: acceptanceCriteriaSubmission }))
      setSaveFailureReveal({ view: 'criteria', source: {} })
      return
    }
    acceptanceCriteriaDraftState.setDraft((current) => current.submitError ? { ...current, submitError: undefined } : current)

    if (isWorkItemTypeChangeRequested && typeChangePreview) {
      const acknowledgedIds = new Set(activeTypeChangeState.acknowledgedLostCustomFieldIds)
      const missingAcknowledgements = typeChangePreview.lostCustomFieldIds.filter((fieldId) =>
        !acknowledgedIds.has(fieldId),
      )
      if (missingAcknowledgements.length > 0) {
        setFieldErrors({
          typeChange: t('tasks.detail.typeChange.acknowledge'),
        })
        setSaveFailureReveal({ view: 'details', source: {} })
        return
      }
    }

    setFieldErrors({})
    const customFieldValues = createVisibleCustomFieldValuePatch(
      hasCustomFields,
      customFieldEditorDefinitions,
      issue.customFieldValues,
      parsedCustomFields.values,
      assignedProjectId || undefined,
    )
    const nextIssueInput: UpdateTeamIssueInput = {
      ...(hasOverviewSection
        ? {
            assignedProjectId: assignedProjectId || null,
            priority: resolveIssuePriority(formData.get('priority')),
            title: String(formData.get('title') ?? '').trim(),
          }
        : {}),
      ...((hasWorkflowSection || isWorkItemTypeChangeRequested) ? { workflowStatusId } : {}),
      ...(hasDescriptionSection
        ? { description: String(formData.get('description') ?? '').trim() }
        : {}),
      ...(customFieldValues === undefined ? {} : { customFieldValues }),
    }

    if (isWorkItemTypeChangeRequested && typeChangePreview) {
      nextIssueInput.workItemTypeId = selectedWorkItemTypeId
      nextIssueInput.typeChangeResolution = {
        discardCustomFieldIds: [...activeTypeChangeState.acknowledgedLostCustomFieldIds].sort(),
        ...(typeChangePreview.invalidWorkflowStatusId === undefined
          ? {}
          : { workflowStatusId }),
      }
    }

    if (hasOverviewSection && assigneeOptions.some((member) => member.id === selectedAssigneeUserId)) {
      nextIssueInput.assigneeUserId = selectedAssigneeUserId
    }
    if (contributorDraft) {
      nextIssueInput.contributorAssignments = contributorDraft.assignments
    }
    if (acceptanceCriteriaSubmission) {
      nextIssueInput.acceptanceCriteria = acceptanceCriteriaSubmission.criteria
    }
    const completionGateOverride = canCorrectIssueActualDates ? readCompletionGateOverrideSubmission(formData) : undefined
    if (completionGateOverride) {
      nextIssueInput.completionGateOverride = completionGateOverride
    }

    setIssueUpdatePending(true)
    void onUpdateIssue(issue.id, nextIssueInput)
      .catch(() => undefined)
      .finally(() => setIssueUpdatePending(false))
  }

  /**
   * Saves only a new workflow status for the handoff Ready action, under the same pending lock as the editor form.
   *
   * @param workflowStatusId - Target workflow status ID.
   */
  const moveToWorkflowStatus = async (workflowStatusId: string) => {
    if (!onUpdateIssue || isAiSummaryOperationPending || isIssueUpdatePending) return
    setIssueUpdatePending(true)
    try {
      await onUpdateIssue(issue.id, { workflowStatusId })
    } finally {
      setIssueUpdatePending(false)
    }
  }

  /**
   * Records that the viewer checked the externally written text, at the revision on screen.
   *
   * @returns `sent` once the screen's save ran (it reports its own failure), or `unsaved-edits` without saving while the title or description has unsaved edits.
   */
  const markOriginReviewed = async (): Promise<WorkItemOriginReviewResult> => {
    if (!onUpdateIssue || isAiSummaryOperationPending || isIssueUpdatePending) {
      throw new Error('Another Work Item change is in progress.')
    }
    // The check vouches for the saved text, so edits on screen must be saved first.
    if (hasUnsavedEditorText(editorFormId, { title: resolveIssueTitle(issue, t), description: issue.description ?? '' })) {
      return 'unsaved-edits'
    }
    setIssueUpdatePending(true)
    try {
      await onUpdateIssue(issue.id, { originReviewed: true })
      return 'sent'
    } finally {
      setIssueUpdatePending(false)
    }
  }

  /**
   * Saves the estimate, remaining effort, and manual progress on their own, outside the editor form.
   *
   * @param change - Validated effort and progress change.
   */
  const saveEffortProgress = async (change: WorkItemEffortProgressChange) => {
    if (!onUpdateIssue || isAiSummaryOperationPending || isIssueUpdatePending) return
    setIssueUpdatePending(true)
    try {
      await onUpdateIssue(issue.id, toWorkItemEffortPatch(change, issue.schedule))
    } finally {
      setIssueUpdatePending(false)
    }
  }

    // Work Item (Team and ID) whose last schedule confirmation was refused as stale.
  const [staleScheduleConfirm, setStaleScheduleConfirm] = useState<string>()

/**
   * Previews a new schedule mode and dates as a replacement of the whole schedule, so the server
   * names the dependent Work Items it pushes before anything changes.
   *
   * @param schedule - Validated schedule that keeps the planned effort.
   * @returns The server preview.
   */
  const previewSchedule = async (schedule: WorkItemSchedule) => {
    setStaleScheduleConfirm(undefined)
    if (!onPreviewScheduleChange) throw new Error(t('tasks.action.updateError'))
    return await onPreviewScheduleChange(issue, { schedule, type: 'replace' })
  }

  /**
   * Applies a previewed schedule with every change the preview showed.
   *
   * @param schedule - Schedule that was previewed.
   * @param preview - Preview the viewer confirmed.
   */
  const confirmSchedule = async (schedule: WorkItemSchedule, preview: WorkItemScheduleChangePreview) => {
    if (!onConfirmScheduleChange || isAiSummaryOperationPending || isIssueUpdatePending) return
    setIssueUpdatePending(true)
    try {
      await onConfirmScheduleChange(issue, { schedule, type: 'replace' }, preview)
    } catch (error) {
      // A stale confirmation reloads the Work Item, and its new revision starts the editor again, so
      // the reason is kept here, outside the editor, until the next preview.
      if (isSchedulePreviewStaleError(error)) setStaleScheduleConfirm(`${issue.teamId}:${issue.id}`)
      throw error
    } finally {
      setIssueUpdatePending(false)
    }
  }

  /**
   * Saves a correction of the actual start or finish date on its own, outside the editor form.
   *
   * @param patch - Corrected actual dates.
   */
  const correctActualDates = async (patch: Pick<UpdateTeamIssueInput, 'actualStartDate' | 'actualEndDate'>) => {
    if (!onUpdateIssue || isAiSummaryOperationPending || isIssueUpdatePending) return
    setIssueUpdatePending(true)
    try {
      await onUpdateIssue(issue.id, patch)
    } finally {
      setIssueUpdatePending(false)
    }
  }

  /** Renders the Work Item Type selector and any pending type-change resolution UI. */
  const renderWorkItemTypeControl = (): ReactNode => configuration ? (
    <section className="workbench-panel-muted grid min-w-0 gap-3 p-3" data-testid="team-issue-detail-work-item-type">
      <label className="grid min-w-0 gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
        {t('tasks.create.workItemType')}
        <select
          className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
          disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending || activeTypeChangeState.isPreviewing}
          form={editorFormId}
          name="workItemTypeId"
          onChange={handleWorkItemTypeChange}
          value={selectedWorkItemTypeId}
        >
          {workItemTypes
            .filter((type) => type.status === 'active' || type.id === currentWorkItemTypeId)
            .map((type) => (
              <option key={type.id} value={type.id}>
                {type.name}{type.status === 'archived' ? ' (' + t('tasks.create.archived') + ')' : ''}
              </option>
            ))}
        </select>
        {selectedWorkItemTypeDefinition?.description ? (
          <span className="text-xs font-medium text-[var(--workbench-muted)]">
            {selectedWorkItemTypeDefinition.description}
          </span>
        ) : null}
      </label>
      {isWorkItemTypeChangeRequested ? (
        <div className="grid gap-2 rounded-md border border-[var(--workbench-border-strong)] bg-surface p-3 text-sm" data-testid="team-issue-detail-work-item-type-preview">
          <p className="font-semibold text-[var(--workbench-text)]">
            {t('tasks.detail.typeChange.title')}
          </p>
          {activeTypeChangeState.isPreviewing ? (
            <p className="text-[var(--workbench-muted)]">{t('tasks.detail.typeChange.previewing')}</p>
          ) : typeChangePreview ? (
            <>
              <p className="text-[var(--workbench-muted)]">
                {t('tasks.detail.typeChange.preview')}
              </p>
              {typeChangeLostFields.length > 0 ? (
                <div className="grid gap-2">
                  <p className="font-semibold text-[var(--workbench-text)]">
                    {t('tasks.detail.typeChange.lostFields')}
                  </p>
                  {typeChangeLostFields.map((field) => {
                    const checked = activeTypeChangeState.acknowledgedLostCustomFieldIds.includes(field.id)
                    return (
                      <label className="flex items-start gap-2 font-medium text-[var(--workbench-muted)]" key={field.id}>
                        <input
                          checked={checked}
                          className="mt-0.5"
                          disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
                          form={editorFormId}
                          onChange={(event) => {
                            const nextIds = event.target.checked
                              ? [...activeTypeChangeState.acknowledgedLostCustomFieldIds, field.id]
                              : activeTypeChangeState.acknowledgedLostCustomFieldIds.filter((id) => id !== field.id)
                            setTypeChangeState((current) => ({
                              ...current,
                              acknowledgedLostCustomFieldIds: [...new Set(nextIds)].sort(),
                            }))
                            setFieldErrors((current) => ({ ...current, typeChange: undefined }))
                          }}
                          type="checkbox"
                        />
                        <span>{field.name}</span>
                      </label>
                    )
                  })}
                </div>
              ) : null}
              {typeChangePreview.invalidWorkflowStatusId ? (
                <label className="grid gap-1.5 font-semibold text-[var(--workbench-text)]">
                  {t('tasks.detail.typeChange.invalidStatus')}
                  <select
                    className="workbench-input h-9 px-3"
                    disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
                    form={editorFormId}
                    name="typeChangeWorkflowStatusId"
                    onChange={(event) => setTypeChangeState((current) => ({
                      ...current,
                      replacementWorkflowStatusId: event.target.value,
                    }))}
                    value={selectedTypeWorkflowStatusId}
                  >
                    {resolveCreateWorkflowStatuses(
                      configuration,
                      selectedWorkItemTypeId,
                    ).map((status) => (
                      <option key={status.id} value={status.id}>{status.name}</option>
                    ))}
                  </select>
                </label>
              ) : null}
              {typeChangePreview.missingRequiredCustomFieldIds.length > 0 ? (
                <p className="text-fg-amber-700">
                  {t('tasks.detail.typeChange.missingRequired')}
                </p>
              ) : null}
            </>
          ) : activeTypeChangeState.errorMessage ? (
            <p className="text-fg-red-700" role="alert">{activeTypeChangeState.errorMessage}</p>
          ) : null}
          {fieldErrors.typeChange ? (
            <p className="font-semibold text-fg-red-700" role="alert">{fieldErrors.typeChange}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  ) : null

  /** Renders the Work Item-wide contributor editor; shown even when a type omits the overview section. */
  const renderContributors = (): ReactNode => (
    <WorkItemContributorsEditor
      assignments={issue.contributorAssignments}
      formId={editorFormId}
      jobRoles={configuration?.jobRoles ?? []}
      draftState={contributorDraftState}
      key={editorIdentity + ':contributors'}
      locale={locale}
      memberDirectory={contributorDirectory}
      memberOptions={contributorOptions}
      ownerUserId={issue.assigneeUserId}
      readOnly={isIssueReadOnly}
    />
  )

  /** Renders the acceptance criteria editor and the completion gate they feed. */
  const renderAcceptanceCriteria = (): ReactNode => (
    <>
      <WorkItemAcceptanceCriteriaEditor
        criteria={issue.acceptanceCriteria}
        draftState={acceptanceCriteriaDraftState}
        formId={editorFormId}
        key={`acceptance-criteria:${editorIdentity}`}
        locale={locale}
        readOnly={isIssueReadOnly}
      />
      <WorkItemCompletionGateStatus
        acceptanceCriteria={issue.acceptanceCriteria}
        approvalSummary={issue.approvalSummary}
        locale={locale}
        {...(canCorrectIssueActualDates && issue.statusCategory !== 'completed'
          // The manager who may correct actual dates is the one who may override the Gate.
          ? { overrideFormId: editorFormId }
          : {})}
        policy={configuration?.completionGate}
        pullRequestSource={{
          accessToken: softwareFactoryEnabled ? accessToken : undefined,
          teamId: issue.teamId,
          workItemId: issue.id,
        }}
      />
    </>
  )

  /**
   * Renders the Work Item-wide contributor and acceptance criteria editors; shown even when a type
   * omits the overview section.
   */
  const renderContributorsEditor = (): ReactNode => (
    <>
      {renderContributors()}
      {renderAcceptanceCriteria()}
    </>
  )

  // Keys written in the saved description, as links, because the description is edited as plain text.
  const mentionedWorkItemKeys = [...new Set(findWorkItemKeys(issue.description ?? '', workItemKeyPrefixes).map((match) => match.key))]
    .filter((key) => key !== issue.key)
  /**
   * Lists the Work Item keys written in the saved description, each opening its key URL in a new tab.
   *
   * @returns The list of key links, or nothing when the description names no other Work Item.
   */
  const renderMentionedWorkItemKeys = (): ReactNode => mentionedWorkItemKeys.length > 0 ? (
    <nav
      aria-label={t('issues.key.mentioned')}
      className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-semibold text-[var(--workbench-muted)]"
      data-testid="work-item-mentioned-keys"
    >
      <span>{t('issues.key.mentioned')}</span>
      {mentionedWorkItemKeys.map((key) => (
        <a
          className="font-mono text-[var(--workbench-primary-text)] underline underline-offset-2"
          href={createWorkItemKeyPath(key)}
          key={key}
          rel="noreferrer noopener"
          target="_blank"
        >
          {key}
        </a>
      ))}
    </nav>
  ) : null

  /** Renders the title input of the overview section. */
  const renderTitleInput = (): ReactNode => (
    <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
      {t('issues.column.title')}
      <input
        className="workbench-input w-full min-w-0 px-3 py-2 text-lg font-semibold disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
        defaultValue={activeAiDraft?.title?.value ?? resolveIssueTitle(issue, t)}
        form={editorFormId}
        key={`${editorIdentity}:title:${activeAiDraft?.title ? aiSeedRevision : 0}`}
        name="title"
        required
      />
    </label>
  )

  /** Renders the Project, owner, and priority selectors of the overview section. */
  const renderOverviewFields = (): ReactNode => (
    <div className="workbench-panel-muted grid grid-cols-1 gap-3 p-3">
      <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
        {t('issues.create.project')}
        <select
          className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
          form={editorFormId}
          name="assignedProjectId"
          onChange={(event) => setSelectedProject({
            revision: draftRevision,
            value: event.target.value,
          })}
          value={selectedProjectId}
        >
          {canAssignUnassigned ? (
            <option value="">{t('issues.project.unassigned')}</option>
          ) : null}
          {projects.map((project) => (
            <option key={project.id} value={project.id}>{project.name}</option>
          ))}
        </select>
      </label>
      <div className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
        {/* The help sits outside the label so it describes the select without joining its name. */}
        <label htmlFor={`${editorFormId}-owner`}>{t('workItems.owner.label')}</label>
        <span
          className="text-xs font-normal text-[var(--workbench-muted)]"
          id={`${editorFormId}-owner-help`}
        >
          {t('workItems.owner.help')}
        </span>
        <select
          aria-describedby={`${editorFormId}-owner-help`}
          id={`${editorFormId}-owner`}
          className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
          defaultValue={issue.assigneeUserId}
          form={editorFormId}
          key={editorIdentity + ':assignee'}
          name="assigneeUserId"
        >
          {!hasSelectedAssigneeOption ? (
            <option value={issue.assigneeUserId}>{resolveWorkItemAssignee(issue)}</option>
          ) : null}
          {assigneeOptions.map((member) => (
            <option key={member.id} value={member.id}>{formatProjectMemberOption(member)}</option>
          ))}
        </select>
      </div>
      <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
        {t('tasks.column.priority')}
        <select
          className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
          defaultValue={activeAiDraft?.priority?.value ?? issue.priority}
          form={editorFormId}
          key={`${editorIdentity}:priority:${activeAiDraft?.priority ? aiSeedRevision : 0}`}
          name="priority"
        >
          {issuePriorities.map((priority) => (
            <option key={priority} value={priority}>{t(`tasks.priority.${priority}`)}</option>
          ))}
        </select>
      </label>
    </div>
  )

  /** Renders the customer impact of the overview, which does not depend on scheduling being shown. */
  const renderCustomerImpact = (): ReactNode => customerImpact && hasWorkItemDetailPanel('team', 'customer-impact')
    ? <CustomerImpactPanel signal={customerImpact} t={t} />
    : null

  /** Renders where the Work Item came from in Team Triage, for members who may open Team Triage. */
  const renderTriageProvenance = (): ReactNode => canAccessTriage && issue ? (
    <div className="grid gap-2 empty:hidden">
      <WorkItemTriageProvenanceContainer
        accessToken={accessToken}
        sourceTriageEntryId={issue.sourceTriageEntryId}
        t={t}
        teamId={issue.teamId}
        triageContextSnapshots={triageContextSnapshots ?? []}
        workItemId={issue.id}
      />
    </div>
  ) : null

  /** Renders one configured Team Issue detail section in its persisted order. */
  const renderDetailSection = (section: WorkItemDetailSectionId): ReactNode => {
    switch (section) {
      case 'overview':
        return (
          <>
          <fieldset
            className="contents"
            disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
          >
            <section className="grid min-w-0 gap-3" data-testid="team-issue-detail-overview">
              {renderWorkItemTypeControl()}
              {renderTitleInput()}
              {renderOverviewFields()}
              {renderContributorsEditor()}
              {renderCustomerImpact()}
            </section>
          </fieldset>
          {renderTriageProvenance()}
          </>
        )
      case 'description':
        return (
          <>
            <MarkdownDescriptionField
              artifacts={artifacts}
              defaultValue={activeAiDraft?.description?.value ?? issue.description}
              disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
              form={editorFormId}
              key={`${editorIdentity}:description:${activeAiDraft?.description ? aiSeedRevision : 0}`}
              label={t('issues.create.description')}
              name="description"
              onUploadingChange={setIsDescriptionUploading}
              readOnly={isIssueReadOnly}
              t={t}
            />
            {renderMentionedWorkItemKeys()}
          </>
        )
      case 'custom-fields':
        return hasCustomFields ? (
          <fieldset
            className="contents"
            disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
          >
            <div className="workbench-panel-muted p-4">
              <WorkItemFieldsEditor
                definitions={customFieldEditorDefinitions}
                errors={fieldErrors}
                formId={editorFormId}
                locale={locale}
                personOptions={personOptions}
                projectId={selectedProjectId || undefined}
                values={issue.customFieldValues}
                key={editorIdentity}
              />
            </div>
          </fieldset>
        ) : null
      case 'workflow':
        return (
          <fieldset
            className="contents"
            disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
          >
            <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
              {t('tasks.column.status')}
              <select
                className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
                defaultValue={seededWorkflowStatusId}
                form={editorFormId}
                key={editorIdentity + ':workflow:' + selectedWorkItemTypeId + ':' + currentWorkflowStatusId + ':' + (hasApplicableAiWorkflowStatus ? aiSeedRevision : 0)}
                name="workflowStatusId"
              >
                {workflowStatuses.map((status) => (
                  <option key={status.id} value={status.id}>{status.name}</option>
                ))}
              </select>
            </label>
          </fieldset>
        )
      case 'schedule':
        return (
          <div className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            <span>{t('tasks.schedule.title')}</span>
            <output className="min-h-9 rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] px-3 py-2 font-medium text-[var(--workbench-muted)]">
              {describeTeamIssueSchedule(issue.schedule, t)}
            </output>
            {isIssueReadOnly || !onPreviewScheduleChange || !onConfirmScheduleChange ? null : (
              <div className="workbench-panel-muted grid gap-2 p-3 font-normal">
                {staleScheduleConfirm === `${issue.teamId}:${issue.id}` ? (
                  <p className="text-sm font-semibold text-fg-red-700" data-testid="team-issue-schedule-stale" role="alert">
                    {t('tasks.schedule.previewStale')}
                  </p>
                ) : null}
                <TeamIssueScheduleEditor
                  disabled={isAiSummaryOperationPending || isIssueUpdatePending}
                  // Starts again from each saved revision, and never carries a draft to another item.
                  key={`${issue.teamId}:${issue.id}:${issue.revision}:schedule`}
                  onConfirm={confirmSchedule}
                  onPreview={previewSchedule}
                  schedule={issue.schedule}
                  t={t}
                />
              </div>
            )}
            <div className="workbench-panel-muted p-3 font-normal">
              <WorkItemEffortProgressEditor
                // Unlike the other forms, it resets to every new revision, including its own saves.
                editorIdentity={[issue.teamId, issue.id, issue.revision].join(':')}
                item={issue}
                // Remounts per Work Item so a save still pending for another item never carries over.
                key={`${issue.teamId}:${issue.id}:effort`}
                locale={locale}
                {...(configuration?.progressMode ? { progressMode: configuration.progressMode } : {})}
                canEditEstimate
                {...(onUpdateIssue ? { onSave: saveEffortProgress } : {})}
                // A pending mutation only disables the inputs, so typed values survive a failed save.
                disabled={isAiSummaryOperationPending || isIssueUpdatePending}
                readOnly={isIssueReadOnly}
              />
            </div>
            {hasWorkItemDetailPanel('team', 'actual-dates') ? (
              <TaskActualDatesPanel
                canCorrect={canCorrectIssueActualDates && !isIssueReadOnly}
                disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}
                onCorrect={(patch) => {
                  void correctActualDates(patch).catch(() => undefined)
                }}
                t={t}
                task={issue}
              />
            ) : null}
            {accessToken && issue.assignedProjectId && hasWorkItemDetailPanel('team', 'schedule-baseline') ? (
              <TaskScheduleBaselinePanel
                accessToken={accessToken}
                // Capturing needs Project management, not Work Item write access.
                canCapture={Boolean(canCorrectActualDates?.(issue))}
                disabled={false}
                projectId={issue.assignedProjectId}
                t={t}
                task={issue}
              />
            ) : null}
          </div>
        )
      case 'relations':
        return (
          <>
            {planningSnapshot ? (
              <div className={layout === 'page' ? 'min-w-0' : 'border-t border-[var(--workbench-border)] bg-surface px-6 py-6'}>
                <WorkItemDependencyPanel
                  canManageEndpoint={canManageDependencyEndpoint}
                  currentEndpoint={{ teamId: issue.teamId, workItemId: issue.id }}
                  onCreate={isAiSummaryOperationPending ? undefined : onCreateScheduleDependency}
                  onDelete={isAiSummaryOperationPending ? undefined : onDeleteScheduleDependency}
                  onUpdate={isAiSummaryOperationPending ? undefined : onUpdateScheduleDependency}
                  snapshot={planningSnapshot}
                  t={t}
                />
              </div>
            ) : null}
            <div className={layout === 'page' ? 'min-w-0' : 'border-t border-[var(--workbench-border)] px-6 py-6'}>
              <WorkItemRelationsEditor
                candidates={relationCandidates.map((candidate) => ({
                  id: candidate.id,
                  title: resolveIssueTitle(candidate, t),
                }))}
                currentWorkItemId={issue.id}
                isLoading={isRelationsLoading}
                locale={locale}
                onAddRelation={onAddRelation && !isAiSummaryOperationPending
                  ? (input) => onAddRelation(issue.id, input)
                  : undefined}
                onDeleteRelation={onDeleteRelation && !isAiSummaryOperationPending
                  ? (relation) => onDeleteRelation(issue.id, relation)
                  : undefined}
                readOnly={isAiSummaryOperationPending || (!onAddRelation && !onDeleteRelation)}
                relations={relations}
              />
            </div>
          </>
        )
      case 'files':
        return (
          <>
            {artifacts ? (
              <IssueArtifactsPanel
                completionTransitions={workflowStatuses.filter(
                  (status) => status.id !== currentWorkflowStatusId,
                )}
                controller={artifacts}
                currentMemberKey={currentWorkspaceMemberKey}
                locale={locale}
                members={workspaceMembers}
              />
            ) : null}
            {externalLinksAccessToken && hasWorkItemDetailPanel('team', 'external-links') ? (
              <WorkItemExternalLinksPanelContainer
                accessToken={externalLinksAccessToken}
                canManage={canManageExternalLinks && !isAiSummaryOperationPending}
                locale={locale}
                teamId={issue.teamId}
                workItemId={issue.id}
              />
            ) : null}
            {accessToken && hasWorkItemDetailPanel('team', 'slack-messages') ? (
              <WorkItemSlackMessagesPanelContainer
                key={`${issue.teamId}:${issue.id}:slack-messages`}
                accessToken={accessToken}
                locale={locale}
                teamId={issue.teamId}
                workItemId={issue.id}
              />
            ) : null}
            {accessToken && hasWorkItemDetailPanel('team', 'web-links') ? (
              <WorkItemWebLinksPanelContainer
                // Remounts per Work Item so a typed URL never carries over to another one.
                key={`${issue.teamId}:${issue.id}:web-links`}
                accessToken={accessToken}
                canManage={!isIssueReadOnly && !isAiSummaryOperationPending}
                locale={locale}
                teamId={issue.teamId}
                workItemId={issue.id}
              />
            ) : null}
            {accessToken && issue.teamId && hasWorkItemDetailPanel('team', 'github-activity') ? (
              <WorkItemGitHubActivityPanelContainer
                accessToken={accessToken}
                locale={locale}
                teamId={issue.teamId}
                workItemId={issue.id}
              />
            ) : null}
            <RelatedDocuments
              accessToken={accessToken}
              onPromoteToContext={documentContextPromotion.onPromoteToContext}
              t={t}
              targetId={'team/' + issue.teamId + '/issue/' + issue.id}
              targetKind="work-item"
            />
          </>
        )
      case 'time':
        return accessToken ? (
          <WorkItemTimePanelContainer
            accessToken={accessToken}
            key={issue.teamId + ':' + issue.id + ':time'}
            locale={locale}
            {...(currentWorkspaceMemberKey ? { memberKey: currentWorkspaceMemberKey } : {})}
            {...(issue.schedule.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: issue.schedule.plannedEffortMinutes })}
            readOnly={isIssueReadOnly}
            remainingEffortMinutes={resolveRecordedRemainingEffortMinutes(issue)}
            teamId={issue.teamId}
            timesheetHref={createMyTimePath()}
            workItemId={issue.id}
          />
        ) : null
      case 'activity':
        return collaboration ? (
          <>
          {agentRunReports.loadNotice}
          <IssueCollaborationPanel
            aiAssistance={collaborationAiAssistance}
            route={collaborationRoute}
            artifacts={artifacts}
            contextDraft={documentContextPromotion.documentContextDraft}
            key={issue.teamId + ':' + issue.id}
            commentSessionDraftKey={createIssueCommentSessionDraftKey(issue.teamId, issue.id)}
            controller={collaboration}
            currentMemberKey={currentWorkspaceMemberKey}
            focusedCommentId={focusedCommentId}
            focusedRootCommentId={focusedRootCommentId}
            locale={locale}
            members={workspaceMembers}
            onAiSummaryOperationPendingChange={(pending) => reportAiOperationPending('collaboration', pending)}
            onCommentDraftDirtyChange={handleCommentDraftDirtyChange}
            onContextDraftConsumed={documentContextPromotion.onContextDraftConsumed}
            readOnlyMessage={collaborationReadOnlyMessage}
            renderCommentDetails={agentRunReports.renderCommentDetails}
            timelineRecords={timelineRecords}
            {...(riskPromotion && !collaborationReadOnlyMessage ? { riskPromotion } : {})}
          />
          </>
        ) : null
      default:
        return null
    }
  }

  /** Renders the decision, duplicate, and archive actions of the Work Item header. */
  const renderHeaderActions = (): ReactNode => (
    <>
      {onUpdateIssue && issue.assignedProjectId ? (
        <RecordDecisionButton
          key={issue.id}
          accessToken={accessToken}
          createPrefill={() => ({ title: resolveIssueTitle(issue, t), relatedWorkItemIds: [issue.id] })}
          disabled={isAiSummaryOperationPending}
          draftKey={`work-item:${issue.teamId}:${issue.id}`}
          defaultProject={{ teamId: issue.teamId, id: issue.assignedProjectId }}
          lockProject
          origin="work-item"
          projects={projects.map((project) => ({ teamId: issue.teamId, id: project.id, name: project.name }))}
          t={t}
          workItemOptions={[{ id: issue.id, label: issue.key ? `${issue.key} ${issue.title}` : issue.title }]}
        />
      ) : null}
      {onDuplicateIssue ? (
        <button
          className="workbench-button-secondary h-8 px-3 text-xs"
          data-testid="team-issue-duplicate"
          disabled={isAiSummaryOperationPending}
          onClick={() => onDuplicateIssue(issue)}
          type="button"
        >
          {t('issues.duplicate.action')}
        </button>
      ) : null}
      {onArchiveIssue ? (
        <WorkItemArchiveButton
          archived={issue.archivedAt !== undefined}
          disabled={isAiSummaryOperationPending || isIssueUpdatePending}
          key={`${issue.teamId}:${issue.id}`}
          onArchiveChange={(archived) => onArchiveIssue(issue, archived)}
          t={t}
        />
      ) : null}
    </>
  )

  /** Renders the agent handoff and the AI planning assistant that sit above the editors. */
  const renderAssistancePanels = (): ReactNode => (
    <>
    <WorkItemOriginNotice
      description={issue.description ?? ''}
      descriptionShown={hasDescriptionSection}
      key={issue.id}
      onMarkReviewed={onUpdateIssue && !isIssueUpdatePending && !isAiSummaryOperationPending ? markOriginReviewed : undefined}
      origin={issue.origin}
      t={t}
      title={issue.title}
    />
    {softwareFactoryEnabled ? (
      <TaskHandoffPanel
        accessToken={accessToken}
        configuration={configuration}
        includeDescription={hasDescriptionSection}
        onMoveToStatus={onUpdateIssue && !isIssueUpdatePending && !isAiSummaryOperationPending ? moveToWorkflowStatus : undefined}
        t={t}
        task={issue}
      />
    ) : null}
    {aiPlanningAssistanceEnabled && accessToken ? (
      <AiWorkItemPlanningAssistant
        accessToken={accessToken}
        // Only fields this editor shows are copied, and a status must be one the type offers.
        canAdoptDraft={(draft) => {
          const offersField = Boolean((hasOverviewSection && (draft.title || draft.priority)) ||
            (hasDescriptionSection && draft.description) || (hasWorkflowSection && draft.status))
          return offersField && (draft.status === undefined || workflowStatuses.some((status) => status.id === draft.status?.value))
        }}
        isMutationPending={isIssueUpdatePending || isAiSummaryOperationPending}
        key={createAiAssistantSessionKey(aiSummarySource)}
        locale={locale}
        onAuthenticatedApiError={onAuthenticatedApiError}
        // Decisions and structure adoption hold the same save guard as the Summary assistant,
        // so a save cannot change the source revision and remount this assistant mid-way.
        onOperationPendingChange={(pending) => reportAiOperationPending('planning', pending)}
        {...(isIssueReadOnly ? {} : { onAdopt: adoptAiPlanningDraft, shouldConfirmAdoption: hasUnsavedPlanningFieldEdits })}
        resolveStatusLabel={(statusId) => workflowStatuses.find((status) => status.id === statusId)?.name ?? statusId}
        resolveWorkItemLabel={(endpoint) => planningSnapshot?.workItems.find(
          (workItem) => workItem.teamId === endpoint.teamId && workItem.id === endpoint.workItemId,
        )?.title ?? `${endpoint.teamId} / ${endpoint.workItemId}`}
        source={aiSummarySource}
        structureAdoption={isIssueReadOnly
          ? undefined
          : {
              childTypes: resolveAllowedChildWorkItemTypes(workItemTypes, currentWorkItemTypeId)
                .map((type) => ({ id: type.id, name: type.name })),
              parent: {
                ...(issue.assignedProjectId ? { assignedProjectId: issue.assignedProjectId } : {}),
                assigneeUserId: issue.assigneeUserId,
                teamId: issue.teamId,
                workItemId: issue.id,
                workItemTypeId: currentWorkItemTypeId,
              },
            }}
        t={t}
      />
    ) : null}
    </>
  )

  /** Renders the Agent Run panel; Agent claims are operational state, so every Work Item type shows it. */
  const renderAgentRuns = (): ReactNode => accessToken && softwareFactoryEnabled ? (
    <WorkItemAgentRunsPanelContainer
      accessToken={accessToken}
      displayedWorkItem={issue}
      key={issue.teamId + ':' + issue.id + ':agent-runs'}
      locale={locale}
      teamId={issue.teamId}
      workItemId={issue.id}
    />
  ) : null

  /** Renders the save button with the read-only notice and the last save failure. */
  const renderSaveControls = (): ReactNode => (
    <>
      <button
        className="workbench-button-primary h-10 px-4 disabled:border-slate-300 disabled:bg-slate-300"
        disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending || isDescriptionUploading}
        form={editorFormId}
        type="submit"
      >
        {t('issues.detail.save')}
      </button>
      {isIssueReadOnly ? (
        <p className="text-sm font-medium text-[var(--workbench-muted)]">
          {t('issues.detail.readOnlyPermission')}
        </p>
      ) : null}
      {detailErrorMessage ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-bold text-fg-red-600">{detailErrorMessage}</p>
          {onRetryDetail ? (
            <button className="workbench-button-secondary min-h-[44px] px-3" data-testid="team-issue-detail-retry" onClick={onRetryDetail} type="button">
              {t('issues.error.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  )

  /**
   * Lists the page parts that need the person: where the latest failed save stopped, a comment a
   * notification points to, and a decision drafted from a related document.
   *
   * @returns Reveal requests for the page.
   */
  const readPageReveals = (): WorkItemPageReveal[] => {
    const contextDraft = documentContextPromotion.documentContextDraft
    return [
      ...(saveFailureReveal ? [saveFailureReveal] : []),
      ...(detailErrorReveal ? [detailErrorReveal] : []),
      ...(focusedCommentReveal ? [focusedCommentReveal] : []),
      ...(contextDraft ? [{ view: 'timeline', source: contextDraft } satisfies WorkItemPageReveal] : []),
    ]
  }

  /**
   * Lists the right-column groups of the Work Item page, leaving out those the type hides or the
   * session cannot read.
   *
   * @returns Groups in the order the page shows them.
   */
  const readPageGroups = (): WorkItemPageGroup[] => {
    const fieldsDisabled = isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending
    const hasScheduleSection = detailSectionOrder.includes('schedule')
    const hasTimeSection = detailSectionOrder.includes('time')
    const groups: WorkItemPageGroup[] = [{
      id: 'assignment',
      content: (
        <>
          <fieldset className="contents" disabled={fieldsDisabled}>
            {hasOverviewSection ? renderOverviewFields() : null}
            {renderContributors()}
          </fieldset>
          {hasOverviewSection ? renderCustomerImpact() : null}
          {/* Where the Work Item came from stays traceable even for types without an overview. */}
          {renderTriageProvenance()}
        </>
      ),
    }]
    if (hasWorkflowSection || hasScheduleSection) {
      groups.push({
        id: 'schedule',
        content: (
          <>
            {hasWorkflowSection ? renderDetailSection('workflow') : null}
            {hasScheduleSection ? renderDetailSection('schedule') : null}
          </>
        ),
      })
    }
    // Time and Agent Runs both read through the session, so without one the group has nothing to show.
    if (accessToken && (hasTimeSection || softwareFactoryEnabled)) {
      groups.push({
        id: 'effort',
        content: (
          <>
            {hasTimeSection ? renderDetailSection('time') : null}
            {renderAgentRuns()}
          </>
        ),
      })
    }
    if (detailSectionOrder.includes('relations')) {
      groups.push({ id: 'relations', content: renderDetailSection('relations') })
    }
    // Files, links, and documents all read through the artifacts controller or the session.
    if (detailSectionOrder.includes('files') && (artifacts || accessToken || externalLinksAccessToken)) {
      groups.push({ id: 'files', content: renderDetailSection('files') })
    }
    groups.push({
      id: 'classification',
      content: (
        <>
          {renderWorkItemTypeControl()}
          {hasCustomFields ? renderDetailSection('custom-fields') : null}
        </>
      ),
    })
    return groups
  }

  if (layout === 'page') {
    return (
      <WorkItemPage
        acceptanceCriteria={(
          <fieldset className="contents" disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}>
            {renderAcceptanceCriteria()}
          </fieldset>
        )}
        assistance={renderAssistancePanels()}
        body={(
          <>
            {hasOverviewSection ? (
              <fieldset className="contents" disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}>
                {renderTitleInput()}
              </fieldset>
            ) : null}
            {hasDescriptionSection ? renderDetailSection('description') : null}
          </>
        )}
        editorForm={(
          <form
            aria-hidden="true"
            className="hidden"
            id={editorFormId}
            onSubmit={submitEditorForm}
          />
        )}
        groups={readPageGroups()}
        reveals={readPageReveals()}
        header={(
          <WorkItemPageHeader
            actions={renderHeaderActions()}
            backLink={backLink}
            keyActions={(
              <>
                {issue.key && hasWorkItemDetailPanel('team', 'key-actions')
                  ? <WorkItemKeyActions key={issue.key} t={t} workItemKey={issue.key} />
                  : null}
                {/* The watch button lives in the timeline, so a type without it keeps one in the header. */}
                {collaboration && !renderedDetailSectionOrder.includes('activity')
                  ? <StandaloneIssueWatch controller={collaboration} t={t} />
                  : null}
              </>
            )}
            ownerName={resolveWorkItemAssignee(issue)}
            priorityBadge={<IssuePriorityBadge priority={issue.priority} t={t} />}
            saveControls={renderSaveControls()}
            statusBadge={<IssueStatusBadge configuration={configuration} issue={issue} />}
            t={t}
            title={resolveIssueTitle(issue, t)}
          />
        )}
        t={t}
        timeline={renderedDetailSectionOrder.includes('activity') ? renderDetailSection('activity') : null}
      />
    )
  }

  return (
    <aside
      className="workbench-detail-pane min-h-0 min-w-0 max-[1080px]:border-l-0 max-[1080px]:border-t"
      data-testid="team-issue-detail-pane"
    >
      <form
        aria-hidden="true"
        className="hidden"
        id={editorFormId}
        onSubmit={submitEditorForm}
      />
      <div className="grid min-w-0 gap-4 px-6 py-7">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="workbench-eyebrow">{t('tasks.detail.title')}</p>
            <p className="mt-1 truncate text-lg font-semibold leading-6 text-[var(--workbench-text)]">
              {resolveIssueTitle(issue, t)}
            </p>
            {issue.key && hasWorkItemDetailPanel('team', 'key-actions') ? (
              <div className="mt-2">
                <WorkItemKeyActions key={issue.key} t={t} workItemKey={issue.key} />
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {renderHeaderActions()}
            <IssuePriorityBadge priority={issue.priority} t={t} />
          </div>
        </div>
        {renderAssistancePanels()}
        <div className="grid min-w-0 gap-4">
          {!hasOverviewSection ? renderWorkItemTypeControl() : null}
          {renderedDetailSectionOrder.map((section) => (
            <Fragment key={section}>{renderDetailSection(section)}</Fragment>
          ))}
          {!hasOverviewSection ? (
          // Same mutation lock as the overview section, so a draft cannot change while it saves.
          <fieldset className="contents" disabled={isIssueReadOnly || isAiSummaryOperationPending || isIssueUpdatePending}>
            {renderContributorsEditor()}
          </fieldset>
        ) : null}
          {!hasCustomFieldSection && hasCustomFields
            ? <Fragment>{renderDetailSection('custom-fields')}</Fragment>
            : null}
          {renderAgentRuns()}
        </div>
        {renderSaveControls()}
      </div>
    </aside>
  )
}

/**
 * Picks the fields edited by the detail forms other than the effort editor, in a fixed order.
 *
 * @param item - Team Issue to read.
 * @returns The fields, compared to decide whether the forms' unsaved input must reset.
 */
function pickTeamIssueDraftFields(item: TeamIssue): unknown {
  return [
    item.teamId,
    item.title,
    item.description,
    item.assignedProjectId,
    item.assigneeUserId,
    item.priority,
    // The status select is keyed by the saved status instead, so a status-only save, such as the
    // Ready action, refreshes that select without discarding the other unsaved input.
    item.workItemTypeId,
    item.customFieldValues,
    item.contributorAssignments,
    item.acceptanceCriteria,
  ]
}
