import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import type {
  DocumentChecklistItem,
  DocumentMention,
  DocumentPresenceSelection,
  WhiteboardNoteObject,
} from '@mukuroji/contracts'
import type {
  DocumentExportFormat,
  DocumentKind,
  DocumentPermission,
  DocumentRelation,
  DocumentScope,
  WhiteboardFrame,
} from '@mukuroji/contracts'
import {
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router'
import {
  createMutationRequestContext,
  createMutationRequestRunner,
} from '../shared/api/mutationHeaders'
import {
  canMutateWorkspaceContent,
} from '../auth/api'
import { useCurrentUser } from '../auth/queries/useCurrentUser'
import { buildLoginRedirectPath } from '../auth/model/loginReturnPath'
import { clearAuthSession, getAuthSession } from '../auth/session'
import { useSessionDraft } from '../auth/useSessionDraft'
import { signOutWithPushCleanup } from '../notifications/mutations/usePushDevice'
import {
  useWorkspaceSidebarController,
} from '../shared/ui/sidebar'
import {
  createTranslator,
  getInitialLocale,
  type Locale,
  type MessageKey,
} from '../shared/i18n/i18n'
import type { ProjectDirectoryTeam } from '../projects/api'
import { decisionPrefillFromSelection } from '../projects/model/projectDecisionForm'
import { RecordDecisionButton } from '../projects/ui/RecordDecisionButton'
import { useProjectDirectory } from '../projects/queries/useProjectDirectory'
import {
  createDocumentPath,
  createWorkItemSearchPath,
} from '../shared/routing/paths'
import { useWorkspaceRouteContext } from '../workspace/ui/WorkspaceRouteProvider'
import { useWorkspaceAccess } from '../workspace/queries/useWorkspaceAccess'
import type { MentionableMember, MentionSuggestionsFailure } from '../shared/lib/memberMentions'
import { aiAssistanceUiEnabled } from '../features/ai-assistance/model/aiAssistanceRollout'
import {
  applyDocumentOperations,
  applyDocumentOperationsWithConflictAwareness,
  archiveDocument,
  createDocument,
  createDocumentComment,
  createDocumentShare,
  deleteDocumentPresence,
  deleteDocumentShare,
  exportDocument,
  favoriteDocument,
  getDocument,
  getDocumentCollection,
  getNextDocumentCollectionPage,
  getDocumentBacklinksBatch,
  getDocumentComments,
  getDocumentVersions,
  instantiateDocument,
  markDocumentRecent,
  resolveDocumentComment,
  restoreDocument,
  restoreDocumentVersion,
  unfavoriteDocument,
  updateDocument,
  updateDocumentPresence,
  DocumentsApiError,
  DocumentRevisionConflictError,
  type CreateDocumentCommentInput,
  type CreateDocumentInput,
  type CreateDocumentShareInput,
  type DocumentBacklink,
  type DocumentComment,
  type DocumentCollection,
  type DocumentOperation,
  type DocumentOperationSaveResult,
  type DocumentPresence,
  type DocumentRecord,
  type DocumentShare,
  type DocumentSummary,
  type DocumentVersion,
  type RevokeDocumentShareInput,
  type WhiteboardConnector,
  type WhiteboardObject,
} from './api'
import {
  useDocument,
  useDocumentBacklinksBatch,
  useDocumentCollection,
  useDocumentComments,
  useDocumentCommentThread,
  useDocumentPresence,
  useDocumentShares,
  useDocumentVersions,
  useLatestDocumentCacheWriter,
} from './queries/useDocumentQueries'
import {
  DocumentContextPanel,
  type DocumentContextTab,
} from './ui/DocumentContextPanel'
import {
  DocumentEditor,
  DocumentReadOnlyContent,
} from './ui/DocumentEditor'
import { DocumentHome } from './ui/DocumentHome'
import { ChecklistWorkItemDialog } from './ui/ChecklistWorkItemDialog'
import { useEditorSelectionText } from './ui/useEditorSelectionText'
import {
  useChecklistAssigneeOptions,
  type ChecklistAssigneeOptionsState,
} from './queries/useChecklistAssigneeOptions'
import {
  ChecklistWorkItemCreateRunningError,
  createKeepingUncertainInput,
  currentChecklistWorkItemSession,
  forgetUnlinkedWorkItem,
  canSendChecklistWorkItemRequest,
  isCurrentChecklistWorkItemSession,
  joinOrStartChecklistWorkItemCreate,
  rememberUnlinkedWorkItem,
  sharedChecklistWorkItemCreateOptions,
  uncertainCreates,
  unlinkedKey,
  unlinkedWorkItems,
} from './mutations/checklistWorkItemCreateState'
import {
  ActionItemWorkItemError,
  type ActionItemWorkItemFailure,
} from './mutations/useActionItemWorkItemCreation'
import { useChecklistWorkItemCreation } from './mutations/useChecklistWorkItemCreation'
import type {
  BuiltInDocumentTemplateKey,
  BuiltInTemplateCreateOptions,
} from './model/builtInTemplates'
import { replaceLoadedDocumentComment } from './model/comments'
import { useBuiltInTemplateDocumentCreation } from './mutations/useBuiltInTemplateDocumentCreation'
import { useDocumentCommentChanges } from './mutations/useDocumentCommentChanges'
import { useMarkdownDocumentImport } from './mutations/useMarkdownDocumentImport'
import type {
  MarkdownDocumentImportRequest,
  MarkdownImportErrorCode,
} from './model/markdownImport'
import type {
  MarkdownFolderImportFailure,
  MarkdownFolderImportRequest,
} from './model/markdownFolderImport'
import {
  createDocumentWorkItemRelation,
  createDocumentWorkItemSourceKey,
  findDocumentWorkItemId,
  hasDocumentWorkItemSource,
  type ChecklistWorkItemInput,
  type DocumentWorkItemSource,
} from './model/checklistWorkItems'
import { exportDocumentSubtreeMarkdown } from './queries/documentSubtreeExport'
import {
  DocumentShareDialog,
  type CreateDocumentShareDraftInput,
} from './ui/DocumentShareDialog'
import {
  DocumentTree,
} from './ui/DocumentTree'
import {
  focusFirstModalElement,
  trapModalFocus,
} from './ui/modalFocus'
import {
  applyDocumentOperationsLocally,
  changesDocumentBacklinks,
  createDocumentMutationQueue,
  createDefaultDocumentTitle,
  createDocumentOperationId,
  deduplicateDocumentRelationTargets,
  DocumentOperationChunkSaveError,
  isDocumentTitleCommitCurrent,
  isDocumentTitleDirty,
  resolveDocumentMutationRevision,
  resolvePendingPublicShareCreateRequest,
  refreshDocumentOperationCachesAfterFailure,
  runAfterSavingDocumentDraft,
  saveAllPendingDocumentChanges,
  saveDocumentOperationChunks,
  shouldAdoptIncomingDocument,
  shouldScheduleDocumentAutosave,
  type DocumentDraftSaveGuard,
  type DocumentOperationChunkSavedListener,
  type PendingPublicShareCreateRequest,
  type DocumentSaveStatus,
} from './model/document'
import {
  createDocumentSessionDraftKey,
  parseDocumentSessionDraft,
  recoverDocumentSessionDraftOperations,
  type DocumentSessionDraft,
} from './model/documentSessionDraft'
import { useDocumentRealtime } from './queries/useDocumentRealtime'
import { WhiteboardCanvas } from './ui/WhiteboardCanvas'

const emptyTeams: ProjectDirectoryTeam[] = []
const emptyDocuments: DocumentSummary[] = []
const emptyComments: DocumentComment[] = []
const emptyVersions: DocumentVersion[] = []
const emptyPresence: DocumentPresence[] = []
const emptyShares: DocumentShare[] = []
const emptyBacklinks: DocumentBacklink[] = []
const documentPresenceRefreshInterval = 4_000
// With change signals, presence is re-read when others join, move or leave; this only drops
// expired leases.
const documentPresenceRealtimeFallbackInterval = 60_000
const documentPresenceHeartbeatInterval = 12_000
const documentAutosaveDelay = 550

/**
 * DocumentScreen が描画する API-backed data です。
 */
export type DocumentScreenData = {
  /**
   * 現在 user が Workspace/Project scope に Document を作成できるかどうかです。
   */
  canCreateDocuments: boolean
  /**
   * Normalized member key of the current user, selected first as a Work Item owner.
   */
  currentUserKey?: string
  /**
   * Whether a page is being created from a bundled template.
   */
  isCreatingFromBuiltInTemplate?: boolean
  /**
   * Whether a page is being created from Markdown.
   */
  isImportingMarkdown?: boolean
  /**
   * Sidebar と Project scope に表示する directory です。
   */
  teams: ProjectDirectoryTeam[]
  /**
   * Document tree/home に表示する node 一覧です。
   */
  documents: DocumentSummary[]
  /**
   * Active tree にさらに node があるかどうかです。
   */
  hasMoreActiveDocuments?: boolean
  /**
   * Archive tree にさらに node があるかどうかです。
   */
  hasMoreArchivedDocuments?: boolean
  /**
   * URL で選択された Document detail です。
   */
  selectedDocument?: DocumentRecord
  /**
   * 選択中 Document の comments です。
   */
  comments: DocumentComment[]
  /**
   * Notification deep link から focus する comment ID です。
   */
  focusedCommentId?: string
  /**
   * Work Item の承認 link から確認する version ID です。
   */
  focusedVersionId?: string
  /**
   * さらに古い comments を取得できるかどうかです。
   */
  hasMoreComments?: boolean
  /**
   * 選択中 Document の versions です。
   */
  versions: DocumentVersion[]
  /**
   * さらに古い versions を取得できるかどうかです。
   */
  hasMoreVersions?: boolean
  /**
   * 選択中 Document の active presence です。
   */
  presence: DocumentPresence[]
  /**
   * 選択中 Document の guest/public shares です。
   */
  shares: DocumentShare[]
  /**
   * 選択中 Document の backlinks です。
   */
  backlinks: DocumentBacklink[]
  /**
   * さらに backlinks を取得できるかどうかです。
   */
  hasMoreBacklinks?: boolean
}

/**
 * DocumentScreen から API container へ通知する action です。
 */
export type DocumentScreenActions = {
  /**
   * Document detail を選択する action です。
   */
  selectDocument: (documentId?: string) => void
  /**
   * Active または archive tree の次 page を取得する action です。
   */
  loadMoreDocuments?: (archived: boolean) => Promise<void>
  /**
   * Document node を作成する action です。
   */
  createDocument?: (
    kind: DocumentKind,
    scope: DocumentScope,
    parentId?: string,
  ) => Promise<void>
  /**
   * Template を instantiate する action です。
   */
  instantiateTemplate?: (templateId: string) => Promise<void>
  /**
   * Creates a page from a template bundled with every Workspace.
   */
  createDocumentFromBuiltInTemplate?: (
    key: BuiltInDocumentTemplateKey,
    options: BuiltInTemplateCreateOptions,
  ) => Promise<void>
  /**
   * Creates a page from pasted or uploaded Markdown and resolves with why the
   * Markdown cannot become a page, if it cannot.
   */
  importMarkdown?: (
    request: MarkdownDocumentImportRequest,
  ) => Promise<MarkdownImportErrorCode | undefined>
  /**
   * Creates folders and pages from the Markdown files of a folder and
   * resolves with why the folder cannot be imported, if it cannot.
   */
  importMarkdownFolder?: (
    request: MarkdownFolderImportRequest,
  ) => Promise<MarkdownFolderImportFailure | undefined>
  /**
   * Reads the latest saved Document, such as before creating a Work Item for
   * one of its elements or after a link whose result is unknown.
   */
  readDocument?: (documentId: string) => Promise<DocumentRecord>
  /**
   * Creates a Work Item and returns its canonical ID.
   */
  createWorkItem?: (
    source: DocumentWorkItemSource,
    input: ChecklistWorkItemInput,
    shouldSend?: () => boolean,
  ) => Promise<string>
  /**
   * Document metadata/permission を更新する action です。
   */
  updateDocument?: (
    documentId: string,
    expectedRevision: number,
    input: {
      /**
       * 変更後 title です。
       */
      title?: string
      /**
       * 変更後 permission です。
       */
      permission?: DocumentPermission
      /**
       * 移動先 parent ID です。
       */
      parentId?: string | null
      /**
       * 移動先 scope です。
       */
      scope?: DocumentScope
    },
  ) => Promise<DocumentRecord>
  /**
   * Block/whiteboard operation を保存する action です。
   */
  applyOperations?: (
    documentId: string,
    expectedRevision: number,
    operations: DocumentOperation[],
    onChunkSaved?: DocumentOperationChunkSavedListener,
    shouldSend?: () => boolean,
  ) => Promise<DocumentOperationSaveResult>
  /**
   * Tree node を別 folder/scope へ移動する action です。
   */
  moveDocument?: (
    document: DocumentSummary,
    parentId: string | undefined,
    scope: DocumentScope,
  ) => Promise<void>
  /**
   * Document archive action です。
   */
  archiveDocument?: (document: DocumentRecord) => Promise<void>
  /**
   * Document restore action です。
   */
  restoreDocument?: (document: DocumentRecord) => Promise<void>
  /**
   * Favorite 状態変更 action です。
   */
  setFavorite?: (
    document: DocumentRecord,
    favorite: boolean,
  ) => Promise<void>
  /**
   * Comment 作成 action です。
   */
  createComment?: (
    documentId: string,
    input: CreateDocumentCommentInput,
  ) => Promise<void>
  /**
   * Comment resolve action です。
   */
  resolveComment?: (
    documentId: string,
    commentId: string,
  ) => Promise<void>
  /**
   * Edits the body and mentions of the viewer's own comment.
   */
  editComment?: (
    documentId: string,
    commentId: string,
    input: { body: string; mentions: DocumentMention[] },
  ) => Promise<void>
  /**
   * Deletes the viewer's own comment.
   */
  deleteComment?: (
    documentId: string,
    commentId: string,
  ) => Promise<void>
  /**
   * 次の comment page を取得する action です。
   */
  loadMoreComments?: () => Promise<void>
  /**
   * Version restore action です。
   */
  restoreVersion?: (
    documentId: string,
    versionId: string,
  ) => Promise<DocumentRecord>
  /**
   * 次の version page を取得する action です。
   */
  loadMoreVersions?: () => Promise<void>
  /**
   * 次の backlink pages を取得する action です。
   */
  loadMoreBacklinks?: () => Promise<void>
  /**
   * Share 作成 action です。
   */
  createShare?: (
    documentId: string,
    input: CreateDocumentShareDraftInput,
  ) => Promise<void>
  /**
   * Share revoke action です。
   */
  deleteShare?: (
    documentId: string,
    input: RevokeDocumentShareInput,
  ) => Promise<void>
  /**
   * Document export action です。
   */
  exportDocument?: (
    documentId: string,
    format: DocumentExportFormat,
  ) => Promise<void>
  /**
   * Exports a document and its visible descendants as one Markdown file.
   */
  exportDocumentSubtree?: (document: DocumentRecord) => Promise<void>
  /**
   * Focus 中 block/object を presence へ反映する action です。
   */
  setActiveAnchor?: (anchorId?: string) => void
  /**
   * Backlink/Whiteboard link navigation action です。
   */
  navigate?: (path: string) => void
  /**
   * Logout action です。
   */
  logout?: () => void
}

/**
 * Storybook 兼用 DocumentScreen の props です。
 */
export type DocumentScreenProps = {
  /** Workspace API token used to search link targets and show their titles. */
  accessToken?: string
  /** Members offered by display name after `@` in comment composers. */
  mentionMembers?: readonly MentionableMember[]
  /** Set when the mention candidates failed to load. */
  mentionSuggestionsFailure?: MentionSuggestionsFailure
  /** Active Workspace member token used only for explicit AI Brief requests. */
  aiAssistanceAccessToken?: string
  /** Whether the dependent AI API deployment has enabled the route-level controls. */
  aiAssistanceEnabled?: boolean
  /** Reports authenticated AI failures to the owning document route session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /**
   * 表示 locale です。
   */
  locale: Locale
  /**
   * ヘッダーに表示する user label です。
   */
  userLabel: string
  /**
   * User avatar の頭文字です。
   */
  userInitial: string
  /**
   * API-backed screen data です。
   */
  data: DocumentScreenData
  /**
   * Container へ通知する actions です。
   */
  actions: DocumentScreenActions
  /**
   * 初回 data を読み込み中かどうかです。
   */
  isLoading?: boolean
  /**
   * Document/list load error message です。
   */
  errorMessage?: string
  /**
   * Context panel data を読み込み中かどうかです。
   */
  isContextLoading?: boolean
  /**
   * Storybook で初期表示する context tab です。
   */
  initialContextTab?: DocumentContextTab
  /**
   * Context tab の表示状態を API container へ通知する callback です。
   */
  onContextTabChange?: (tab?: DocumentContextTab) => void
  /**
   * Storybook で share dialog を初期表示するかどうかです。
   */
  initialShareDialogOpen?: boolean
  /**
   * Browser back を含む route 遷移へ現在の draft guard を登録する callback です。
   */
  onNavigationGuardChange?: (
    guard?: DocumentDraftSaveGuard,
  ) => void
}

/**
 * 認証・SWR・Documents API を presentation screen へ接続する route page です。
 */
export function DocumentPage() {
  const workspace = useWorkspaceRouteContext()
  const navigate = useNavigate()
  const location = useLocation()
  /** Set once the page leaves for sign-in, so unsaved edits kept for later do not block it. */
  const isLeavingForSignInRef = useRef(false)
  const { closeMobileSidebar } = useWorkspaceSidebarController()
  const params = useParams()
  const [searchParams] = useSearchParams()
  const [session] = useState(() => getAuthSession())
  const [locale] = useState<Locale>(() => getInitialLocale())
  const [presenceClientId] = useState(createPresenceClientId)
  const [activeAnchorId, setActiveAnchorId] = useState<string>()
  const activeAnchorRef = useRef(activeAnchorId)
  const [mutationRunner] = useState(createMutationRequestRunner)
  const pendingPublicShareCreateRef = useRef<
    PendingPublicShareCreateRequest | undefined
  >(undefined)
  const [enqueueDocumentMutation] = useState(
    createDocumentMutationQueue,
  )
  const navigationGuardRef = useRef<
    DocumentDraftSaveGuard | undefined
  >(undefined)
  const isResolvingBlockedNavigationRef = useRef(false)
  const blocker = useBlocker(
    useCallback(
      () =>
        !isLeavingForSignInRef.current &&
        (navigationGuardRef.current?.hasUnsavedChanges() ?? false),
      [],
    ),
  )
  const handleNavigationGuardChange = useCallback(
    (guard?: DocumentDraftSaveGuard) => {
      navigationGuardRef.current = guard
    },
    [],
  )
  const accessToken = session?.accessToken
  const commentChanges = useDocumentCommentChanges(accessToken)
  const documentId = params.documentId
  const routeContext = searchParams.get('context')
  const initialContextTab: DocumentContextTab | undefined =
    routeContext === 'comments'
      ? 'comments'
      : routeContext === 'versions'
        ? 'versions'
        : undefined
  const focusedVersionId = routeContext === 'versions'
    ? searchParams.get('versionId')?.trim() || undefined
    : undefined
  const focusedCommentId =
    routeContext === 'comments'
      ? readOptionalDocumentCommentId(
          searchParams.get('commentId'),
        )
      : undefined
  const focusedRootCommentId =
    readOptionalDocumentCommentId(
      searchParams.get('rootCommentId'),
    ) ?? focusedCommentId
  const contextInstanceKey =
    `${documentId ?? 'home'}:${routeContext ?? ''}:${focusedCommentId ?? ''}:${focusedVersionId ?? ''}`
  const [
    contextPanelSelection,
    setContextPanelSelection,
  ] = useState<
    readonly [string, DocumentContextTab | undefined]
  >(() => [contextInstanceKey, initialContextTab])
  // Route transition の描画中に破棄し、古い SWR key を commit させません。
  if (contextPanelSelection[0] !== contextInstanceKey) {
    setContextPanelSelection([
      contextInstanceKey,
      initialContextTab,
    ])
  }
  const t = useMemo(() => createTranslator(locale), [locale])
  // Shared with the Project's documents tab, so a create in doubt or a Work Item made but not
  // linked there is reused here instead of making a second one.
  const checklistWorkItemCreation = useChecklistWorkItemCreation({
    accessToken,
    errorMessage: t('documents.checklistWorkItem.error'),
    ...(accessToken ? sharedChecklistWorkItemCreateOptions(accessToken) : {}),
  })
  const {
    data: user,
    error: currentUserError,
    isLoading: isCurrentUserLoading,
  } = useCurrentUser(accessToken)
  // Offered by display name in comments; without it typed `@member-key` mentions still work.
  const {
    data: workspaceAccess,
    error: workspaceAccessError,
    mutate: reloadWorkspaceAccess,
  } = useWorkspaceAccess(
    accessToken,
    Boolean(user && !currentUserError),
  )
  const mentionSuggestionsFailure = workspaceAccessError && !workspaceAccess
    ? {
        message: t('documents.comments.mentionSuggestionsError'),
        retryLabel: t('documents.comments.mentionSuggestionsRetry'),
        onRetry: () => void reloadWorkspaceAccess(),
      }
    : undefined
  const {
    data: teams = emptyTeams,
    error: directoryError,
    isLoading: isDirectoryLoading,
  } = useProjectDirectory({
    accessToken,
    enabled: Boolean(user && !currentUserError),
    locale,
  })
  const {
    data: collection,
    error: documentsError,
    isLoading: isDocumentsLoading,
    mutate: mutateDocuments,
  } = useDocumentCollection(
    accessToken,
    Boolean(user && !currentUserError),
  )
  const builtInTemplateCreation = useBuiltInTemplateDocumentCreation({
    accessToken,
    locale,
    onCreated: async (documentId) => {
      await mutateDocuments()
      navigate(createDocumentPath(documentId))
    },
  })
  const markdownImport = useMarkdownDocumentImport({
    accessToken,
    onCreated: async (documentId) => {
      await mutateDocuments()
      navigate(createDocumentPath(documentId))
    },
  })
  const { connected: isRealtimeConnected } = useDocumentRealtime({
    accessToken: user && !currentUserError ? accessToken : undefined,
    documentId,
    clientId: presenceClientId,
    // Runs after render, so the SWR mutators declared below already exist.
    onChange: (part) => {
      if (part === 'document') void mutateSelectedDocument()
      else if (part === 'comments') void mutateComments()
      else void mutatePresence()
    },
  })
  const realtimeConnectedRef = useRef(isRealtimeConnected)
  useEffect(() => {
    realtimeConnectedRef.current = isRealtimeConnected
  }, [isRealtimeConnected])
  const {
    data: selectedDocument,
    error: detailError,
    isLoading: isDetailLoading,
    mutate: mutateSelectedDocument,
  } = useDocument(
    accessToken,
    documentId,
    Boolean(user && !currentUserError),
    isRealtimeConnected,
  )
  const keepLatestDocument = useLatestDocumentCacheWriter()
  const {
    data: latestCommentsPage,
    isLoading: isCommentsLoading,
    mutate: mutateComments,
  } = useDocumentComments(
    accessToken,
    selectedDocument?.id,
    true,
    isRealtimeConnected,
  )
  const [
    olderComments,
    setOlderComments,
  ] = useState<DocumentComment[]>([])
  const [
    olderCommentsCursor,
    setOlderCommentsCursor,
  ] = useState<string>()
  const [
    olderCommentsDocumentId,
    setOlderCommentsDocumentId,
  ] = useState<string>()
  const {
    data: focusedThreadComments = emptyComments,
    isLoading: isFocusedThreadLoading,
  } = useDocumentCommentThread(
    accessToken,
    selectedDocument?.id,
    focusedRootCommentId,
    focusedCommentId,
  )
  const comments = mergeById(
    mergeById(
      latestCommentsPage?.comments ?? emptyComments,
      olderCommentsDocumentId === selectedDocument?.id
        ? olderComments
        : emptyComments,
    ),
    focusedThreadComments,
  )
  const {
    data: versionsPage,
    isLoading: isVersionsLoading,
    mutate: mutateVersions,
  } = useDocumentVersions(
    accessToken,
    selectedDocument?.id,
  )
  const versions =
    versionsPage?.versions ?? emptyVersions
  const { data: presence = emptyPresence, mutate: mutatePresence } = useDocumentPresence(
    accessToken,
    selectedDocument?.id,
    isRealtimeConnected
      ? documentPresenceRealtimeFallbackInterval
      : documentPresenceRefreshInterval,
  )
  const {
    data: shares = emptyShares,
    isLoading: isSharesLoading,
    mutate: mutateShares,
  } = useDocumentShares(
    accessToken,
    selectedDocument?.id,
  )
  const backlinkTargets = useMemo(
    () => deduplicateDocumentRelationTargets(
      selectedDocument?.relations ?? [],
      selectedDocument?.kind === 'whiteboard'
        ? selectedDocument.whiteboard.objects
        : [],
    ),
    [selectedDocument],
  )
  const isBacklinkContextOpen =
    contextPanelSelection[0] === contextInstanceKey &&
    contextPanelSelection[1] === 'backlinks'
  const {
    data: backlinkCollection,
    isLoading: isBacklinksLoading,
    mutate: mutateBacklinks,
  } = useDocumentBacklinksBatch(
    accessToken,
    backlinkTargets,
    isBacklinkContextOpen,
  )
  const backlinks =
    backlinkCollection?.backlinks ?? emptyBacklinks
  const handleLoadMoreComments = async () => {
    if (!accessToken || !selectedDocument) return
    const cursor =
      olderCommentsDocumentId ===
      selectedDocument.id
        ? olderCommentsCursor
        : latestCommentsPage?.nextCursor
    if (!cursor) return
    const next = await getDocumentComments(
      accessToken,
      selectedDocument.id,
      cursor,
    )
    setOlderComments((current) =>
      mergeById(
        olderCommentsDocumentId ===
          selectedDocument.id
          ? current
          : emptyComments,
        next.comments,
      ),
    )
    setOlderCommentsCursor(next.nextCursor)
    setOlderCommentsDocumentId(selectedDocument.id)
  }
  const handleLoadMoreVersions = async () => {
    if (!accessToken || !selectedDocument) return
    await mutateVersions(
      async (current) => {
        if (!current?.nextCursor) return current
        const next = await getDocumentVersions(
          accessToken,
          selectedDocument.id,
          current.nextCursor,
        )
        return {
          versions: mergeById(
            current.versions,
            next.versions,
          ),
          nextCursor: next.nextCursor,
        }
      },
      { revalidate: false },
    )
  }
  const handleLoadMoreBacklinks = async () => {
    if (!accessToken) return
    await mutateBacklinks(
      async (current) => {
        if (!current || current.pending.length === 0) {
          return current
        }
        const next = await getDocumentBacklinksBatch(
          accessToken,
          current.pending,
        )
        return {
          backlinks: mergeBacklinks(
            current.backlinks,
            next.backlinks,
          ),
          pending: next.pending,
        }
      },
      { revalidate: false },
    )
  }
  const userLabel =
    user?.attributes.email ??
    user?.attributes.name ??
    user?.username ??
    t('workspace.user.fallback')
  const userInitial = userLabel.trim().charAt(0).toUpperCase() || 'M'
  const documents = collection?.documents ?? emptyDocuments
  const isLoading =
    !session ||
    isCurrentUserLoading ||
    Boolean(user && (isDirectoryLoading || isDocumentsLoading)) ||
    Boolean(documentId && isDetailLoading)
  const error =
    documentsError ?? directoryError ?? detailError
  const errorMessage =
    error instanceof Error ? error.message : undefined
  const canCreateDocuments =
    user?.workspaceMemberStatus === 'active' &&
    canMutateWorkspaceContent(user)

  useEffect(() => {
    if (
      blocker.state !== 'blocked' ||
      isResolvingBlockedNavigationRef.current
    ) {
      return
    }

    isResolvingBlockedNavigationRef.current = true
    void runAfterSavingDocumentDraft(
      navigationGuardRef.current,
      () => undefined,
    )
      .then((saved) => {
        if (saved) {
          closeMobileSidebar()
          blocker.proceed()
        } else {
          blocker.reset()
        }
      })
      .catch(() => blocker.reset())
      .finally(() => {
        isResolvingBlockedNavigationRef.current = false
      })
  }, [blocker, closeMobileSidebar])

  useEffect(() => {
    activeAnchorRef.current = activeAnchorId
  }, [activeAnchorId])

  useEffect(() => {
    globalThis.document.documentElement.lang = locale
    globalThis.document.title = `${selectedDocument?.title ?? t('documents.title')} | ${t('app.title')}`
  }, [locale, selectedDocument?.title, t])

  const signInPath = buildLoginRedirectPath(
    `${location.pathname}${location.search}${location.hash}`,
  )

  useEffect(() => {
    if (!session) {
      navigate(signInPath, { replace: true })
    }
  }, [navigate, session, signInPath])

  useEffect(() => {
    if (currentUserError) {
      // Clearing the session keeps the unsaved edits for this account; signing in again brings
      // the member back to this Document, where they are restored.
      isLeavingForSignInRef.current = true
      clearAuthSession()
      navigate(signInPath, { replace: true })
    }
  }, [currentUserError, navigate, signInPath])

  useEffect(() => {
    if (!accessToken || !documentId) {
      return
    }

    void mutationRunner.run(
      `document:recent:${documentId}`,
      documentId,
      (context) => markDocumentRecent(accessToken, documentId, context),
    ).then(() => mutateDocuments()).catch(() => undefined)
  }, [accessToken, documentId, mutateDocuments, mutationRunner])

  useEffect(() => {
    if (!accessToken || !documentId) {
      return
    }

    let firstHeartbeat = true
    let announcedSelectionKey: string | undefined
    const heartbeat = () => {
      const selection: DocumentPresenceSelection | null = activeAnchorRef.current
        ? selectedDocument?.kind === 'whiteboard'
          ? {
              objectIds: [activeAnchorRef.current],
              type: 'whiteboard',
            }
          : {
              anchorOffset: 0,
              blockId: activeAnchorRef.current,
              focusOffset: 0,
              type: 'text',
            }
        : null
      const selectionKey = JSON.stringify(selection)
      // Only a new lease or a moved selection is worth a signal to the other viewers.
      const announce = firstHeartbeat || selectionKey !== announcedSelectionKey
      return updateDocumentPresence(
        accessToken,
        documentId,
        { announce, clientId: presenceClientId, selection },
        createMutationRequestContext(),
      )
        .then(() => {
          // With change signals, others' announcements refresh presence; read it here only
          // for this tab's first lease or while polling.
          const shouldRefresh = firstHeartbeat || !realtimeConnectedRef.current
          firstHeartbeat = false
          announcedSelectionKey = selectionKey
          return shouldRefresh ? mutatePresence() : undefined
        })
        .catch(() => undefined)
    }

    void heartbeat()
    const intervalId = window.setInterval(
      heartbeat,
      documentPresenceHeartbeatInterval,
    )

    return () => {
      window.clearInterval(intervalId)
      void deleteDocumentPresence(
        accessToken,
        documentId,
        presenceClientId,
        createMutationRequestContext(),
      ).catch(() => undefined)
    }
  }, [
    accessToken,
    documentId,
    mutatePresence,
    presenceClientId,
    selectedDocument?.kind,
  ])

  const handleCreateDocument = async (
    kind: DocumentKind,
    scope: DocumentScope,
    parentId?: string,
  ) => {
    if (!accessToken) return
    const labels: Record<DocumentKind, string> = {
      folder: t('documents.new.folder'),
      page: t('documents.new.page'),
      template: t('documents.new.template'),
      whiteboard: t('documents.new.whiteboard'),
    }
    const baseInput = {
      parentId,
      scope,
      title: createDefaultDocumentTitle(kind, labels),
    }
    const input: CreateDocumentInput =
      kind === 'folder'
        ? { ...baseInput, kind }
        : kind === 'whiteboard'
          ? {
              ...baseInput,
              kind,
              whiteboard: { connectors: [], frames: [], objects: [] },
            }
          : { ...baseInput, blocks: [], kind }
    const created = await mutationRunner.run(
      `document:create:${kind}:${parentId ?? 'root'}`,
      JSON.stringify(input),
      (context) => createDocument(accessToken, input, context),
    )
    await mutateDocuments()
    navigate(createDocumentPath(created.id))
  }

  const handleInstantiateTemplate = async (templateId: string) => {
    if (!accessToken) return
    const input = {
      scope: { type: 'workspace' } as const,
      templateId,
    }
    const created = await mutationRunner.run(
      `document:instantiate:${templateId}`,
      JSON.stringify(input),
      (context) => instantiateDocument(accessToken, input, context),
    )
    await mutateDocuments()
    navigate(createDocumentPath(created.id))
  }

  const handleUpdateDocument = async (
    selectedId: string,
    expectedRevision: number,
    input: {
      title?: string
      permission?: DocumentPermission
      parentId?: string | null
      scope?: DocumentScope
    },
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    return enqueueDocumentMutation(async () => {
      const executeUpdate = (revision: number) => {
        const updateInput = { ...input, expectedRevision: revision }
        return mutationRunner.run(
          `document:update:${selectedId}`,
          JSON.stringify(updateInput),
          (context) =>
            updateDocument(accessToken, selectedId, updateInput, context),
        )
      }
      let updated: DocumentRecord
      try {
        updated = await executeUpdate(expectedRevision)
      } catch (error) {
        if (!(error instanceof DocumentsApiError) || error.status !== 409) {
          throw error
        }
        const latest = await getDocument(accessToken, selectedId)
        throw new DocumentRevisionConflictError(
          latest,
          error.message,
          error.code,
        )
      }
      await Promise.all([
        mutateDocuments(),
        selectedId === documentId
          ? mutateSelectedDocument(updated, { revalidate: false })
          : Promise.resolve(),
        input.title !== undefined && selectedId === documentId
          ? mutateBacklinks()
          : Promise.resolve(),
      ])
      return updated
    })
  }

  const handleApplyOperations = async (
    selectedId: string,
    expectedRevision: number,
    operations: DocumentOperation[],
    onChunkSaved?: DocumentOperationChunkSavedListener,
    shouldSend?: () => boolean,
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    return enqueueDocumentMutation(async () => {
      let saved: DocumentOperationSaveResult | undefined
      try {
        saved = await saveDocumentOperationChunks(
          operations,
          expectedRevision,
          (revision, chunk, onCommitted) => {
            const input = {
              baseRevision: revision,
              clientId: presenceClientId,
              operations: chunk,
            }
            return applyDocumentOperationsWithConflictAwareness(
              accessToken,
              selectedId,
              input,
              (candidateInput) =>
                mutationRunner.run(
                  `document:operations:${selectedId}`,
                  JSON.stringify(candidateInput),
                  (context) => {
                    // Asked right before each request goes out, after the
                    // queue and the runner.
                    if (shouldSend && !shouldSend()) {
                      throw new Error('The save was stopped before it was sent.')
                    }
                    return applyDocumentOperations(
                      accessToken,
                      selectedId,
                      candidateInput,
                      context,
                      onCommitted,
                    )
                  },
                ),
            )
          },
          onChunkSaved,
        )
      } catch (error) {
        if (error instanceof DocumentOperationChunkSaveError) {
          await refreshDocumentOperationCachesAfterFailure(
            error,
            operations,
            {
              refreshDocuments: () => mutateDocuments(),
              refreshVersions: () => mutateVersions(),
              ...(selectedId === documentId
                ? {
                    refreshSelectedDocument: (document?: DocumentRecord) =>
                      document
                        ? mutateSelectedDocument(
                            document,
                            { revalidate: true },
                          )
                        : mutateSelectedDocument(),
                  }
                : {}),
              refreshBacklinks: () => mutateBacklinks(),
            },
          )
        }
        throw error
      }
      if (!saved) {
        throw new Error('Document operation batch was empty.')
      }
      const updated = saved.document
      if (selectedId === documentId) {
        await mutateSelectedDocument(updated, { revalidate: false })
      }
      await Promise.all([
        mutateDocuments(),
        mutateVersions(),
        changesDocumentBacklinks(operations)
          ? mutateBacklinks()
          : Promise.resolve(),
      ])
      return saved
    })
  }

  const handleMoveDocument = async (
    document: DocumentSummary,
    parentId: string | undefined,
    scope: DocumentScope,
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    if (!document.capabilities.canManagePermissions) {
      throw new DocumentsApiError(
        403,
        'Manager access is required to move this document.',
        'DocumentPermissionDenied',
      )
    }

    await enqueueDocumentMutation(async () => {
      const latest = await getDocument(accessToken, document.id)
      if (!latest.capabilities.canManagePermissions) {
        throw new DocumentsApiError(
          403,
          'Manager access is required to move this document.',
          'DocumentPermissionDenied',
        )
      }
      const input = {
        expectedRevision: latest.revision,
        parentId: parentId ?? null,
        scope,
      }
      const updated = await mutationRunner.run(
        `document:update:${document.id}`,
        JSON.stringify(input),
        (context) =>
          updateDocument(accessToken, document.id, input, context),
      )
      await Promise.all([
        mutateDocuments(),
        document.id === documentId
          ? mutateSelectedDocument(updated, { revalidate: false })
          : Promise.resolve(),
      ])
    })
  }

  const handleArchiveDocument = async (document: DocumentRecord) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    await enqueueDocumentMutation(async () => {
      const latest = await getDocument(accessToken, document.id)
      await mutationRunner.run(
        `document:archive:${document.id}`,
        String(latest.revision),
        (context) =>
          archiveDocument(
            accessToken,
            document.id,
            latest.revision,
            context,
          ),
      )
      await mutateDocuments()
      if (document.id === documentId) {
        navigate(createDocumentPath())
      }
    })
  }

  const handleRestoreDocument = async (document: DocumentRecord) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    await enqueueDocumentMutation(async () => {
      const latest = await getDocument(accessToken, document.id)
      const restored = await mutationRunner.run(
        `document:restore:${document.id}`,
        String(latest.revision),
        (context) =>
          restoreDocument(
            accessToken,
            document.id,
            latest.revision,
            context,
          ),
      )
      await Promise.all([
        mutateDocuments(),
        document.id === documentId
          ? mutateSelectedDocument(restored, { revalidate: false })
          : Promise.resolve(),
      ])
    })
  }

  const handleSetFavorite = async (
    document: DocumentRecord,
    favorite: boolean,
  ) => {
    if (!accessToken) return
    await mutationRunner.run(
      `document:favorite:${document.id}`,
      String(favorite),
      (context) =>
        favorite
          ? favoriteDocument(accessToken, document.id, context)
          : unfavoriteDocument(accessToken, document.id, context),
    )
    await Promise.all([mutateDocuments(), mutateSelectedDocument()])
  }

  const handleLoadMoreDocuments = async (archived: boolean) => {
    if (!accessToken) return
    await mutateDocuments(
      async (current?: DocumentCollection) => {
        const collection =
          current ??
          await getDocumentCollection(accessToken)
        return getNextDocumentCollectionPage(
          accessToken,
          collection,
          archived,
        )
      },
      { revalidate: false },
    )
  }

  const handleCreateComment = async (
    selectedId: string,
    input: CreateDocumentCommentInput,
  ) => {
    if (!accessToken) return
    await mutationRunner.run(
      `document:comment:create:${selectedId}:${input.parentCommentId ?? 'root'}:${input.anchor.type}`,
      JSON.stringify(input),
      (context) =>
        createDocumentComment(accessToken, selectedId, input, context),
    )
    await mutateComments()
  }

  const handleResolveComment = async (
    selectedId: string,
    commentId: string,
  ) => {
    if (!accessToken) return
    const resolved = await mutationRunner.run(
      `document:comment:resolve:${selectedId}:${commentId}`,
      commentId,
      (context) =>
        resolveDocumentComment(
          accessToken,
          selectedId,
          commentId,
          context,
      ),
    )
    setOlderComments((current) =>
      current.map((comment) =>
        comment.id === resolved.id
          ? resolved
          : comment,
      ),
    )
    await mutateComments()
  }

  /**
   * Edits one comment; the mutation reconciles the cached pages and threads, and the page puts
   * the server's copy into the older pages it keeps.
   *
   * @param selectedId - Document that owns the comment.
   * @param commentId - Comment to edit.
   * @param input - New body and mentions.
   */
  const handleEditComment = async (
    selectedId: string,
    commentId: string,
    input: { body: string; mentions: DocumentMention[] },
  ) => {
    const edited = await commentChanges.editComment(selectedId, commentId, input)
    if (edited) setOlderComments((current) => replaceLoadedDocumentComment(current, edited))
  }

  /**
   * Deletes one comment and puts its placeholder into the older pages the page keeps.
   *
   * @param selectedId - Document that owns the comment.
   * @param commentId - Comment to delete.
   */
  const handleDeleteComment = async (
    selectedId: string,
    commentId: string,
  ) => {
    const deleted = await commentChanges.deleteComment(selectedId, commentId)
    if (deleted) setOlderComments((current) => replaceLoadedDocumentComment(current, deleted))
  }

  const handleRestoreVersion = async (
    selectedId: string,
    versionId: string,
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    return enqueueDocumentMutation(async () => {
      const latest = await getDocument(accessToken, selectedId)
      const restored = await mutationRunner.run(
        `document:version:restore:${selectedId}`,
        `${versionId}:${latest.revision}`,
        (context) =>
          restoreDocumentVersion(
            accessToken,
            selectedId,
            versionId,
            latest.revision,
            context,
          ),
      )
      await Promise.all([
        mutateDocuments(),
        mutateVersions(),
        selectedId === documentId
          ? mutateSelectedDocument(restored, { revalidate: false })
          : Promise.resolve(),
        selectedId === documentId
          ? mutateBacklinks()
          : Promise.resolve(),
      ])
      return restored
    })
  }

  const handleCreateShare = async (
    selectedId: string,
    input: CreateDocumentShareDraftInput,
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    await enqueueDocumentMutation(async () => {
      const pendingPublicShare =
        input.type === 'public'
          ? resolvePendingPublicShareCreateRequest(
              pendingPublicShareCreateRef.current,
              selectedId,
              input.expiresInDays,
              input.allowExport,
            )
          : undefined
      if (pendingPublicShare) {
        pendingPublicShareCreateRef.current = pendingPublicShare
      }
      const apiInput: CreateDocumentShareInput =
        input.type === 'member'
          ? input
          : pendingPublicShare!.input
      const fingerprint =
        pendingPublicShare?.fingerprint ?? JSON.stringify(apiInput)
      const created = await mutationRunner.run(
        `document:share:create:${selectedId}:${apiInput.type}`,
        fingerprint,
        (context) =>
          createDocumentShare(
            accessToken,
            selectedId,
            apiInput,
            context,
          ),
      )
      const updateCachedShares = () =>
        mutateShares(
          (current = []) => [
            ...current.filter((share) =>
              created.type === 'member'
                ? !(
                    share.type === 'member' &&
                    share.grant.memberKey ===
                      created.grant.memberKey
                  )
                : !(
                    share.type === 'public' &&
                    share.id === created.id
                  ),
            ),
            created,
          ],
          { revalidate: false },
        )
      if (apiInput.type === 'public') {
        await updateCachedShares().catch(() => undefined)
        if (
          pendingPublicShare &&
          pendingPublicShareCreateRef.current === pendingPublicShare
        ) {
          pendingPublicShareCreateRef.current = undefined
        }
        void mutateDocuments()
        return
      }
      if (
        pendingPublicShare &&
        pendingPublicShareCreateRef.current === pendingPublicShare
      ) {
        pendingPublicShareCreateRef.current = undefined
      }
      await updateCachedShares()
      const latest = await getDocument(accessToken, selectedId)
      await Promise.all([
        mutateDocuments(),
        selectedId === documentId
          ? mutateSelectedDocument(latest, { revalidate: false })
          : Promise.resolve(),
      ])
    })
  }

  const handleDeleteShare = async (
    selectedId: string,
    input: RevokeDocumentShareInput,
  ) => {
    if (!accessToken) {
      throw new Error('Missing access token.')
    }
    const shareId =
      input.type === 'public'
        ? input.publicShareId
        : `member:${input.memberKey}`
    await enqueueDocumentMutation(async () => {
      await mutationRunner.run(
        `document:share:delete:${selectedId}:${shareId}`,
        shareId,
        (context) =>
          deleteDocumentShare(accessToken, selectedId, input, context),
      )
      const latest = await getDocument(accessToken, selectedId)
      await Promise.all([
        mutateShares(),
        mutateDocuments(),
        selectedId === documentId
          ? mutateSelectedDocument(latest, { revalidate: false })
          : Promise.resolve(),
      ])
    })
  }

  const handleExport = async (
    selectedId: string,
    format: DocumentExportFormat,
  ) => {
    if (!accessToken) return
    const result = await exportDocument(accessToken, selectedId, format)
    const link = globalThis.document.createElement('a')
    link.download = result.fileName
    const objectUrl =
      result.delivery === 'inline'
        ? URL.createObjectURL(
            new Blob([result.content], { type: result.mimeType }),
          )
        : undefined
    link.href =
      result.delivery === 'inline' ? objectUrl! : result.url
    link.rel = 'noopener noreferrer'
    link.click()
    if (objectUrl) URL.revokeObjectURL(objectUrl)
  }

  /**
   * Downloads the selected document and its visible descendants as Markdown.
   *
   * @param root - Document the export starts from.
   */
  const handleExportSubtree = async (root: DocumentRecord) => {
    if (!accessToken) return
    const result = await exportDocumentSubtreeMarkdown(accessToken, root)
    const link = globalThis.document.createElement('a')
    link.download = result.fileName
    const objectUrl = URL.createObjectURL(
      new Blob([result.content], { type: 'text/markdown; charset=utf-8' }),
    )
    link.href = objectUrl
    link.rel = 'noopener noreferrer'
    link.click()
    URL.revokeObjectURL(objectUrl)
  }

  return (
    <DocumentScreen
      mentionMembers={workspaceAccess?.members}
      mentionSuggestionsFailure={mentionSuggestionsFailure}
      accessToken={accessToken}
      aiAssistanceAccessToken={(
        workspace.isAiAssistanceTaskEnabled?.('summary') ?? aiAssistanceUiEnabled
      ) ? accessToken : undefined}
      onAuthenticatedApiError={(error) => {
        const action = workspace.resolveSessionErrors([error])
        if (action) workspace.onSessionErrorAction(action)
      }}
      key={contextInstanceKey}
      actions={{
        applyOperations: handleApplyOperations,
        archiveDocument: handleArchiveDocument,
        createComment: handleCreateComment,
        deleteComment: handleDeleteComment,
        editComment: handleEditComment,
        createDocument: handleCreateDocument,
        createDocumentFromBuiltInTemplate:
          builtInTemplateCreation.createFromTemplate,
        createWorkItem: canCreateDocuments
          ? checklistWorkItemCreation.createWorkItem
          : undefined,
        readDocument: accessToken
          ? async (readId) => {
              const latest = await getDocument(accessToken, readId)
              // The read may show a save whose response was lost, such as
              // a link, so the Document read takes it unless it already has
              // a later revision, even after moving to another Document;
              // the caller checks whichever of the two is newer. Edit access
              // comes from its own read, so a read that says the Document
              // can no longer be edited is kept even over a newer body.
              const kept = await keepLatestDocument(accessToken, latest)
              return latest.capabilities.canEdit || !kept.capabilities.canEdit
                ? kept
                : { ...kept, capabilities: { ...kept.capabilities, canEdit: false } }
            }
          : undefined,
        importMarkdown: markdownImport.importMarkdown,
        importMarkdownFolder: markdownImport.importMarkdownFolder,
        createShare: handleCreateShare,
        deleteShare: handleDeleteShare,
        exportDocument: handleExport,
        exportDocumentSubtree: handleExportSubtree,
        instantiateTemplate: handleInstantiateTemplate,
        loadMoreBacklinks: handleLoadMoreBacklinks,
        loadMoreComments: handleLoadMoreComments,
        loadMoreDocuments: handleLoadMoreDocuments,
        loadMoreVersions: handleLoadMoreVersions,
        logout: () => {
          void signOutWithPushCleanup(accessToken).then(() => {
            navigate('/', { replace: true })
          })
        },
        moveDocument: handleMoveDocument,
        navigate,
        restoreDocument: handleRestoreDocument,
        restoreVersion: handleRestoreVersion,
        resolveComment: handleResolveComment,
        selectDocument: (selectedId) =>
          navigate(createDocumentPath(selectedId)),
        setActiveAnchor: setActiveAnchorId,
        setFavorite: handleSetFavorite,
        updateDocument: handleUpdateDocument,
      }}
      data={{
        backlinks,
        canCreateDocuments,
        comments,
        currentUserKey: workspace.userKey,
        isCreatingFromBuiltInTemplate: builtInTemplateCreation.isCreating,
        isImportingMarkdown: markdownImport.isImporting,
        documents,
        focusedCommentId,
        focusedVersionId,
        hasMoreActiveDocuments:
          collection?.activeCursor !== undefined,
        hasMoreArchivedDocuments:
          collection?.archivedCursor !== undefined,
        hasMoreBacklinks:
          (backlinkCollection?.pending.length ?? 0) > 0,
        hasMoreComments:
          (
            olderCommentsDocumentId ===
            selectedDocument?.id
              ? olderCommentsCursor
              : latestCommentsPage?.nextCursor
          ) !== undefined,
        hasMoreVersions:
          versionsPage?.nextCursor !== undefined,
        presence,
        selectedDocument,
        shares,
        teams,
        versions,
      }}
      errorMessage={errorMessage}
      initialContextTab={
        initialContextTab
      }
      isContextLoading={
        isCommentsLoading ||
        isFocusedThreadLoading ||
        isVersionsLoading ||
        isSharesLoading ||
        isBacklinksLoading
      }
      isLoading={isLoading}
      locale={locale}
      onContextTabChange={(tab) =>
        setContextPanelSelection([
          contextInstanceKey,
          tab,
        ])
      }
      onNavigationGuardChange={handleNavigationGuardChange}
      userInitial={userInitial}
      userLabel={userLabel}
    />
  )
}

