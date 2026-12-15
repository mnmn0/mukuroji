import { useMemo } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { CustomerApiError } from '../../customers/api'
import { useCustomers } from '../../customers/queries/useCustomers'
import { aiAssistanceUiEnabled } from '../../features/ai-assistance/model/aiAssistanceRollout'
import { isActiveProjectAssignmentCandidate } from '../../projects/api/members'
import { useTeamProjectMembers } from '../../projects/queries/useProjectMembers'
import { useOpenTriageFormAttachment } from '../../requests/mutations/useOpenTriageFormAttachment'
import { useTriageFormSubmission } from '../../requests/queries/useRequestIntakeQueries'
import { createTranslator } from '../../shared/i18n/i18n'
import { TriageApiError } from '../../triage/api'
import { useTriageMutations } from '../../triage/mutations/useTriageMutations'
import {
  createTriageSearchParams,
  readTriageRouteState,
  type TriageRouteView,
} from '../../triage/model/queryState'
import {
  createTriageEntryView,
  filterTriageEntryViews,
} from '../../triage/model/triageView'
import {
  useTriageEntry,
  useTriageQueue,
  useTriageSettings,
} from '../../triage/queries/useTriageQueries'
import type { TriageFormThreadState } from '../../triage/ui/TriageFormThread'
import { TriageWorkbench } from '../../triage/ui/TriageWorkbench'
import { resolveWorkItemPersonOptions } from '../../work-items/model/workItemDisplay'
import { useWorkItemConfiguration } from '../../work-items/queries/useWorkItemConfigurations'
import { useTeamAgentSettings } from '../../features/agent-settings/queries/useTeamAgentSettings'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders one Team's shared multi-source triage queue and configuration surface.
 *
 * @returns Team triage content inside the persistent Workspace shell.
 */
