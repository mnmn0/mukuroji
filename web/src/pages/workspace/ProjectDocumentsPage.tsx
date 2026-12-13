import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigation, useParams, useSearchParams } from 'react-router'
import type { ChecklistItemSource } from '../../documents/model/checklistWorkItems'
import type { ProjectActionItem } from '../../documents/model/projectActionItems'
import {
  ActionItemWorkItemError,
  useActionItemWorkItemCreation,
} from '../../documents/mutations/useActionItemWorkItemCreation'
import { useProjectPageCreation } from '../../documents/mutations/useProjectPageCreation'
import { useProjectActionItems } from '../../documents/queries/useProjectActionItems'
import { useProjectDocuments } from '../../documents/queries/useProjectDocuments'
import { ChecklistWorkItemDialog } from '../../documents/ui/ChecklistWorkItemDialog'
import { listProjectTeams, resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { useProjectDecisionLog } from '../../projects/queries/useProjectDecisionLog'
import { useProjectMembers } from '../../projects/queries/useProjectMembers'
import { ProjectDocumentsView } from '../../projects/ui/ProjectDocumentsView'
import { ProjectTeamChoice } from '../../projects/ui/ProjectTeamChoice'
import { createTranslator, type MessageKey } from '../../shared/i18n/i18n'
import { createDocumentPath, createWorkItemSearchPath } from '../../shared/routing/paths'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/** Most decisions recorded from Documents shown above the list. */
const DOCUMENT_DECISIONS_SHOWN = 5

/** Message shown for each way making a Work Item can fail. */
const workItemErrorKeys: Readonly<Record<ActionItemWorkItemError['failure'], MessageKey>> = {
  create: 'documents.checklistWorkItem.error',
  link: 'documents.checklistWorkItem.linkError',
  'already-linked': 'documents.checklistWorkItem.alreadyLinked',
  'item-gone': 'projects.documentsTab.itemGone',
  'read-only': 'projects.documentsTab.readOnly',
  'in-progress': 'documents.checklistWorkItem.inProgress',
}

/**
 * Formats a date as `YYYY-MM-DD` in the viewer's time zone.
 *
 * @param date - Date to format.
 * @returns The local calendar date.
 */
function toLocalDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Names the checklist item an action item was read from.
 *
 * @param item - Action item.
 * @returns The checklist item source.
 */
function toChecklistSource(item: ProjectActionItem): ChecklistItemSource {
  return { kind: 'checklist-item', documentId: item.documentId, blockId: item.blockId, itemId: item.itemId }
}

/**
 * Creates the ID that tells this tab's Document operations apart from editors.
 *
 * @returns A random client ID.
 */
function createClientId() {
  return globalThis.crypto?.randomUUID?.() ?? `project-documents-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * Renders a Project's documents tab: open action items and decisions from its Documents first,
 * then its Documents. Action items become Work Items in place and are linked back to the item.
 *
 * Each Project gets its own screen, so a dialog, a page create, or its failure on one Project
 * never shows on another opened in the same route.
 *
 * @returns The documents tab content inside the shared Workspace shell.
 */
export function ProjectDocumentsPage() {
  const params = useParams()
  const projectId = params.projectId ?? ''
  return <ProjectDocumentsScreen key={projectId} projectId={projectId} />
}

/**
 * Renders the documents tab of one Project.
 *
 * @param props - The Project shown.
 * @param props.projectId - Project whose documents tab this is.
 * @returns The documents tab content inside the shared Workspace shell.
 */
function ProjectDocumentsScreen({ projectId }: { readonly projectId: string }) {
  const workspace = useWorkspaceRouteContext()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const pendingPathname = useNavigation().location?.pathname
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  // The same Team lookup as the tab bar, so a link without `teamId` opens when one Team lists the Project.
  const target = resolveProjectTabsTarget(workspace.teams, projectId, searchParams.get('teamId') ?? undefined)
  const team = target?.team
  const project = target?.project
  const canRead = workspace.canLoadWorkspaceData && Boolean(team && project)
  const token = canRead ? workspace.accessToken : undefined

  const projectDocuments = useProjectDocuments(token, projectId)
  const actionItemsQuery = useProjectActionItems(
    token,
    projectDocuments.isLoading || projectDocuments.error ? undefined : projectDocuments.documents,
  )
  const decisionLog = useProjectDecisionLog(workspace.accessToken, team?.id, projectId, canRead)
  const members = useProjectMembers(workspace.accessToken, projectId, canRead, team?.id)
  // The server says, with the Project's list, whether this viewer may create a page there.
  const canCreatePage = workspace.canMutateTeamConfiguration && projectDocuments.canCreate
  const memberNames = useMemo(
    () => new Map((members.data ?? []).map((member) => [member.id, member.name || member.email])),
    [members.data],
  )
  const decisions = useMemo(
    () => (decisionLog.data?.entries ?? [])
      .filter((entry) => entry.origin === 'document' && entry.status === 'active')
      .slice(0, DOCUMENT_DECISIONS_SHOWN),
    [decisionLog.data],
  )
  const formatDate = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(workspace.locale, { dateStyle: 'medium' })
    return (value: string) => formatter.format(new Date(value))
  }, [workspace.locale])

  const [clientId] = useState(createClientId)
  const { createFromActionItem, isLinkPending, uncertainCreateInput } = useActionItemWorkItemCreation({ accessToken: workspace.accessToken, clientId })
  const [workItemTarget, setWorkItemTarget] = useState<ProjectActionItem>()
  // A create that settles after leaving this screen, for another Project or another tab, still
  // lists the page in this Project's cached list, which a screen opened again shows, but does not
  // move away from the screen shown by then. The address and a pending move are compared too,
  // because this screen stays mounted while the next tab loads and until it finishes rendering.
  const isShownRef = useRef(true)
  const shownPathnameRef = useRef(pathname)
  const pendingPathnameRef = useRef(pendingPathname)
  useEffect(() => {
    shownPathnameRef.current = pathname
    pendingPathnameRef.current = pendingPathname
  }, [pathname, pendingPathname])
  useEffect(() => {
    isShownRef.current = true
    return () => {
      isShownRef.current = false
    }
  }, [])
  const pageCreation = useProjectPageCreation({
    accessToken: workspace.accessToken,
    onCreated: async (document) => {
      if (document.scope.type !== 'project' || document.scope.projectId !== projectId) return
      await projectDocuments.addCreated(document)
      const shownPathname = shownPathnameRef.current
      const pendingMove = pendingPathnameRef.current
      if (!isShownRef.current || window.location.pathname !== shownPathname) return
      if (pendingMove !== undefined && pendingMove !== shownPathname) return
      return navigate(createDocumentPath(document.id))
    },
  })

  const actionItemsData = actionItemsQuery.data
  const documentsState = projectDocuments.error ? 'error' : projectDocuments.isLoading ? 'loading' : 'ready'
  const actionItemsState = actionItemsQuery.error ? 'error' : actionItemsData ? 'ready' : 'loading'

  return (
    <WorkspaceRouteContent
      isLoading={workspace.isLoading}
      sessionErrors={[projectDocuments.error, actionItemsQuery.error, decisionLog.error, members.error]}
    >
      <div className="grid gap-4 px-[clamp(16px,3vw,34px)] py-5">
        {team && project ? (
          <>
            {members.error ? (
              <div className="flex flex-wrap items-center gap-3" data-testid="project-documents-members-error">
                <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.documentsTab.membersError')}</p>
                <button className="workbench-button-secondary min-h-11 px-4" type="button" onClick={() => void members.mutate()}>
                  {t('projects.decisionLog.reload')}
                </button>
              </div>
            ) : null}
            {pageCreation.failed ? (
              <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('projects.documentsTab.createError')}</p>
            ) : null}
            <ProjectDocumentsView
              actionItems={actionItemsData?.items ?? []}
              actionItemsState={actionItemsState}
              decisions={decisions}
              decisionsFailed={Boolean(decisionLog.error)}
              decisionsLoading={!decisionLog.error && decisionLog.isLoading}
              documents={projectDocuments.documents}
              documentsState={documentsState}
              formatDate={formatDate}
              hasMoreDocuments={projectDocuments.hasMore}
              isCreatingPage={pageCreation.isCreating}
              isLoadingMoreDocuments={projectDocuments.isLoadingMore}
              memberLabel={(memberKey) => memberNames.get(memberKey) ?? memberKey}
              failedActionItemPages={actionItemsData?.failedCount ?? 0}
              missingActionItemPages={(actionItemsData?.failedCount ?? 0) + (actionItemsData?.skippedCount ?? 0)}
              t={t}
              today={toLocalDate(new Date())}
              workItemPath={createWorkItemSearchPath}
              {...(canCreatePage ? { onCreatePage: () => void pageCreation.createPage(project.id, t('documents.new.page')) } : {})}
              onLoadMoreDocuments={() => void projectDocuments.loadMore()}
              onMakeWorkItem={setWorkItemTarget}
              onRetryActionItems={() => void actionItemsQuery.mutate()}
              onRetryDecisions={() => void decisionLog.mutate()}
              onRetry={() => {
                if (projectDocuments.error) void projectDocuments.refresh()
                else void actionItemsQuery.mutate()
              }}
            />
            {workItemTarget ? (
              <ChecklistWorkItemDialog
                accessToken={workspace.accessToken}
                currentUserKey={workspace.userKey}
                defaultAssigneeKey={workItemTarget.assigneeMemberKey}
                defaultDueDate={workItemTarget.dueDate}
                defaultProjectId={project.id}
                defaultTeamId={team.id}
                itemText={workItemTarget.text}
                linkOnly={isLinkPending(toChecklistSource(workItemTarget))}
                retryInput={uncertainCreateInput(toChecklistSource(workItemTarget))}
                t={t}
                teams={workspace.teams}
                onClose={() => setWorkItemTarget(undefined)}
                onSubmit={async (input) => {
                  try {
                    await createFromActionItem(toChecklistSource(workItemTarget), input)
                  } catch (error) {
                    // The item list is out of date when the item is gone, linked by someone else, or no longer editable.
                    if (error instanceof ActionItemWorkItemError && error.failure !== 'create' && error.failure !== 'link') {
                      void actionItemsQuery.mutate()
                    }
                    throw new Error(t(error instanceof ActionItemWorkItemError
                      ? workItemErrorKeys[error.failure]
                      : 'documents.checklistWorkItem.error'), { cause: error })
                  }
                  setWorkItemTarget(undefined)
                  await actionItemsQuery.mutate()
                }}
              />
            ) : null}
          </>
        ) : (
          <ProjectTeamChoice
            options={listProjectTeams(workspace.teams, projectId)}
            projectId={projectId}
            t={t}
            tab="documents"
          />
        )}
      </div>
    </WorkspaceRouteContent>
  )
}