/**
 * Global sidebar、secondary tree、editor、context drawer を描画する screen です。
 */
export function DocumentScreen({
  accessToken,
  mentionMembers,
  mentionSuggestionsFailure,
  actions,
  aiAssistanceAccessToken,
  aiAssistanceEnabled = true,
  data,
  errorMessage,
  initialContextTab,
  initialShareDialogOpen = false,
  isContextLoading = false,
  isLoading = false,
  locale,
  onAuthenticatedApiError,
  onContextTabChange,
  onNavigationGuardChange,
  userInitial,
  userLabel,
}: DocumentScreenProps) {
  const resolvedAiAssistanceAccessToken = aiAssistanceEnabled
    ? aiAssistanceAccessToken
    : undefined
  const t = useMemo(() => createTranslator(locale), [locale])
  const [isTreeDrawerOpen, setIsTreeDrawerOpen] = useState(false)
  const treeDrawerRef = useRef<HTMLDivElement>(null)
  const treeDrawerPreviousFocusRef =
    useRef<HTMLElement | undefined>(undefined)
  const [contextTab, setContextTab] =
    useState<DocumentContextTab | undefined>(initialContextTab)
  const [isAiOperationPending, setIsAiOperationPending] = useState(false)
  const isAiOperationPendingRef = useRef(false)
  const [isShareDialogOpen, setIsShareDialogOpen] =
    useState(initialShareDialogOpen)
  const hasUnsavedChangesRef = useRef(false)
  const draftGuardRef = useRef<
    DocumentDraftSaveGuard | undefined
  >(undefined)
  const [actionErrorMessage, setActionErrorMessage] =
    useState<string>()
  const [defaultCommentAnchorId, setDefaultCommentAnchorId] =
    useState<string>()
  const [isExportMenuOpen, setIsExportMenuOpen] = useState(false)
  const [isPrinting, setIsPrinting] = useState(false)
  const [checklistWorkItemTarget, setChecklistWorkItemTarget] =
    useState<ChecklistWorkItemTarget>()
  // Work Items created for an item whose link failed, keyed by source item.
  const [unlinkedChecklistWorkItems, setUnlinkedChecklistWorkItems] =
    useState<Readonly<Record<string, string>>>({})
  // Creates in doubt live outside React; this count rerenders the dialog into its locked retry
  // after one fails.
  const [, setUncertainCreateVersion] = useState(0)
  const selectedDocument = data.selectedDocument
  const checklistAssigneeState = useChecklistAssigneeOptions(
    accessToken,
    data.teams,
    selectedDocument?.scope,
    (selectedDocument?.kind === 'page' || selectedDocument?.kind === 'template') &&
      selectedDocument.blocks.some((block) => block.type === 'checklist'),
  )
  const printableDocument =
    selectedDocument?.kind === 'page' || selectedDocument?.kind === 'template'
      ? selectedDocument
      : undefined
  const decisionProjects = useMemo(
    () => listDecisionProjects(data.teams, selectedDocument?.scope),
    [data.teams, selectedDocument?.scope],
  )
  // Text selected in the body becomes the decision, so a decision written in meeting notes can be
  // recorded without copying it.
  const readSelectedText = useEditorSelectionText(selectedDocument?.id)

  /**
   * Mounts the print-only document copy, opens the browser print dialog and
   * unmounts the copy once the dialog closes.
   */
  const printSelectedDocument = () => {
    flushSync(() => setIsPrinting(true))
    try {
      globalThis.print()
    } finally {
      setIsPrinting(false)
    }
  }
  const documentAiSessionKey = selectedDocument
    ? `${selectedDocument.id}:${selectedDocument.revision}`
    : ''
  const selectedDocumentId = selectedDocument?.id
  const [mountedAiSessionKey, setMountedAiSessionKey] =
    useState(documentAiSessionKey)
  const mountedAiSessionKeyRef = useRef(documentAiSessionKey)
  const mountedAiDocumentIdRef = useRef(selectedDocumentId)
  const isContextModal = useMediaQuery('(max-width: 1279px)')

  /** Reports the mounted Document Brief operation state to mutation guards. */
  const reportAiOperationPending = useCallback((pending: boolean) => {
    isAiOperationPendingRef.current = pending
    setIsAiOperationPending(pending)
  }, [])

  useEffect(() => {
    const documentIdentityChanged =
      mountedAiDocumentIdRef.current !== selectedDocumentId
    const sessionChanged =
      mountedAiSessionKeyRef.current !== documentAiSessionKey
    if (!documentIdentityChanged && !sessionChanged) return

    // A polling revision update must not remount the assistant while its
    // request is in flight. The operation callback will trigger this effect
    // again after the request settles, at which point the stale session is
    // safely replaced with the latest revision.
    if (!documentIdentityChanged && isAiOperationPendingRef.current) {
      return
    }

    mountedAiDocumentIdRef.current = selectedDocumentId
    mountedAiSessionKeyRef.current = documentAiSessionKey
    setMountedAiSessionKey(documentAiSessionKey)
    if (documentIdentityChanged && isAiOperationPendingRef.current) {
      reportAiOperationPending(false)
    }
  }, [
    documentAiSessionKey,
    isAiOperationPending,
    reportAiOperationPending,
    selectedDocumentId,
  ])

  const ensureDraftSaved = useCallback(async () => {
    const guard = draftGuardRef.current
    const hasPendingDraft =
      hasUnsavedChangesRef.current ||
      guard?.hasUnsavedChanges() === true
    if (!hasPendingDraft) {
      return true
    }
    const saved = await guard?.savePendingChanges().catch(
      () => false,
    ) ?? false
    if (!saved) {
      setActionErrorMessage(
        t('documents.editor.saveBeforeActionError'),
      )
      return false
    }
    hasUnsavedChangesRef.current = false
    return true
  }, [t])

  const runGuardedAction = useCallback(
    async (action: () => void | Promise<void>) => {
      setActionErrorMessage(undefined)
      if (isAiOperationPendingRef.current) {
        return false
      }
      if (!(await ensureDraftSaved())) {
        return false
      }
      try {
        await action()
        return true
      } catch {
        setActionErrorMessage(t('documents.action.failed'))
        return false
      }
    },
    [ensureDraftSaved, t],
  )

  const requireSavedDraft = useCallback(async () => {
    if (!(await ensureDraftSaved())) {
      throw new Error(t('documents.editor.saveBeforeActionError'))
    }
    return draftGuardRef.current?.getCommittedRevision?.()
  }, [ensureDraftSaved, t])

  const handleUnsavedStateChange = useCallback(
    (nextHasUnsavedChanges: boolean) => {
      hasUnsavedChangesRef.current = nextHasUnsavedChanges
    },
    [],
  )
  const handleDraftGuardChange = useCallback(
    (guard?: DocumentDraftSaveGuard) => {
      draftGuardRef.current = guard
    },
    [],
  )

  /** Refuses route transitions while a Document Brief operation is in flight. */
  const savePendingChangesForNavigation = useCallback(async () => {
    if (isAiOperationPendingRef.current) {
      return false
    }
    return ensureDraftSaved()
  }, [ensureDraftSaved])

  const canCreateChecklistWorkItems = Boolean(
    selectedDocument?.capabilities.canEdit &&
      !isAiOperationPending &&
      actions.applyOperations &&
      actions.createWorkItem,
  )

  /**
   * Creates the Work Item for the checklist item or Whiteboard note in the
   * open dialog and links the element to it. A Work Item created by an
   * earlier attempt whose link failed is reused, so a retry does not create a
   * second one.
   *
   * @param input - Values confirmed in the dialog.
   */
  const submitChecklistWorkItem = async (input: ChecklistWorkItemInput) => {
    const target = checklistWorkItemTarget
    if (
      !target ||
      !selectedDocument ||
      selectedDocument.id !== target.documentId ||
      !actions.applyOperations ||
      !actions.createWorkItem
    ) {
      throw new Error(t('documents.checklistWorkItem.error'))
    }
    const messageKeys = documentWorkItemMessageKeys[target.kind]
    const session = currentChecklistWorkItemSession()
    const flushedRevision = await requireSavedDraft()
    const key = createDocumentWorkItemSourceKey(target)
    const sharedKey = accessToken ? unlinkedKey(accessToken, target) : undefined
    const unlinkedWorkItemId = unlinkedChecklistWorkItems[key] ??
      (sharedKey ? unlinkedWorkItems.get(sharedKey) : undefined)
    const linkedWorkItemId = findDocumentWorkItemId(
      selectedDocument.relations,
      target,
    )
    if (linkedWorkItemId && linkedWorkItemId !== unlinkedWorkItemId) {
      throw new Error(t(messageKeys.alreadyLinked))
    }
    const createWorkItem = actions.createWorkItem
    const readDocument = actions.readDocument
    const documentId = selectedDocument.id
    const workItemId =
      unlinkedWorkItemId ??
      (await joinOrStartChecklistWorkItemCreate(sharedKey, input, async () => {
        if (!accessToken || !readDocument) return createWorkItem(target, input)
        // A sign-out while the draft was saved ends the attempt before it
        // keeps its values or creates anything.
        if (!isCurrentChecklistWorkItemSession(session)) {
          throw new ActionItemWorkItemError('create')
        }
        // The values are kept before the read, so a dialog opened meanwhile
        // on either screen shows them locked and sends them unchanged.
        return createKeepingUncertainInput(accessToken, target, input, async (sent) => {
          // Another editor, or the documents tab, may have converted the
          // element while this dialog was open, so the latest Document is
          // read before a new create; the link is kept rather than replaced
          // by a second Work Item. The read runs inside the shared create, so
          // an attempt on either screen meanwhile joins it instead of racing
          // it. Failures use the documents tab's kinds, since it may join
          // this create.
          const latest = await readDocument(documentId).catch(() => {
            // Without the check a link saved elsewhere could be missed, so
            // nothing is created.
            throw new ActionItemWorkItemError('create')
          })
          if (findDocumentWorkItemId(latest.relations, target)) {
            throw new ActionItemWorkItemError('already-linked')
          }
          // Without edit access, or once the element is gone, the link
          // would be refused, so no Work Item is made for it.
          if (!latest.capabilities.canEdit) {
            throw new ActionItemWorkItemError('read-only')
          }
          if (!hasDocumentWorkItemSource(latest, target)) {
            throw new ActionItemWorkItemError('item-gone')
          }
          // A sign-out during the read, or while the Team's configuration
          // is read before sending, ends the attempt before it creates
          // anything.
          if (!isCurrentChecklistWorkItemSession(session)) {
            throw new ActionItemWorkItemError('create')
          }
          return createWorkItem(target, sent, () => canSendChecklistWorkItemRequest(session, accessToken))
        })
      }).catch((error: unknown) => {
        setUncertainCreateVersion((version) => version + 1)
        // A create with other values is running on either screen; the
        // dialog now shows its values locked.
        if (error instanceof ChecklistWorkItemCreateRunningError) {
          throw new Error(t(messageKeys.inProgress))
        }
        // This create's checks, and a create joined from the documents tab,
        // fail with that tab's failure kinds.
        if (!(error instanceof ActionItemWorkItemError)) throw error
        throw new Error(t(documentWorkItemFailureMessageKey(error.failure, messageKeys)))
      }))
    const isCurrentSession = () => accessToken !== undefined &&
      canSendChecklistWorkItemRequest(session, accessToken)
    // Remembered until linked, so a failed link here or on the documents tab
    // only links it later. A sign-out while the Work Item was created ends the
    // attempt before its link is sent.
    if (sharedKey && !rememberUnlinkedWorkItem(sharedKey, workItemId, session)) {
      throw new Error(t(messageKeys.linkError))
    }
    /**
     * Locks the dialog to a link-only retry, so changed values are never
     * silently dropped in favor of the Work Item that already exists, and
     * fails with the message for the element's state.
     *
     * @param latest - The Document as last read, when it could be read.
     * @param editDenied - Whether the link save was refused for lack of edit access.
     * @returns Never; it always throws.
     */
    const failLink = (
      latest: DocumentRecord | undefined,
      editDenied = false,
    ): never => {
      setUnlinkedChecklistWorkItems((current) => ({
        ...current,
        [key]: workItemId,
      }))
      // Once the element is gone a retry cannot link it, so that is said
      // instead; without edit access that is said, as a retry only links it
      // once access is back. The Work Item stays remembered either way.
      throw new Error(t(
        latest && !findDocumentWorkItemId(latest.relations, target) &&
          !hasDocumentWorkItemSource(latest, target)
          ? messageKeys.linkItemGone
          : editDenied || (latest && !latest.capabilities.canEdit)
            ? messageKeys.linkReadOnly
            : messageKeys.linkError,
      ))
    }
    // The link is checked against the latest Document, also for a Work Item
    // made earlier: a link saved meanwhile is kept, and the save names the
    // revision the check read.
    const beforeLink = readDocument
      ? await readDocument(documentId).catch(() => undefined)
      : undefined
    if (readDocument && !beforeLink) failLink(undefined)
    const linkedBeforeLink = beforeLink
      ? findDocumentWorkItemId(beforeLink.relations, target)
      : undefined
    if (linkedBeforeLink && linkedBeforeLink !== workItemId) {
      // Another Work Item was linked meanwhile; that link stays.
      if (sharedKey) forgetUnlinkedWorkItem(sharedKey, session)
      setUnlinkedChecklistWorkItems((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([entryKey]) => entryKey !== key),
        ))
      throw new Error(t(messageKeys.alreadyLinked))
    }
    if (!linkedBeforeLink) {
      if (
        beforeLink &&
        (!hasDocumentWorkItemSource(beforeLink, target) ||
          !beforeLink.capabilities.canEdit)
      ) {
        failLink(beforeLink)
      }
      if (!isCurrentSession()) throw new Error(t(messageKeys.linkError))
      try {
        await actions.applyOperations(
          selectedDocument.id,
          beforeLink?.revision ?? resolveDocumentMutationRevision(
            selectedDocument.revision,
            flushedRevision,
          ),
          [{
            operationId: createDocumentOperationId(),
            relation: createDocumentWorkItemRelation(
              target,
              workItemId,
              new Date(),
            ),
            type: 'upsert-relation',
          }],
          undefined,
          isCurrentSession,
        )
      } catch (error) {
        // The link may already be saved, by the documents tab sharing this
        // create or by this request whose response was lost; then it is done.
        const latest = readDocument && isCurrentSession()
          ? await readDocument(documentId).catch(() => undefined)
          : undefined
        if (
          !latest ||
          findDocumentWorkItemId(latest.relations, target) !== workItemId
        ) {
          // The save wraps the API error with the operations it kept.
          const cause = error instanceof DocumentOperationChunkSaveError
            ? error.originalError
            : error
          // The Work Item was deleted before it was linked, whether the target check or the
          // backlink write found it gone. It is forgotten, so the next attempt converts the
          // element again and takes the Work Item the server holds for it now.
          if (
            cause instanceof DocumentsApiError &&
            (cause.code === 'InvalidDocumentRelationTarget' ||
              cause.code === 'DocumentRelationTargetDeleted')
          ) {
            if (sharedKey) forgetUnlinkedWorkItem(sharedKey, session)
            setUnlinkedChecklistWorkItems((current) =>
              Object.fromEntries(
                Object.entries(current).filter(([entryKey]) => entryKey !== key),
              ))
            throw new Error(t(messageKeys.linkError), { cause: error })
          }
          failLink(
            latest,
            cause instanceof DocumentsApiError &&
              cause.code === 'DocumentEditDenied',
          )
        }
      }
    }
    if (sharedKey) forgetUnlinkedWorkItem(sharedKey, session)
    setUnlinkedChecklistWorkItems((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([entryKey]) => entryKey !== key),
      ))
    setChecklistWorkItemTarget(undefined)
  }

  const createDocumentAction =
    data.canCreateDocuments && actions.createDocument
      ? async (
          kind: DocumentKind,
          scope: DocumentScope,
          parentId?: string,
        ) => {
          await runGuardedAction(() =>
            actions.createDocument?.(kind, scope, parentId),
          )
        }
      : undefined

  useEffect(() => {
    if (isTreeDrawerOpen) {
      focusFirstModalElement(treeDrawerRef.current)
    }
  }, [isTreeDrawerOpen])

  useEffect(() => {
    if (!onNavigationGuardChange) {
      return
    }
    const guard: DocumentDraftSaveGuard = {
      hasUnsavedChanges: () =>
        isAiOperationPendingRef.current ||
        hasUnsavedChangesRef.current ||
        draftGuardRef.current?.hasUnsavedChanges() === true,
      savePendingChanges: savePendingChangesForNavigation,
    }
    onNavigationGuardChange(guard)
    return () => onNavigationGuardChange(undefined)
  }, [
    ensureDraftSaved,
    onNavigationGuardChange,
    savePendingChangesForNavigation,
  ])

  const openTreeDrawer = () => {
    treeDrawerPreviousFocusRef.current =
      globalThis.document.activeElement instanceof HTMLElement
        ? globalThis.document.activeElement
        : undefined
    setIsTreeDrawerOpen(true)
  }

  const closeTreeDrawer = () => {
    setIsTreeDrawerOpen(false)
    treeDrawerPreviousFocusRef.current?.focus()
  }

  const changeContextTab = useCallback(
    (tab?: DocumentContextTab) => {
      setContextTab(tab)
      onContextTabChange?.(tab)
    },
    [onContextTabChange],
  )

  const openContext = (
    tab: DocumentContextTab,
    anchorId?: string,
  ) => {
    setDefaultCommentAnchorId(anchorId)
    changeContextTab(tab)
  }

  const selectDocument = (selectedId: string) =>
    runGuardedAction(() => actions.selectDocument(selectedId))

  return (
    <>
      {isPrinting && printableDocument
        ? createPortal(
            <div className="document-print-root">
              <DocumentReadOnlyContent document={printableDocument} t={t} />
            </div>,
            globalThis.document.body,
          )
        : null}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <DocumentHeader
          contextTab={contextTab}
          isExportMenuOpen={isExportMenuOpen}
          presence={data.presence}
          selectedDocument={selectedDocument}
          t={t}
          userInitial={userInitial}
          userLabel={userLabel}
          onArchive={
            selectedDocument?.capabilities.canArchive &&
            actions.archiveDocument
              ? async () => {
                  await runGuardedAction(() =>
                    actions.archiveDocument?.(selectedDocument),
                  )
                }
              : undefined
          }
          onContextOpen={openContext}
          onExport={
            selectedDocument?.capabilities.canExport &&
            actions.exportDocument
              ? async (format) => {
                  await runGuardedAction(() =>
                    actions.exportDocument!(
                      selectedDocument.id,
                      format,
                    ),
                  )
                }
              : undefined
          }
          onExportMenuOpenChange={setIsExportMenuOpen}
          onExportSubtree={
            selectedDocument &&
            selectedDocument.kind !== 'whiteboard' &&
            !selectedDocument.archivedAt &&
            actions.exportDocumentSubtree
              ? async () => {
                  await runGuardedAction(() =>
                    actions.exportDocumentSubtree!(selectedDocument),
                  )
                }
              : undefined
          }
          onPrint={
            printableDocument
              ? async () => {
                  await runGuardedAction(printSelectedDocument)
                }
              : undefined
          }
          onFavoriteChange={
            selectedDocument && actions.setFavorite
              ? async (favorite) => {
                  await runGuardedAction(() =>
                    actions.setFavorite!(selectedDocument, favorite),
                  )
                }
              : undefined
          }
          onLogout={
            actions.logout
              ? () => {
                  void runGuardedAction(() => actions.logout?.())
                }
              : undefined
          }
          onRestore={
            selectedDocument?.capabilities.canRestore &&
            actions.restoreDocument
              ? async () => {
                  await runGuardedAction(() =>
                    actions.restoreDocument?.(selectedDocument),
                  )
                }
              : undefined
          }
          recordDecision={
            selectedDocument && selectedDocument.kind !== 'folder' && decisionProjects.length > 0 ? (
              <RecordDecisionButton
                key={selectedDocument.id}
                accessToken={accessToken}
                className="workbench-button-secondary inline-flex min-h-9 shrink-0 px-3"
                draftKey={`document:${selectedDocument.id}`}
                createPrefill={() => ({
                  ...decisionPrefillFromSelection(readSelectedText(), selectedDocument.title),
                  sources: [{
                    url: `${window.location.origin}${window.location.pathname}`,
                    label: selectedDocument.title,
                  }],
                })}
                {...(selectedDocument.scope.type === 'project' && decisionProjects.length === 1 && decisionProjects[0]
                  ? { defaultProject: decisionProjects[0], lockProject: true }
                  : {})}
                origin="document"
                projects={decisionProjects}
                t={t}
              />
            ) : undefined
          }
          onShareOpen={
            selectedDocument?.capabilities.canShare
              ? () => {
                  void runGuardedAction(() =>
                    setIsShareDialogOpen(true),
                  )
                }
              : undefined
          }
          onTreeOpen={openTreeDrawer}
        />

        {actionErrorMessage ? (
          <div
            className="flex flex-none items-center gap-3 border-b border-red-200 bg-red-50 px-4 py-2.5 text-sm font-semibold text-fg-red-800"
            role="alert"
          >
            <span className="min-w-0 flex-1">
              {actionErrorMessage}
            </span>
            <button
              aria-label={t('documents.action.dismissError')}
              className="grid h-8 w-8 flex-none place-items-center rounded-md hover:bg-red-100"
              onClick={() => setActionErrorMessage(undefined)}
              type="button"
            >
              ×
            </button>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <DocumentTree
            className="max-[1099px]:hidden"
            documents={data.documents}
            hasMoreActive={data.hasMoreActiveDocuments}
            hasMoreArchived={data.hasMoreArchivedDocuments}
            selectedDocumentId={selectedDocument?.id}
            t={t}
            teams={data.teams}
            onCreateDocument={createDocumentAction}
            onMoveDocument={
              !isAiOperationPending && actions.moveDocument
                ? async (document, parentId, scope) => {
                    await requireSavedDraft()
                    await actions.moveDocument?.(
                      document,
                      parentId,
                      scope,
                    )
                  }
                : undefined
            }
            onLoadMore={
              actions.loadMoreDocuments
                ? async (archived) => {
                    await runGuardedAction(() =>
                      actions.loadMoreDocuments?.(archived),
                    )
                  }
                : undefined
            }
            onSelectDocument={(selectedId) => {
              void selectDocument(selectedId)
            }}
          />

          {isTreeDrawerOpen ? (
            <div
              aria-label={t('documents.tree.aria')}
              aria-modal="true"
              className="fixed inset-0 z-[60] min-[1100px]:hidden"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  closeTreeDrawer()
                  return
                }
                trapModalFocus(event, treeDrawerRef.current)
              }}
              ref={treeDrawerRef}
              role="dialog"
              tabIndex={-1}
            >
              <button
                aria-label={t('documents.tree.close')}
                className="absolute inset-0 bg-slate-950/45"
                onClick={closeTreeDrawer}
                type="button"
              />
              <DocumentTree
                className="relative z-10 max-w-[calc(100vw-42px)] shadow-2xl"
                documents={data.documents}
                hasMoreActive={data.hasMoreActiveDocuments}
                hasMoreArchived={data.hasMoreArchivedDocuments}
                selectedDocumentId={selectedDocument?.id}
                t={t}
                teams={data.teams}
                onCreateDocument={createDocumentAction}
                onMoveDocument={
                  !isAiOperationPending && actions.moveDocument
                    ? async (document, parentId, scope) => {
                        await requireSavedDraft()
                        await actions.moveDocument?.(
                          document,
                          parentId,
                          scope,
                        )
                      }
                    : undefined
                }
                onRequestClose={closeTreeDrawer}
                onLoadMore={
                  actions.loadMoreDocuments
                    ? async (archived) => {
                        await runGuardedAction(() =>
                          actions.loadMoreDocuments?.(archived),
                        )
                      }
                    : undefined
                }
                onSelectDocument={(selectedId) => {
                  void selectDocument(selectedId).then((completed) => {
                    if (completed) closeTreeDrawer()
                  })
                }}
              />
            </div>
          ) : null}

          <div className="relative min-w-0 flex-1 overflow-hidden">
            {isLoading ? (
              <div className="grid h-full place-items-center px-6 text-sm font-semibold text-[var(--workbench-muted)]">
                {t('documents.loading')}
              </div>
            ) : errorMessage ? (
              <div className="grid h-full place-items-center px-6 py-12">
                <section className="workbench-panel max-w-[560px] p-8 text-center">
                  <h1 className="text-xl font-semibold text-[var(--workbench-text)]">
                    {t('documents.error.title')}
                  </h1>
                  <p
                    className="mt-2 text-sm font-medium leading-6 text-[var(--workbench-muted)]"
                    role="alert"
                  >
                    {errorMessage}
                  </p>
                </section>
              </div>
            ) : selectedDocument ? (
              <DocumentWorkspace
                accessToken={accessToken}
                checklistAssignees={checklistAssigneeState}
                key={selectedDocument.id}
                isAiOperationPending={isAiOperationPending}
                selectedDocument={selectedDocument}
                t={t}
                onActiveAnchorChange={actions.setActiveAnchor}
                onApplyOperations={actions.applyOperations}
                onCreateChecklistWorkItem={
                  canCreateChecklistWorkItems
                    ? (blockId, item) =>
                        setChecklistWorkItemTarget({
                          blockId,
                          documentId: selectedDocument.id,
                          itemId: item.id,
                          kind: 'checklist-item',
                          text: item.text,
                          ...(item.assigneeMemberKey
                            ? { assigneeMemberKey: item.assigneeMemberKey }
                            : {}),
                          ...(item.dueDate ? { dueDate: item.dueDate } : {}),
                        })
                    : undefined
                }
                onCreateNoteWorkItem={
                  canCreateChecklistWorkItems
                    ? (note) =>
                        setChecklistWorkItemTarget({
                          documentId: selectedDocument.id,
                          kind: 'whiteboard-note',
                          objectId: note.id,
                          text: note.text,
                        })
                    : undefined
                }
                onContextOpen={openContext}
                onDraftGuardChange={handleDraftGuardChange}
                onNavigate={
                  actions.navigate
                    ? (path) => {
                        void runGuardedAction(() =>
                          actions.navigate?.(path),
                        )
                      }
                    : undefined
                }
                onUnsavedStateChange={handleUnsavedStateChange}
                onUpdateDocument={actions.updateDocument}
              />
            ) : (
              <div className="h-full overflow-y-auto overscroll-contain">
                <DocumentHome
                  documents={data.documents}
                  t={t}
                  teams={data.teams}
                  isCreatingFromBuiltInTemplate={
                    data.isCreatingFromBuiltInTemplate
                  }
                  isImportingMarkdown={data.isImportingMarkdown}
                  onImportMarkdown={
                    data.canCreateDocuments && actions.importMarkdown
                      ? async (request) => {
                          let code: MarkdownImportErrorCode | undefined
                          await runGuardedAction(async () => {
                            code = await actions.importMarkdown?.(request)
                          })
                          return code
                        }
                      : undefined
                  }
                  onImportMarkdownFolder={
                    data.canCreateDocuments && actions.importMarkdownFolder
                      ? async (request) => {
                          let failure: MarkdownFolderImportFailure | undefined
                          await runGuardedAction(async () => {
                            failure = await actions.importMarkdownFolder?.(request)
                          })
                          return failure
                        }
                      : undefined
                  }
                  onCreateDocument={createDocumentAction}
                  onCreateFromBuiltInTemplate={
                    data.canCreateDocuments &&
                    actions.createDocumentFromBuiltInTemplate
                      ? (key, options) => {
                          void runGuardedAction(() =>
                            actions.createDocumentFromBuiltInTemplate?.(
                              key,
                              options,
                            ),
                          )
                        }
                      : undefined
                  }
                  onInstantiateTemplate={
                    data.canCreateDocuments
                      ? actions.instantiateTemplate
                        ? (templateId) => {
                            void runGuardedAction(() =>
                              actions.instantiateTemplate?.(
                                templateId,
                              ),
                            )
                          }
                        : undefined
                      : undefined
                  }
                  onSelectDocument={(selectedId) => {
                    void selectDocument(selectedId)
                  }}
                />
              </div>
            )}
          </div>

          {selectedDocument &&
          (contextTab || resolvedAiAssistanceAccessToken) ? (
            <>
              {contextTab ? (
                <button
                  aria-label={t('documents.context.close')}
                  className="fixed inset-0 z-40 bg-slate-950/35 min-[1280px]:hidden"
                  onClick={() => changeContextTab(undefined)}
                  type="button"
                />
              ) : null}
              <div
                className={`fixed inset-y-0 right-0 z-50 max-w-[calc(100vw-24px)] shadow-2xl min-[1280px]:static min-[1280px]:z-auto min-[1280px]:shadow-none ${contextTab ? '' : 'hidden'}`}
              >
                <DocumentContextPanel
                  linkAccessToken={accessToken}
                  mentionMembers={mentionMembers}
                  mentionSuggestionsFailure={mentionSuggestionsFailure}
                  activeTab={contextTab ?? 'brief'}
                  aiAssistanceAccessToken={resolvedAiAssistanceAccessToken}
                  aiAssistantSessionKey={mountedAiSessionKey}
                  backlinks={data.backlinks}
                  comments={data.comments}
                  defaultAnchorId={defaultCommentAnchorId}
                  document={selectedDocument}
                  focusedCommentId={data.focusedCommentId}
                  focusedVersionId={data.focusedVersionId}
                  hasMoreBacklinks={
                    data.hasMoreBacklinks
                  }
                  hasMoreComments={data.hasMoreComments}
                  hasMoreVersions={data.hasMoreVersions}
                  isLoading={isContextLoading}
                  isOpen={Boolean(contextTab)}
                  locale={locale}
                  modal={isContextModal}
                  onAuthenticatedApiError={onAuthenticatedApiError}
                  onOperationPendingChange={reportAiOperationPending}
                  t={t}
                  versions={data.versions}
                  onClose={() => changeContextTab(undefined)}
                  onCreateComment={
                    selectedDocument.capabilities.canComment &&
                    !isAiOperationPending &&
                    actions.createComment
                      ? async (
                          body,
                          mentions,
                          anchor,
                          parentCommentId,
                        ) => {
                          await requireSavedDraft()
                          await actions.createComment!(selectedDocument.id, {
                            anchor,
                            body,
                            mentions,
                            ...(parentCommentId === undefined
                              ? {}
                              : { parentCommentId }),
                          })
                        }
                      : undefined
                  }
                  onNavigate={
                    actions.navigate
                      ? (path) => {
                          void runGuardedAction(() =>
                            actions.navigate?.(path),
                          )
                        }
                      : undefined
                  }
                  onLoadMoreBacklinks={
                    actions.loadMoreBacklinks
                  }
                  onLoadMoreComments={
                    actions.loadMoreComments
                  }
                  onLoadMoreVersions={
                    actions.loadMoreVersions
                  }
                  onDeleteRelation={
                    selectedDocument.capabilities.canEdit &&
                    !isAiOperationPending &&
                    actions.applyOperations
                      ? async (relationId) => {
                          const flushedRevision =
                            await requireSavedDraft()
                          await actions.applyOperations!(
                            selectedDocument.id,
                            resolveDocumentMutationRevision(
                              selectedDocument.revision,
                              flushedRevision,
                            ),
                            [{
                              operationId: createDocumentOperationId(),
                              relationId,
                              type: 'delete-relation',
                            }],
                          )
                        }
                      : undefined
                  }
                  currentMemberKey={data.currentUserKey}
                  onEditComment={
                    selectedDocument.capabilities.canComment &&
                    !isAiOperationPending &&
                    actions.editComment
                      ? (commentId, body, mentions) =>
                          actions.editComment?.(selectedDocument.id, commentId, { body, mentions }) ??
                            Promise.resolve()
                      : undefined
                  }
                  onDeleteComment={
                    selectedDocument.capabilities.canComment &&
                    !isAiOperationPending &&
                    actions.deleteComment
                      ? (commentId) =>
                          actions.deleteComment?.(selectedDocument.id, commentId) ?? Promise.resolve()
                      : undefined
                  }
                  onResolveComment={
                    selectedDocument.capabilities.canComment &&
                    !isAiOperationPending &&
                    actions.resolveComment
                      ? (commentId) =>
                          actions.resolveComment?.(
                            selectedDocument.id,
                            commentId,
                          ) ?? Promise.resolve()
                      : undefined
                  }
                  onRestoreVersion={
                    selectedDocument.capabilities.canEdit &&
                    !isAiOperationPending &&
                    actions.restoreVersion
                      ? async (versionId) => {
                          await requireSavedDraft()
                          await actions.restoreVersion!(
                            selectedDocument.id,
                            versionId,
                          )
                        }
                      : undefined
                  }
                  onUpsertRelation={
                    selectedDocument.capabilities.canEdit &&
                    !isAiOperationPending &&
                    actions.applyOperations
                      ? async (relation: DocumentRelation) => {
                          const flushedRevision =
                            await requireSavedDraft()
                          await actions.applyOperations!(
                            selectedDocument.id,
                            resolveDocumentMutationRevision(
                              selectedDocument.revision,
                              flushedRevision,
                            ),
                            [{
                              operationId: createDocumentOperationId(),
                              relation,
                              type: 'upsert-relation',
                            }],
                          )
                        }
                      : undefined
                  }
                  onTabChange={changeContextTab}
                />
              </div>
            </>
          ) : null}
        </div>
      </section>

      {checklistWorkItemTarget &&
      selectedDocument?.id === checklistWorkItemTarget.documentId ? (
        <ChecklistWorkItemDialog
          accessToken={accessToken}
          currentUserKey={data.currentUserKey}
          defaultAssigneeKey={checklistWorkItemTarget.assigneeMemberKey}
          defaultDueDate={checklistWorkItemTarget.dueDate}
          defaultProjectId={
            selectedDocument.scope.type === 'project'
              ? selectedDocument.scope.projectId
              : undefined
          }
          itemText={checklistWorkItemTarget.text}
          linkOnly={
            unlinkedChecklistWorkItems[
              createDocumentWorkItemSourceKey(checklistWorkItemTarget)
            ] !== undefined ||
            (accessToken !== undefined &&
              unlinkedWorkItems.has(unlinkedKey(accessToken, checklistWorkItemTarget)))
          }
          retryInput={
            accessToken === undefined
              ? undefined
              : uncertainCreates.get(unlinkedKey(accessToken, checklistWorkItemTarget))
          }
          source={checklistWorkItemTarget.kind}
          t={t}
          teams={data.teams}
          onClose={() => setChecklistWorkItemTarget(undefined)}
          onSubmit={submitChecklistWorkItem}
        />
      ) : null}

      {isShareDialogOpen && selectedDocument ? (
        <DocumentShareDialog
          document={selectedDocument}
          members={mentionMembers}
          shares={data.shares}
          t={t}
          onClose={() => setIsShareDialogOpen(false)}
          onCreateShare={
            !isAiOperationPending && actions.createShare
              ? (input) =>
                  actions.createShare!(selectedDocument.id, input)
              : undefined
          }
          onDeleteShare={
            !isAiOperationPending && actions.deleteShare
              ? (input) =>
                  actions.deleteShare!(selectedDocument.id, input)
              : undefined
          }
          onPermissionChange={
            !isAiOperationPending && actions.updateDocument
              ? async (permission) => {
                  await actions.updateDocument?.(
                    selectedDocument.id,
                    selectedDocument.revision,
                    { permission },
                  )
                }
              : undefined
          }
        />
      ) : null}
    </>
  )
}