export function TeamTriagePage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const teamId = params.teamId
  const activeTeam = workspace.teams.find((team) => team.id === teamId)
  const teamProjects = activeTeam?.projects ?? []
  const aiEnabled = workspace.isAiAssistanceTaskEnabled?.('triage') ?? aiAssistanceUiEnabled
  const routeState = useMemo(() => readTriageRouteState(searchParams), [searchParams])
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const workItemConfigurationQuery = useWorkItemConfiguration(
    workspace.accessToken,
    teamId,
    workspace.canLoadWorkspaceData && Boolean(activeTeam),
  )
  const agentSettingsQuery = useTeamAgentSettings(
    workspace.canLoadWorkspaceData && activeTeam ? workspace.accessToken : undefined,
    teamId,
  )
  const hasPersonCustomFields = workItemConfigurationQuery.data?.configuration.customFields.some(
    (definition) => definition.type === 'person',
  ) ?? false
  const { data: workspaceAccess, error: workspaceAccessError } = useWorkspaceAccess(
    workspace.accessToken,
    workspace.canLoadWorkspaceData && Boolean(activeTeam) && hasPersonCustomFields,
  )
  const queue = useTriageQueue(
    workspace.accessToken,
    teamId,
    routeState.filters,
    workspace.canLoadWorkspaceData && Boolean(activeTeam),
  )
  const loadedEntries = useMemo(() => Array.from(new Map(
    (queue.data ?? [])
      .flatMap((page) => page.entries)
      .map((entry) => [entry.id, entry]),
  ).values()), [queue.data])
  const entryViews = useMemo(() => filterTriageEntryViews(
    loadedEntries,
    routeState.filters,
  ), [loadedEntries, routeState.filters])
  const selectedEntryId = routeState.entryId ?? entryViews[0]?.entry.id
  const detail = useTriageEntry(
    workspace.accessToken,
    teamId,
    selectedEntryId,
    workspace.canLoadWorkspaceData && Boolean(activeTeam) && routeState.view === 'queue',
  )
  const selectedEntry = detail.data ? createTriageEntryView(detail.data) : undefined
  const formSubmissionId = selectedEntry?.entry.source.kind === 'form'
    ? selectedEntry.entry.source.submissionId
    : undefined
  const formEntryId = formSubmissionId ? selectedEntry?.entry.id : undefined
  const formSubmissionQuery = useTriageFormSubmission(
    workspace.accessToken,
    teamId,
    formEntryId,
    workspace.canLoadWorkspaceData &&
      Boolean(activeTeam) &&
      routeState.view === 'queue' &&
      selectedEntry?.entry.permission.visibility === 'full',
  )
  const createFormAttachmentUrl = useOpenTriageFormAttachment(workspace.accessToken, teamId, formEntryId)
  const formSubmission = formSubmissionQuery.data
  const formSubmissionError = formSubmissionQuery.error
  const isFormSubmissionLoading = formSubmissionQuery.isLoading
  const retryFormSubmission = formSubmissionQuery.mutate
  const accessToken = workspace.accessToken
  const resolveSessionErrors = workspace.resolveSessionErrors
  const onSessionErrorAction = workspace.onSessionErrorAction
  const formThread = useMemo<TriageFormThreadState | undefined>(() => {
    if (!formEntryId || !accessToken || !teamId) return undefined
    if (formSubmissionError) {
      return { kind: 'error', onRetry: () => void retryFormSubmission() }
    }
    if (!formSubmission || formSubmission.id !== formSubmissionId) {
      return isFormSubmissionLoading ? { kind: 'loading' } : undefined
    }
    return {
      kind: 'ready',
      answers: formSubmission.answers,
      attachments: formSubmission.attachments,
      formDefaultLocale: formSubmission.formDefaultLocale,
      messages: formSubmission.messages,
      onOpenAttachment: async (attachmentId) => {
        try {
          openInNewTab(await createFormAttachmentUrl(attachmentId))
        } catch (error) {
          const action = resolveSessionErrors([error])
          if (action) onSessionErrorAction(action)
          throw error
        }
      },
    }
  }, [
    accessToken,
    createFormAttachmentUrl,
    formEntryId,
    formSubmission,
    formSubmissionError,
    formSubmissionId,
    isFormSubmissionLoading,
    onSessionErrorAction,
    resolveSessionErrors,
    retryFormSubmission,
    teamId,
  ])
  const currentFormSubmission = formSubmission?.id === formSubmissionId ? formSubmission : undefined
  // The form's routed status decides where the new Work Item starts, so the 起票 form waits for it.
  const preferredWorkflowStatusState = !formEntryId || currentFormSubmission
    ? 'loaded'
    : formSubmissionError || selectedEntry?.entry.permission.visibility !== 'full'
      ? 'unavailable'
      : 'loading'
  const initialAcceptCustomFieldValues = useMemo(
    () => ({ ...currentFormSubmission?.customFieldValues }),
    [currentFormSubmission],
  )
  const customerPickerEnabled = workspace.canLoadWorkspaceData &&
    workspace.canReadCustomers &&
    workspace.canManageCustomerRequests &&
    Boolean(activeTeam) &&
    routeState.view === 'queue' &&
    selectedEntry?.entry.state === 'accepted' &&
    selectedEntry?.entry.customerRequestId === undefined
  const customerDirectory = useCustomers(
    workspace.accessToken,
    { limit: 100, sortBy: 'name', sortDirection: 'ascending' },
    customerPickerEnabled,
  )
  const projectMembers = useTeamProjectMembers(
    workspace.accessToken,
    activeTeam?.id,
    teamProjects,
    workspace.canLoadWorkspaceData && Boolean(activeTeam) && aiEnabled,
  )
  const eligibleAssigneeIdsByProject = useMemo(() => {
    const membersByProject = new Map<string, Set<string>>()
    for (const access of projectMembers.data?.members ?? []) {
      if (!isActiveProjectAssignmentCandidate(access.member)) continue
      const projectKey = access.projectId.trim().toLowerCase()
      const memberKey = access.member.id.trim().toLowerCase()
      if (!projectKey || !memberKey) continue
      const memberKeys = membersByProject.get(projectKey) ?? new Set<string>()
      memberKeys.add(memberKey)
      membersByProject.set(projectKey, memberKeys)
    }
    return membersByProject
  }, [projectMembers.data?.members])
  const workItemPersonOptions = useMemo(
    () => resolveWorkItemPersonOptions(workspaceAccess?.members ?? []),
    [workspaceAccess?.members],
  )
  const settings = useTriageSettings(
    workspace.accessToken,
    teamId,
    workspace.canLoadWorkspaceData && Boolean(activeTeam) && routeState.view === 'settings',
  )
  const mutation = useTriageMutations({
    accessToken: workspace.accessToken,
    refreshEntry: () => detail.mutate(),
    refreshQueue: () => queue.mutate(),
    refreshSettings: () => settings.mutate(),
    refreshCustomerDirectory: () => customerDirectory.mutate(),
    teamId,
    updateEntry: (entry) => detail.mutate(entry, { revalidate: false }),
    updateSettings: (configuration) => settings.mutate(configuration, { revalidate: false }),
  })
  const lastQueuePage = queue.data?.at(-1)
  const canManageConfiguration = queue.data?.[0]?.canManageConfiguration === true
  const isLoadingMore = Boolean(
    queue.data && queue.data.length < queue.size && queue.isValidating,
  )
  const queueErrorMessage = queue.error
    ? t('triage.queue.error')
    : undefined
  const detailErrorMessage = mutation.error
    ? readMutationErrorMessage(mutation.error, t)
    : detail.error
      ? t('triage.detail.error')
      : undefined
  const configurationErrorMessage = settings.error || (
    mutation.error && routeState.view === 'settings'
  )
    ? readConfigurationErrorMessage(settings.error ?? mutation.error, t)
    : undefined

  const replaceRouteState = (
    nextView: TriageRouteView,
    entryId: string | null = routeState.entryId ?? null,
    filters = routeState.filters,
  ) => {
    setSearchParams(createTriageSearchParams({
      filters,
      view: nextView,
      ...(entryId && nextView === 'queue' ? { entryId } : {}),
    }), { replace: true })
  }

  return (
    <WorkspaceRouteContent
      sessionErrors={[
        queue.error,
        detail.error,
        formSubmissionError,
        settings.error,
        workItemConfigurationQuery.error,
        agentSettingsQuery.error,
        workspaceAccessError,
        mutation.error,
      ]}
    >
      <TriageWorkbench
        accessToken={workspace.accessToken}
        canManageConfiguration={canManageConfiguration}
        aiAssistanceEnabled={aiEnabled}
        configuration={settings.data}
        workItemConfiguration={workItemConfigurationQuery.data?.configuration}
        // Cached settings are not trusted after a failed refresh, so the form offers Retry instead.
        agentSettings={agentSettingsQuery.error ? undefined : agentSettingsQuery.data}
        isAgentSettingsLoading={agentSettingsQuery.isLoading || (Boolean(agentSettingsQuery.error) && agentSettingsQuery.isValidating)}
        onRetryAgentDelegation={() => {
          if (agentSettingsQuery.error || !agentSettingsQuery.data) void agentSettingsQuery.mutate()
          if (formSubmissionError) void retryFormSubmission()
        }}
        preferredWorkflowStatusId={currentFormSubmission?.workflowStatusId}
        preferredWorkflowStatusState={preferredWorkflowStatusState}
        configurationErrorMessage={configurationErrorMessage}
        customerOptions={customerDirectory.data?.customers.map((customer) => ({
          id: customer.id,
          name: customer.name,
        }))}
        customerOptionsErrorMessage={customerDirectory.error ? t('customers.loadError') : undefined}
        detailErrorMessage={detailErrorMessage}
        didSaveConfiguration={mutation.didSaveSettings}
        entries={entryViews}
        explicitEntryId={routeState.entryId}
        filters={routeState.filters}
        hasMore={Boolean(lastQueuePage?.nextCursor)}
        hasMoreCustomerOptions={customerDirectory.hasMore}
        isCustomerOptionsLoading={customerDirectory.isLoading}
        isLoadingMoreCustomerOptions={customerDirectory.isLoadingMore}
        isConfigurationLoading={settings.isLoading}
        isDetailLoading={Boolean(selectedEntryId && detail.isLoading)}
        isQueueLoading={queue.isLoading}
        isQueueLoadingMore={isLoadingMore}
        isQueuePermissionDenied={queue.error instanceof TriageApiError && queue.error.status === 403}
        isSavingConfiguration={mutation.isSavingSettings}
        locale={workspace.locale}
        onAuthenticatedApiError={(error) => {
          const action = workspace.resolveSessionErrors([error])
          if (action) workspace.onSessionErrorAction(action)
        }}
        pendingEntryId={mutation.pendingEntryId}
        queueErrorMessage={queueErrorMessage}
        routeView={routeState.view}
        selectedEntry={selectedEntry}
        t={t}
        teamId={teamId ?? ''}
        visibleProjectIds={activeTeam?.projects.map((project) => project.id)}
        eligibleAssigneeIdsByProject={eligibleAssigneeIdsByProject}
        workItemPersonOptions={workItemPersonOptions}
        initialAcceptCustomFieldValues={initialAcceptCustomFieldValues}
        preferredWorkItemTypeId={currentFormSubmission?.workItemTypeId}
        formThread={formThread}
        onAction={async (entryId, input) => {
          const result = await mutation.applyAction(entryId, input)
          // A decision on a form request also changes its submission (for example the question
          // just sent), so reload the thread shown beside the decision.
          if (entryId === formEntryId) void retryFormSubmission()
          return result
        }}
        onBackToQueue={() => replaceRouteState('queue', null)}
        onCreateCustomerRequest={workspace.canManageCustomerRequests
          ? mutation.createCustomerRequest
          : undefined}
        onFiltersChange={(filters) => {
          mutation.clearFeedback()
          replaceRouteState('queue', null, filters)
        }}
        onLoadMore={() => void queue.setSize(queue.size + 1)}
        onLoadMoreCustomerOptions={customerDirectory.loadMore}
        onRetryConfiguration={() => void settings.mutate()}
        onRetryDetail={() => void detail.mutate()}
        onRetryCustomerOptions={() => void customerDirectory.mutate()}
        onRetryQueue={() => void queue.mutate()}
        onSaveConfiguration={mutation.saveSettings}
        onSelectEntry={(entryId) => replaceRouteState('queue', entryId)}
        onViewChange={(view) => {
          mutation.clearFeedback()
          replaceRouteState(view, view === 'queue' ? routeState.entryId ?? null : null)
        }}
      />
    </WorkspaceRouteContent>
  )
}