/**
 * Checklist item or Whiteboard note the Work Item dialog is open for, with
 * the text used as the initial Work Item title.
 */
type ChecklistWorkItemTarget = DocumentWorkItemSource & {
  /** Element text used as the initial Work Item title. */
  text: string
  /** Owner saved on the checklist item, offered first as the Work Item owner. */
  assigneeMemberKey?: string
  /** Deadline saved on the checklist item, used as the initial due date. */
  dueDate?: string
}

/**
 * Failure messages shown for each kind of Document element.
 */
const documentWorkItemMessageKeys: Readonly<Record<
  DocumentWorkItemSource['kind'],
  Readonly<Record<'alreadyLinked' | 'inProgress' | 'itemGone' | 'linkError' | 'linkItemGone' | 'linkReadOnly' | 'readOnly', MessageKey>>
>> = {
  'checklist-item': {
    alreadyLinked: 'documents.checklistWorkItem.alreadyLinked',
    inProgress: 'documents.checklistWorkItem.inProgress',
    itemGone: 'documents.checklistWorkItem.itemGone',
    linkError: 'documents.checklistWorkItem.linkError',
    linkItemGone: 'documents.checklistWorkItem.linkItemGone',
    linkReadOnly: 'documents.checklistWorkItem.linkReadOnly',
    readOnly: 'documents.checklistWorkItem.readOnly',
  },
  'whiteboard-note': {
    alreadyLinked: 'documents.noteWorkItem.alreadyLinked',
    inProgress: 'documents.noteWorkItem.inProgress',
    itemGone: 'documents.noteWorkItem.itemGone',
    linkError: 'documents.noteWorkItem.linkError',
    linkItemGone: 'documents.noteWorkItem.linkItemGone',
    linkReadOnly: 'documents.noteWorkItem.linkReadOnly',
    readOnly: 'documents.noteWorkItem.readOnly',
  },
}

/**
 * Picks the message for a failed Work Item create from a Document element.
 *
 * @param failure - Why the create, or the documents tab's create it joined, stopped.
 * @param messageKeys - Messages of the element's kind.
 * @returns Message key to show in the dialog.
 */
function documentWorkItemFailureMessageKey(
  failure: ActionItemWorkItemFailure,
  messageKeys: (typeof documentWorkItemMessageKeys)[DocumentWorkItemSource['kind']],
): MessageKey {
  if (failure === 'already-linked') return messageKeys.alreadyLinked
  if (failure === 'item-gone') return messageKeys.itemGone
  if (failure === 'read-only') return messageKeys.readOnly
  if (failure === 'in-progress') return messageKeys.inProgress
  return 'documents.checklistWorkItem.error'
}

/**
 * Document detail 内の local operation queue と autosave を管理します。
 */
type DocumentWorkspaceProps = {
  /**
   * Whiteboard の Work Item 検索と title 表示に使う Workspace API token です。
   */
  accessToken?: string
  /**
   * Members offered as checklist item owners and used to show owner names.
   */
  checklistAssignees?: ChecklistAssigneeOptionsState
  /**
   * API から取得した選択中 Document です。
   */
  selectedDocument: DocumentRecord
  /** Whether the mounted AI Brief is performing a generation or decision. */
  isAiOperationPending?: boolean
  /**
   * 表示文言を解決する翻訳関数です。
   */
  t: (key: MessageKey) => string
  /**
   * Focus 中 anchor 変更 callback です。
   */
  onActiveAnchorChange?: (anchorId?: string) => void
  /**
   * Operation batch 保存 callback です。
   */
  onApplyOperations?: (
    documentId: string,
    expectedRevision: number,
    operations: DocumentOperation[],
    onChunkSaved?: DocumentOperationChunkSavedListener,
  ) => Promise<DocumentOperationSaveResult>
  /**
   * Context drawer open callback です。
   */
  onContextOpen: (tab: DocumentContextTab, anchorId?: string) => void
  /**
   * Starts creating a Work Item from a checklist item; omission hides the action.
   */
  onCreateChecklistWorkItem?: (
    blockId: string,
    item: DocumentChecklistItem,
  ) => void
  /**
   * Starts creating a Work Item from a Whiteboard note; omission hides the action.
   */
  onCreateNoteWorkItem?: (note: WhiteboardNoteObject) => void
  /**
   * Route navigation と破壊的操作へ現在の draft guard を登録します。
   */
  onDraftGuardChange?: (guard?: DocumentDraftSaveGuard) => void
  /**
   * Work Item link navigation callback です。
   */
  onNavigate?: (path: string) => void
  /**
   * Navigation guard 用の未保存状態変更 callback です。
   */
  onUnsavedStateChange?: (hasUnsavedChanges: boolean) => void
  /**
   * Title/permission 更新 callback です。
   */
  onUpdateDocument?: (
    documentId: string,
    expectedRevision: number,
    input: {
      /**
       * 変更後 title です。
       */
      title?: string
      /**
       * 変更後 permission です。
       */
      permission?: DocumentPermission
      /**
       * 移動先 parent ID です。
       */
      parentId?: string | null
      /**
       * 移動先 scope です。
       */
      scope?: DocumentScope
    },
  ) => Promise<DocumentRecord>
}