/** Maps a triage mutation failure to permission-safe localized feedback. */
function readMutationErrorMessage(
  error: unknown,
  t: ReturnType<typeof createTranslator>,
) {
  if ((error instanceof TriageApiError || error instanceof CustomerApiError) && error.status === 409) {
    return t('triage.action.conflict')
  }
  if ((error instanceof TriageApiError || error instanceof CustomerApiError) && error.status === 403) {
    return t('triage.action.permissionDenied')
  }
  return t('triage.action.error')
}

/** Maps a settings load or save failure to localized recovery guidance.
 *
 * @param error The unknown API or transport failure.
 * @param t The active locale translator.
 * @returns A permission-safe localized message.
 */
function readConfigurationErrorMessage(
  error: unknown,
  t: ReturnType<typeof createTranslator>,
) {
  if (error instanceof TriageApiError && error.status === 409) {
    return t('triage.settings.conflict')
  }
  if (error instanceof TriageApiError && error.status === 403) {
    return t('triage.action.permissionDenied')
  }
  return t('triage.settings.saveError')
}

/**
 * Opens a short-lived download URL in a new tab without giving the new page access to this one.
 *
 * @param url - Signed attachment URL returned by the API.
 */
function openInNewTab(url: string) {
  const link = document.createElement('a')
  link.href = url
  link.rel = 'noreferrer noopener'
  link.target = '_blank'
  link.click()
}