/**
 * Coordinates document editing, queued operations, and the context drawer.
 *
 * Editing and destructive actions are disabled while a document-scoped AI operation is pending,
 * while local drafts and revision guards remain owned by this workspace surface.
 *
 * @param props - Selected document, persistence callbacks, navigation hooks, and AI state.
 * @returns The editable document workspace.
 */
function DocumentWorkspace({
  accessToken,
  checklistAssignees,
  isAiOperationPending = false,
  onActiveAnchorChange,
  onApplyOperations,
  onContextOpen,
  onCreateChecklistWorkItem,
  onCreateNoteWorkItem,
  onDraftGuardChange,
  onNavigate,
  onUnsavedStateChange,
  onUpdateDocument,
  selectedDocument,
  t,
}: DocumentWorkspaceProps) {
  const [localDocument, setLocalDocument] = useState(selectedDocument)
  const [saveStatus, setSaveStatus] =
    useState<DocumentSaveStatus>('idle')
  const saveStatusRef = useRef<DocumentSaveStatus>('idle')
  const [titleDirty, setTitleDirty] = useState(false)
  const titleDirtyRef = useRef(false)
  const titleGenerationRef = useRef(0)
  const titleValueRef = useRef(selectedDocument.title)
  const committedTitleRef = useRef(selectedDocument.title)
  const pendingOperationsRef = useRef<DocumentOperation[]>([])
  /** Operations sent in the save request now running, kept when the session ends mid-save. */
  const inFlightOperationsRef = useRef<DocumentOperation[]>([])
  // Revision the unsaved part of the running save is based on, advanced as each chunk is saved.
  const flushBaseRevisionRef = useRef<number | undefined>(undefined)
  const saveTimerRef = useRef<number | undefined>(undefined)
  const revisionRef = useRef(selectedDocument.revision)
  const generationRef = useRef(0)
  const activeFlushRef = useRef<Promise<boolean> | undefined>(
    undefined,
  )
  const activeTitleCommitRef = useRef<
    Promise<boolean> | undefined
  >(undefined)
  const flushRef = useRef<() => Promise<boolean>>(
    async () => true,
  )
  const isAiOperationPendingRef = useRef(isAiOperationPending)
  useEffect(() => {
    isAiOperationPendingRef.current = isAiOperationPending
  }, [isAiOperationPending])
  const editable =
    localDocument.capabilities.canEdit &&
    Boolean(onApplyOperations) &&
    !isAiOperationPending
  const hasUnsavedChanges =
    titleDirty ||
    pendingOperationsRef.current.length > 0 ||
    saveStatus === 'saving' ||
    saveStatus === 'conflict' ||
    saveStatus === 'error'

  useEffect(() => {
    onUnsavedStateChange?.(hasUnsavedChanges)
    if (!hasUnsavedChanges) return

    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', preventUnload)
    return () => window.removeEventListener('beforeunload', preventUnload)
  }, [hasUnsavedChanges, onUnsavedStateChange])

  useEffect(() => {
    saveStatusRef.current = saveStatus
  }, [saveStatus])

  useEffect(() => {
    if (shouldAdoptIncomingDocument({
      hasDirtyTitle: titleDirty,
      incomingRevision: selectedDocument.revision,
      localRevision: revisionRef.current,
      // Operations still being sent are unsaved too, so the incoming Document must not hide them.
      pendingOperationCount:
        pendingOperationsRef.current.length + inFlightOperationsRef.current.length,
      saveStatus,
    })) {
      setLocalDocument(selectedDocument)
      revisionRef.current = selectedDocument.revision
      titleValueRef.current = selectedDocument.title
      committedTitleRef.current = selectedDocument.title
      titleDirtyRef.current = false
      setTitleDirty(false)
    }
  }, [saveStatus, selectedDocument, titleDirty])

  const flushOperations = useCallback(async () => {
    if (isAiOperationPendingRef.current) {
      return false
    }
    if (!onApplyOperations) {
      return pendingOperationsRef.current.length === 0
    }

    if (activeFlushRef.current) {
      return activeFlushRef.current
    }

    if (pendingOperationsRef.current.length === 0) {
      return true
    }

    if (saveTimerRef.current !== undefined) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = undefined
    }

    const activeFlush = (async () => {
      saveStatusRef.current = 'saving'
      setSaveStatus('saving')
      while (pendingOperationsRef.current.length > 0) {
        const operations = pendingOperationsRef.current
        pendingOperationsRef.current = []
        inFlightOperationsRef.current = operations
        const savedGeneration = generationRef.current
        const expectedRevision = revisionRef.current
        flushBaseRevisionRef.current = expectedRevision

        try {
          const saved = await onApplyOperations(
            localDocument.id,
            expectedRevision,
            operations,
            (chunk, committedRevision) => {
              // Chunks already saved must not be sent again after the session ends: the next
              // session uses another client identity, so the API would refuse their IDs.
              inFlightOperationsRef.current = inFlightOperationsRef.current.slice(chunk.length)
              flushBaseRevisionRef.current = committedRevision
            },
          )
          inFlightOperationsRef.current = []
          flushBaseRevisionRef.current = undefined
          const updated = saved.document
          const canAdoptSavedDocument =
            generationRef.current === savedGeneration &&
            !titleDirtyRef.current
          revisionRef.current = canAdoptSavedDocument
            ? updated.revision
            : saved.committedRevision
          setLocalDocument((current) =>
            canAdoptSavedDocument
              ? updated
              : {
                  ...current,
                  capabilities: updated.capabilities,
                  revision: saved.committedRevision,
                  updatedAt: updated.updatedAt,
                },
          )
        } catch (error) {
          inFlightOperationsRef.current = []
          flushBaseRevisionRef.current = undefined
          const chunkError =
            error instanceof DocumentOperationChunkSaveError
              ? error
              : new DocumentOperationChunkSaveError(error, operations)
          const originalError = chunkError.originalError
          pendingOperationsRef.current = coalesceDocumentOperations([
            ...chunkError.remainingOperations,
            ...pendingOperationsRef.current,
          ])
          const { lastCommittedRevision, lastSavedDocument } = chunkError
          // A chunk committed before its detail could be read still advances the revision.
          if (lastCommittedRevision !== undefined) {
            revisionRef.current = lastCommittedRevision
            setLocalDocument((current) => ({
              ...current,
              ...(lastSavedDocument
                ? {
                    capabilities: lastSavedDocument.capabilities,
                    updatedAt: lastSavedDocument.updatedAt,
                  }
                : {}),
              revision: lastCommittedRevision,
            }))
          }
          if (
            originalError instanceof DocumentRevisionConflictError
          ) {
            revisionRef.current =
              originalError.latestDocument.revision
            setLocalDocument((current) => ({
              ...current,
              capabilities:
                originalError.latestDocument.capabilities,
              revision: originalError.latestDocument.revision,
              updatedAt: originalError.latestDocument.updatedAt,
            }))
          }
          const nextSaveStatus =
            originalError instanceof DocumentsApiError &&
            originalError.status === 409
              ? 'conflict'
              : 'error'
          saveStatusRef.current = nextSaveStatus
          setSaveStatus(nextSaveStatus)
          return false
        }
      }
      saveStatusRef.current = 'saved'
      setSaveStatus('saved')
      return true
    })()
    activeFlushRef.current = activeFlush

    try {
      return await activeFlush
    } finally {
      if (activeFlushRef.current === activeFlush) {
        activeFlushRef.current = undefined
      }
    }
  }, [localDocument.id, onApplyOperations])

  useEffect(() => {
    flushRef.current = flushOperations
  }, [flushOperations])

  useEffect(
    () => () => {
      if (saveTimerRef.current !== undefined) {
        window.clearTimeout(saveTimerRef.current)
      }
    },
    [],
  )

  const queueOperation = (operation: DocumentOperation) => {
    if (isAiOperationPendingRef.current) return
    onUnsavedStateChange?.(true)
    generationRef.current += 1
    pendingOperationsRef.current = coalesceDocumentOperations([
      ...pendingOperationsRef.current,
      operation,
    ])
    setLocalDocument((current) =>
      applyDocumentOperationsLocally(current, [operation]),
    )
    if (!shouldScheduleDocumentAutosave(saveStatusRef.current)) {
      return
    }
    saveStatusRef.current = 'saving'
    setSaveStatus('saving')
    if (saveTimerRef.current !== undefined) {
      window.clearTimeout(saveTimerRef.current)
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = undefined
      void flushRef.current()
    }, documentAutosaveDelay)
  }

  const performTitleCommit = useCallback(async () => {
    if (isAiOperationPendingRef.current) {
      return false
    }
    const title = titleValueRef.current.trim()
    const savedTitleGeneration = titleGenerationRef.current
    if (
      !onUpdateDocument ||
      !localDocument.capabilities.canEdit
    ) {
      return !titleDirtyRef.current
    }
    if (!title) {
      return false
    }
    if (!titleDirtyRef.current) {
      return true
    }

    const operationsSaved = await flushRef.current()
    if (!operationsSaved || pendingOperationsRef.current.length > 0) {
      return false
    }
    if (
      !isDocumentTitleCommitCurrent(
        savedTitleGeneration,
        titleGenerationRef.current,
      )
    ) {
      return true
    }
    saveStatusRef.current = 'saving'
    setSaveStatus('saving')
    try {
      const updated = await onUpdateDocument(
        localDocument.id,
        revisionRef.current,
        { title },
      )
      revisionRef.current = updated.revision
      committedTitleRef.current = updated.title
      const titleIsStillCurrent =
        isDocumentTitleCommitCurrent(
          savedTitleGeneration,
          titleGenerationRef.current,
        )
      setLocalDocument((current) => ({
        ...current,
        capabilities: updated.capabilities,
        revision: updated.revision,
        ...(titleIsStillCurrent ? { title: updated.title } : {}),
        updatedAt: updated.updatedAt,
      }))
      if (titleIsStillCurrent) {
        titleValueRef.current = updated.title
        titleDirtyRef.current = false
        setTitleDirty(false)
      }
      saveStatusRef.current = 'saved'
      setSaveStatus('saved')
      return true
    } catch (error) {
      if (error instanceof DocumentRevisionConflictError) {
        revisionRef.current = error.latestDocument.revision
        committedTitleRef.current =
          error.latestDocument.title
        setLocalDocument((current) => ({
          ...current,
          capabilities: error.latestDocument.capabilities,
          revision: error.latestDocument.revision,
          updatedAt: error.latestDocument.updatedAt,
        }))
      }
      const nextSaveStatus =
        error instanceof DocumentsApiError && error.status === 409
          ? 'conflict'
          : 'error'
      saveStatusRef.current = nextSaveStatus
      setSaveStatus(nextSaveStatus)
      return false
    }
  }, [
    localDocument.capabilities.canEdit,
    localDocument.id,
    onUpdateDocument,
  ])

  const commitTitle = useCallback(async () => {
    while (true) {
      const existingCommit = activeTitleCommitRef.current
      if (existingCommit) {
        if (!(await existingCommit)) return false
        if (!titleDirtyRef.current) return true
        continue
      }

      const activeCommit = performTitleCommit()
      activeTitleCommitRef.current = activeCommit
      try {
        if (!(await activeCommit)) return false
      } finally {
        if (activeTitleCommitRef.current === activeCommit) {
          activeTitleCommitRef.current = undefined
        }
      }
      if (!titleDirtyRef.current) return true
    }
  }, [performTitleCommit])

  const savePendingChanges = useCallback(
    () =>
      saveAllPendingDocumentChanges({
        commitTitle,
        flushOperations: () => flushRef.current(),
        getActiveOperationFlush: () => activeFlushRef.current,
        getActiveTitleCommit: () => activeTitleCommitRef.current,
        getSaveStatus: () => saveStatusRef.current,
        hasDirtyTitle: () => titleDirtyRef.current,
        hasPendingOperations: () =>
          pendingOperationsRef.current.length > 0,
      }),
    [commitTitle],
  )

  const retryPendingChanges = useCallback(
    () => {
      if (
        saveStatusRef.current === 'conflict' ||
        saveStatusRef.current === 'error'
      ) {
        saveStatusRef.current = 'idle'
        setSaveStatus('idle')
      }
      return titleDirtyRef.current
        ? commitTitle()
        : flushRef.current()
    },
    [commitTitle],
  )

  useEffect(() => {
    if (!onDraftGuardChange) {
      return
    }
    const guard: DocumentDraftSaveGuard = {
      hasUnsavedChanges: () =>
        titleDirtyRef.current ||
        pendingOperationsRef.current.length > 0 ||
        activeFlushRef.current !== undefined ||
        activeTitleCommitRef.current !== undefined ||
        saveStatusRef.current === 'conflict' ||
        saveStatusRef.current === 'error',
      getCommittedRevision: () => revisionRef.current,
      savePendingChanges,
    }
    onDraftGuardChange(guard)
    return () => onDraftGuardChange(undefined)
  }, [onDraftGuardChange, savePendingChanges])

  const [sessionDraftNotice, setSessionDraftNotice] = useState<'restored' | 'readded'>()
  useSessionDraft<DocumentSessionDraft>({
    key: createDocumentSessionDraftKey(selectedDocument.id),
    read: () => {
      const operations = coalesceDocumentOperations([
        ...inFlightOperationsRef.current,
        ...pendingOperationsRef.current,
      ])
      if (operations.length === 0 && !titleDirtyRef.current) return undefined
      return {
        baseRevision: flushBaseRevisionRef.current ?? revisionRef.current,
        conflicted: saveStatusRef.current === 'conflict',
        operations,
        ...(titleDirtyRef.current ? { title: titleValueRef.current } : {}),
      }
    },
    parse: parseDocumentSessionDraft,
    onRestore: (draft) => {
      // Edits made since the page came back, or a Document that can no longer be edited, win.
      if (
        !editable ||
        titleDirtyRef.current ||
        pendingOperationsRef.current.length > 0 ||
        activeFlushRef.current !== undefined
      ) {
        return
      }
      // Edits to blocks or objects someone else deleted meanwhile come back as new ones.
      const recovered = recoverDocumentSessionDraftOperations(localDocument, draft.operations)
      generationRef.current += 1
      pendingOperationsRef.current = recovered.operations
      // Saving against the revision the edits were made on reports a Document changed since.
      revisionRef.current = draft.baseRevision
      if (draft.title !== undefined) {
        titleGenerationRef.current += 1
        titleValueRef.current = draft.title
        titleDirtyRef.current = isDocumentTitleDirty(draft.title, committedTitleRef.current, false)
        setTitleDirty(titleDirtyRef.current)
      }
      const title = draft.title
      setLocalDocument((current) => ({
        ...applyDocumentOperationsLocally(current, recovered.operations),
        ...(title === undefined ? {} : { title }),
      }))
      onUnsavedStateChange?.(true)
      setSessionDraftNotice(recovered.readdedDeletedElements ? 'readded' : 'restored')
      if (draft.conflicted) {
        // The conflict shown before the session ended still needs an explicit overwrite.
        saveStatusRef.current = 'conflict'
        setSaveStatus('conflict')
        return
      }
      // Saved at once rather than on the autosave timer, which an unmount would cancel for good:
      // the draft is restored only once.
      void (titleDirtyRef.current ? commitTitle() : flushRef.current())
    },
  })

  const upsertWhiteboardObject = (object: WhiteboardObject) => {
    const existing =
      localDocument.kind === 'whiteboard' &&
      localDocument.whiteboard.objects.some(
        (candidate) => candidate.id === object.id,
      )
    queueOperation(
      existing
        ? {
            object,
            objectId: object.id,
            operationId: createDocumentOperationId(),
            type: 'update-object',
          }
        : {
            object,
            operationId: createDocumentOperationId(),
            type: 'insert-object',
          },
    )
  }
  const upsertWhiteboardConnector = (connector: WhiteboardConnector) =>
    queueOperation({
      connector,
      operationId: createDocumentOperationId(),
      type: 'upsert-connector',
    })
  const upsertWhiteboardFrame = (frame: WhiteboardFrame) =>
    queueOperation({
      frame,
      operationId: createDocumentOperationId(),
      type: 'upsert-frame',
    })

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none items-start gap-3 border-b border-[var(--workbench-border)] bg-surface px-[clamp(20px,3vw,36px)] py-4">
        <span className="mt-1 text-2xl" aria-hidden="true">
          {localDocument.kind === 'whiteboard' ? '⌘' : '▤'}
        </span>
        <div className="min-w-0 flex-1">
          <p className="m-0 text-xs font-semibold text-[var(--workbench-muted)]">
            {localDocument.scope.type === 'project'
              ? `${t('documents.scope.project')} · ${localDocument.scope.projectId}`
              : t('documents.scope.workspace')}
          </p>
          <input
            aria-label={t('documents.editor.title')}
            className="mt-1 w-full border-0 bg-transparent p-0 text-xl font-semibold text-[var(--workbench-text)] outline-none placeholder:text-[var(--workbench-muted-soft)]"
            disabled={!editable}
            onBlur={() => void commitTitle()}
            onChange={(event) => {
              titleGenerationRef.current += 1
              titleValueRef.current = event.target.value
              const dirty = isDocumentTitleDirty(
                event.target.value,
                committedTitleRef.current,
                activeTitleCommitRef.current !== undefined,
              )
              if (dirty) onUnsavedStateChange?.(true)
              titleDirtyRef.current = dirty
              setTitleDirty(dirty)
              setLocalDocument((current) => ({
                ...current,
                title: event.target.value,
              }))
            }}
            value={localDocument.title}
          />
          {sessionDraftNotice ? (
            <p className="m-0 mt-1 text-xs font-semibold text-fg-amber-900" role="status">
              {sessionDraftNotice === 'readded'
                ? t('documents.editor.sessionDraftReaddedDeleted')
                : t('documents.editor.sessionDraftRestored')}
            </p>
          ) : null}
        </div>
        {saveStatus === 'conflict' || saveStatus === 'error' ? (
          <button
            className="workbench-button-secondary mt-0.5 min-h-9 px-3 text-xs"
            disabled={isAiOperationPending}
            onClick={() => void retryPendingChanges()}
            type="button"
          >
            {saveStatus === 'conflict'
              ? t('documents.editor.overwriteRetry')
              : t('documents.editor.retrySave')}
          </button>
        ) : null}
        <span className="workbench-badge mt-1">
          r{localDocument.revision}
        </span>
      </div>
      {localDocument.kind === 'whiteboard' ? (
        <div className="min-h-0 flex-1">
          <WhiteboardCanvas
            accessToken={accessToken}
            content={localDocument.whiteboard}
            editable={editable}
            t={t}
            onActiveAnchorChange={onActiveAnchorChange}
            onDeleteConnector={(connectorId) =>
              queueOperation({
                connectorId,
                operationId: createDocumentOperationId(),
                type: 'delete-connector',
              })
            }
            onDeleteFrame={(frameId) =>
              queueOperation({
                frameId,
                operationId: createDocumentOperationId(),
                type: 'delete-frame',
              })
            }
            onDeleteObject={(objectId) =>
              queueOperation({
                objectId,
                operationId: createDocumentOperationId(),
                type: 'delete-object',
              })
            }
            noteWorkItems={{
              onCreate: editable ? onCreateNoteWorkItem : undefined,
              onOpen: onNavigate
                ? (workItemId) =>
                    onNavigate(createWorkItemSearchPath(workItemId))
                : undefined,
              relations: localDocument.relations,
            }}
            onNavigate={onNavigate}
            onUpsertConnector={upsertWhiteboardConnector}
            onUpsertFrame={upsertWhiteboardFrame}
            onUpsertObject={upsertWhiteboardObject}
          />
        </div>
      ) : localDocument.kind === 'page' ||
        localDocument.kind === 'template' ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <DocumentEditor
            checklistWorkItems={{
              assignees: checklistAssignees?.options,
              onRetryAssignees: checklistAssignees?.hasError
                ? checklistAssignees.retry
                : undefined,
              onCreate: editable ? onCreateChecklistWorkItem : undefined,
              onOpen: onNavigate
                ? (workItemId) =>
                    onNavigate(createWorkItemSearchPath(workItemId))
                : undefined,
              relations: localDocument.relations,
            }}
            document={localDocument}
            editable={editable}
            saveStatus={saveStatus}
            t={t}
            onActiveAnchorChange={onActiveAnchorChange}
            onDeleteBlock={(blockId) =>
              queueOperation({
                blockId,
                operationId: createDocumentOperationId(),
                type: 'delete-block',
              })
            }
            onMoveBlock={(blockId, index) =>
              queueOperation({
                blockId,
                index,
                operationId: createDocumentOperationId(),
                type: 'move-block',
              })
            }
            onOpenComments={(anchorId) =>
              onContextOpen('comments', anchorId)
            }
            onUpsertBlock={(block, index) =>
              queueOperation(
                index === undefined
                  ? {
                      block,
                      blockId: block.id,
                      operationId: createDocumentOperationId(),
                      type: 'update-block',
                    }
                  : {
                      block,
                      index,
                      operationId: createDocumentOperationId(),
                      type: 'insert-block',
                    },
              )
            }
          />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 place-items-center px-6 text-sm font-semibold text-[var(--workbench-muted)]">
          {t('documents.kind.folder')}
        </div>
      )}
    </div>
  )
}

/**
 * Lists the Projects a decision read from a Document may be recorded in: the Document's own
 * Project for a Project Document, or every Project of the directory for a Workspace Document.
 *
 * @param teams - Teams and Projects the viewer can see.
 * @param scope - Scope of the Document.
 * @returns The Projects with their Teams.
 */
function listDecisionProjects(teams: readonly ProjectDirectoryTeam[], scope: DocumentRecord['scope'] | undefined) {
  const all = teams.flatMap((team) => (team.projects ?? []).map((project) => ({
    teamId: team.id,
    id: project.id,
    name: teams.length > 1 ? `${project.name} (${team.name})` : project.name,
  })))
  if (scope?.type !== 'project') return all
  return all.filter((project) => project.id === scope.projectId)
}

function DocumentHeader({
  contextTab,
  isExportMenuOpen,
  onArchive,
  onContextOpen,
  onExport,
  onExportMenuOpenChange,
  onExportSubtree,
  onFavoriteChange,
  onLogout,
  onPrint,
  onRestore,
  onShareOpen,
  onTreeOpen,
  presence,
  recordDecision,
  selectedDocument,
  t,
  userInitial,
  userLabel,
}: {
  contextTab?: DocumentContextTab
  isExportMenuOpen: boolean
  onArchive?: () => Promise<void>
  onContextOpen: (tab: DocumentContextTab) => void
  onExport?: (format: DocumentExportFormat) => Promise<void>
  onExportMenuOpenChange: (open: boolean) => void
  onExportSubtree?: () => Promise<void>
  onFavoriteChange?: (favorite: boolean) => Promise<void>
  onLogout?: () => void
  onPrint?: () => Promise<void>
  onRestore?: () => Promise<void>
  onShareOpen?: () => void
  onTreeOpen: () => void
  presence: DocumentPresence[]
  /** Button that records a decision from this Document, when any Project can receive it. */
  recordDecision?: ReactNode
  selectedDocument?: DocumentRecord
  t: (key: MessageKey) => string
  userInitial: string
  userLabel: string
}) {
  const [isActionMenuOpen, setIsActionMenuOpen] = useState(false)
  const uniquePresence = [
    ...new Map(
      presence.map((entry) => [entry.userId, entry]),
    ).values(),
  ]
  const exportFormats: DocumentExportFormat[] =
    selectedDocument?.kind === 'whiteboard'
      ? ['svg', 'json']
      : selectedDocument?.kind === 'page' ||
          selectedDocument?.kind === 'template'
        ? ['markdown', 'json']
        : ['json']
  const hasExportActions = Boolean(onExport || onPrint || onExportSubtree)
  const hasOverflowActions = Boolean(
    onShareOpen || hasExportActions || onArchive || onRestore || onLogout,
  )
  const extraExportActions = [
    ...(onPrint
      ? [{ key: 'print', label: t('documents.export.print'), run: onPrint }]
      : []),
    ...(onExportSubtree
      ? [
          {
            key: 'subtree',
            label: t('documents.export.subtreeMarkdown'),
            run: onExportSubtree,
          },
        ]
      : []),
  ]

  return (
    <header className="workbench-header relative z-20 flex min-h-[64px] flex-none items-center gap-3 px-[clamp(14px,2vw,26px)] py-2.5">
      <button
        aria-label={t('documents.tree.open')}
        className="grid h-10 w-10 flex-none place-items-center rounded-md border border-[var(--workbench-border)] bg-surface text-[var(--workbench-muted)] hover:text-[var(--workbench-primary-text)] min-[1100px]:hidden"
        onClick={onTreeOpen}
        type="button"
      >
        ☰
      </button>
      <div className="min-w-0 flex-1">
        <p className="m-0 text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--workbench-primary-text)]">
          mukuroji · {t('documents.title')}
        </p>
        <p className="m-0 mt-1 truncate text-sm font-semibold text-[var(--workbench-text)]">
          {selectedDocument?.title ?? t('documents.home.title')}
        </p>
      </div>

      {selectedDocument ? (
        <div className="flex flex-none items-center gap-1.5">
          <div
            aria-label={t('documents.presence.aria')}
            className="mr-1 hidden items-center -space-x-2 sm:flex"
          >
            {uniquePresence.slice(0, 4).map((entry) => (
              <span
                className="grid h-8 w-8 place-items-center rounded-full border-2 border-surface bg-paper-tint text-[11px] font-bold text-paper-accent"
                key={entry.userId}
                style={{ color: entry.color }}
                title={entry.displayName}
              >
                {entry.displayName.charAt(0).toUpperCase()}
              </span>
            ))}
            {uniquePresence.length > 4 ? (
              <span className="grid h-8 w-8 place-items-center rounded-full border-2 border-surface bg-[var(--workbench-surface-muted)] text-[10px] font-bold text-[var(--workbench-muted)]">
                +{uniquePresence.length - 4}
              </span>
            ) : null}
          </div>
          <button
            aria-label={
              selectedDocument.favorite
                ? t('documents.favorite.remove')
                : t('documents.favorite.add')
            }
            className={`grid h-9 w-9 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface ${
              selectedDocument.favorite
                ? 'text-fg-amber-500'
                : 'text-[var(--workbench-muted)]'
            }`}
            disabled={!onFavoriteChange}
            onClick={() =>
              void onFavoriteChange?.(!selectedDocument.favorite)
            }
            type="button"
          >
            {selectedDocument.favorite ? '★' : '☆'}
          </button>
          <button
            aria-pressed={contextTab === 'comments'}
            className="workbench-button-secondary hidden min-h-9 px-3 sm:inline-flex"
            onClick={() => onContextOpen('comments')}
            type="button"
          >
            {t('documents.context.comments')}
          </button>
          <button
            aria-label={t('documents.context.aria')}
            aria-pressed={Boolean(contextTab)}
            className="grid h-9 w-9 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface text-[var(--workbench-muted)] hover:text-[var(--workbench-primary-text)]"
            onClick={() => onContextOpen(contextTab ?? 'activity')}
            type="button"
          >
            ◫
          </button>
          {recordDecision}
          {onShareOpen ? (
            <button
              className="workbench-button-primary hidden min-h-9 px-3 sm:inline-flex"
              onClick={onShareOpen}
              type="button"
            >
              {t('documents.share.action')}
            </button>
          ) : null}
          {hasExportActions ? (
            <div className="relative hidden md:block">
              <button
                aria-expanded={isExportMenuOpen}
                aria-haspopup="menu"
                className="workbench-button-secondary min-h-9 px-3"
                onClick={() =>
                  onExportMenuOpenChange(!isExportMenuOpen)
                }
                type="button"
              >
                {t('documents.export.action')} ▾
              </button>
              {isExportMenuOpen ? (
                <div
                  className="absolute right-0 top-11 z-30 w-56 rounded-lg border border-[var(--workbench-border)] bg-surface p-1.5 shadow-xl"
                  role="menu"
                >
                  {onExport
                    ? exportFormats.map((format) => (
                        <button
                          className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)]"
                          key={format}
                          onClick={() => {
                            onExportMenuOpenChange(false)
                            void onExport(format)
                          }}
                          role="menuitem"
                          type="button"
                        >
                          {format.toUpperCase()}
                        </button>
                      ))
                    : null}
                  {extraExportActions.map((action) => (
                    <button
                      className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)]"
                      key={action.key}
                      onClick={() => {
                        onExportMenuOpenChange(false)
                        void action.run()
                      }}
                      role="menuitem"
                      type="button"
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {selectedDocument.archivedAt ? (
            onRestore ? (
              <button
                className="workbench-button-secondary hidden min-h-9 px-3 lg:inline-flex"
                onClick={() => void onRestore()}
                type="button"
              >
                {t('documents.action.restore')}
              </button>
            ) : null
          ) : onArchive ? (
            <button
              aria-label={t('documents.action.archive')}
              className="hidden h-9 w-9 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface text-[var(--workbench-muted)] hover:text-[var(--workbench-danger)] lg:grid"
              onClick={() => void onArchive()}
              type="button"
            >
              ▣
            </button>
          ) : null}
        </div>
      ) : null}

      {hasOverflowActions ? (
        <div
          className="relative flex-none xl:hidden"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              setIsActionMenuOpen(false)
            }
          }}
        >
          <button
            aria-expanded={isActionMenuOpen}
            aria-haspopup="menu"
            aria-label={t('documents.action.more')}
            className="grid h-9 w-9 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface text-lg font-bold text-[var(--workbench-muted)]"
            onClick={() => setIsActionMenuOpen((current) => !current)}
            type="button"
          >
            ⋯
          </button>
          {isActionMenuOpen ? (
            <div
              className="absolute right-0 top-11 z-40 min-w-52 rounded-lg border border-[var(--workbench-border)] bg-surface p-1.5 shadow-xl"
              role="menu"
            >
              {onShareOpen ? (
                <button
                  className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold hover:bg-[var(--workbench-surface-muted)]"
                  onClick={() => {
                    setIsActionMenuOpen(false)
                    onShareOpen()
                  }}
                  role="menuitem"
                  type="button"
                >
                  {t('documents.share.action')}
                </button>
              ) : null}
              {onExport
                ? exportFormats.map((format) => (
                    <button
                      className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold hover:bg-[var(--workbench-surface-muted)]"
                      key={format}
                      onClick={() => {
                        setIsActionMenuOpen(false)
                        void onExport(format)
                      }}
                      role="menuitem"
                      type="button"
                    >
                      {t('documents.export.action')} · {format.toUpperCase()}
                    </button>
                  ))
                : null}
              {extraExportActions.map((action) => (
                <button
                  className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold hover:bg-[var(--workbench-surface-muted)]"
                  key={action.key}
                  onClick={() => {
                    setIsActionMenuOpen(false)
                    void action.run()
                  }}
                  role="menuitem"
                  type="button"
                >
                  {action.label}
                </button>
              ))}
              {onRestore ? (
                <button
                  className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold hover:bg-[var(--workbench-surface-muted)]"
                  onClick={() => {
                    setIsActionMenuOpen(false)
                    void onRestore()
                  }}
                  role="menuitem"
                  type="button"
                >
                  {t('documents.action.restore')}
                </button>
              ) : null}
              {onArchive ? (
                <button
                  className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold text-[var(--workbench-danger)] hover:bg-red-50"
                  onClick={() => {
                    setIsActionMenuOpen(false)
                    void onArchive()
                  }}
                  role="menuitem"
                  type="button"
                >
                  {t('documents.action.archive')}
                </button>
              ) : null}
              {onLogout ? (
                <button
                  className="w-full rounded-md px-3 py-2 text-left text-sm font-semibold hover:bg-[var(--workbench-surface-muted)]"
                  onClick={() => {
                    setIsActionMenuOpen(false)
                    onLogout()
                  }}
                  role="menuitem"
                  type="button"
                >
                  {t('dashboard.logout')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="ml-1 hidden items-center gap-2 xl:flex">
        <div className="hidden text-right 2xl:block">
          <p className="m-0 max-w-[170px] truncate text-xs font-semibold text-[var(--workbench-text)]">
            {userLabel}
          </p>
        </div>
        <span className="grid h-9 w-9 place-items-center rounded-full border border-tone-99d7cf bg-tone-e5f7f4 text-xs font-bold text-[var(--workbench-primary-text)]">
          {userInitial}
        </span>
        {onLogout ? (
          <button
            className="workbench-button-secondary min-h-9 px-3"
            onClick={onLogout}
            type="button"
          >
            {t('dashboard.logout')}
          </button>
        ) : null}
      </div>
    </header>
  )
}

function readOptionalDocumentCommentId(
  value: string | null,
) {
  const normalized = value?.trim()
  return normalized &&
      normalized.length <= 500 &&
      ![...normalized].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 31 || codePoint === 127
      })
    ? normalized
    : undefined
}

function mergeById<Value extends { id: string }>(
  current: readonly Value[],
  next: readonly Value[],
): Value[] {
  return [
    ...new Map(
      [...current, ...next].map((value) => [
        value.id,
        value,
      ]),
    ).values(),
  ]
}

function mergeBacklinks(
  current: readonly DocumentBacklink[],
  next: readonly DocumentBacklink[],
): DocumentBacklink[] {
  return [
    ...new Map(
      [...current, ...next].map((backlink) => [
        `${backlink.documentId}:${backlink.relation.id}`,
        backlink,
      ]),
    ).values(),
  ]
}

function coalesceDocumentOperations(
  operations: readonly DocumentOperation[],
) {
  const coalesced: DocumentOperation[] = []
  const replaceableOperationIndex = new Map<string, number>()

  for (const operation of operations) {
    const key =
      operation.type === 'update-block'
        ? `block:${operation.block.id}`
        : operation.type === 'update-object'
          ? `object:${operation.object.id}`
          : operation.type === 'upsert-connector'
            ? `connector:${operation.connector.id}`
            : operation.type === 'upsert-frame'
              ? `frame:${operation.frame.id}`
              : undefined

    if (key && replaceableOperationIndex.has(key)) {
      coalesced[replaceableOperationIndex.get(key)!] = operation
    } else {
      if (key) {
        replaceableOperationIndex.set(key, coalesced.length)
      }
      coalesced.push(operation)
    }
  }

  return coalesced
}

function createPresenceClientId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `document-presence-${Date.now()}-${Math.random().toString(16).slice(2)}`
  )
}

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(
    () => globalThis.matchMedia?.(query).matches ?? false,
  )

  useEffect(() => {
    const mediaQuery = globalThis.matchMedia?.(query)
    if (!mediaQuery) return
    const handleChange = () => setMatches(mediaQuery.matches)
    handleChange()
    mediaQuery.addEventListener('change', handleChange)
    return () => mediaQuery.removeEventListener('change', handleChange)
  }, [query])

  return matches
}
