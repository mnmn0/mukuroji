import type {
  AgentSettings,
  AiTriageDraft,
  CreateCustomerRequestFromTriageInput,
  Customer,
  CustomerRequest,
  CustomerRequestImportance,
  CustomFieldValue,
  TriageActionInput,
  TriageEntry,
  TriageEntryState,
  WorkItemAcceptanceCriterionCreateInput,
  WorkItemConfiguration,
} from '@mukuroji/contracts'
import { deriveTriageWorkItemOrigin } from '@mukuroji/contracts'
import {
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { AiAssistanceController } from '../../features/ai-assistance/mutations/useAiAssistanceController'
import { AiTriageDraftComposer } from '../../features/ai-assistance/ui/AiTriageDraftComposer'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createTeamIssuesPath } from '../../shared/routing/paths'
import { ShieldIcon } from '../../shared/ui/icons'
import {
  isTriageDecisionAvailable,
  resolveTriageRequesterOutcome,
  resolveTriageWorkItemType,
  TRIAGE_DECISIONS,
  triageDecisionLabelKeys,
  triageDecisionShortcuts,
  type TriageDecision,
} from '../model/decisions'
import { TriageFormThread, type TriageFormThreadState } from './TriageFormThread'
import {
  resolveTriageActionShortcut,
  type TriageActionMode,
} from '../model/keyboard'
import type { TriageEntryView } from '../model/triageView'
import { TriageSourceIcon } from './TriageSourceIcon'
import {
  createCustomFieldFormName,
  createDefaultCustomFieldValues,
  isCustomFieldApplicable,
  parseCustomFieldFormData,
} from '../../work-items/model/customFields'
import {
  createCustomFieldValuePatch,
  createCustomFieldErrorMessages,
  resolveWorkItemTypes,
  resolveWorkItemTypeDefinition,
  resolveWorkItemTypeFormFields,
  resolveWorkItemTypeLabel,
} from '../../work-items/model/workItemDisplay'
import { WorkItemFieldsEditor, type WorkItemPersonOption } from '../../work-items/ui/WorkItemFieldsEditor'
import { WorkItemTypeIcon } from '../../work-items/ui/WorkItemTypeIcon'
import { readAcceptanceCriteriaDraftSubmission } from '../../work-items/model/acceptanceCriteria'
import { WorkItemAcceptanceCriteriaEditor } from '../../work-items/ui/WorkItemAcceptanceCriteriaEditor'
import {
  createNewWorkItemAcceptanceCriteriaDraft,
  keepInheritedAcceptanceCriteria,
  type AcceptanceCriteriaDraft,
} from '../../work-items/ui/useAcceptanceCriteriaDraft'
import { draftTriageAcceptanceCriteria } from '../model/acceptanceCriteriaDraft'
import { resolveTriageAgentDelegation } from '../model/agentDelegation'
import { TriageAgentDelegationNotice, type TriageAgentDelegationState } from './TriageAgentDelegation'

/** Props accepted by the permission-aware triage entry detail pane, including source context and action state. */
export type TriageEntryDetailProps = {
  /** Active Workspace member bearer token used only for explicit AI generation. */
  readonly accessToken?: string
  /** Whether the dependent AI API deployment has enabled the route-level controls. */
  readonly aiAssistanceEnabled?: boolean
  /** Optional AI controller override for isolated interaction stories. */
  readonly aiAssistanceController?: AiAssistanceController
  /** Reports authenticated AI failures to the owning Team route session guard. */
  readonly onAuthenticatedApiError?: (error: unknown) => void
  /** Reports AI request state so the owning queue can fence source changes. */
  readonly onOperationPendingChange?: (pending: boolean) => void
  /** Whether an AI generation, decision, or feedback request is in flight. */
  readonly isAiOperationPending?: boolean
  /** Team route identifier used to scope the AI source reference. */
  readonly teamId: string
  /** Project IDs currently visible to the viewer in this Team directory. */
  readonly visibleProjectIds?: readonly string[]
  /** Active non-guest members keyed by their current Team-qualified Project. */
  readonly eligibleAssigneeIdsByProject?: ReadonlyMap<string, ReadonlySet<string>>
  /** Active Project members available to person custom fields in the accept form. */
  readonly workItemPersonOptions?: readonly WorkItemPersonOption[]
  /** Mapped custom field values loaded from a form-backed Request submission. */
  readonly initialAcceptCustomFieldValues?: Readonly<Record<string, CustomFieldValue>>
  /** Work Item type the request was routed to, preselected for creation when it is still active. */
  readonly preferredWorkItemTypeId?: string
  /** Full answers, conversation, and attachments of a form-backed request, or their load state. */
  readonly formThread?: TriageFormThreadState
  /** Selected permission-safe entry view. */
  readonly view?: TriageEntryView
  /** Work Item configuration used to label an accepted canonical Work Item. */
  readonly workItemConfiguration?: WorkItemConfiguration
  /** Team Agent settings that decide whether a new Work Item can go to an agent. */
  readonly agentSettings?: AgentSettings
  /** Whether the Team Agent settings are still loading. */
  readonly isAgentSettingsLoading?: boolean
  /** Reads the Team Agent settings, and the form's routed status, again after a failed read. */
  readonly onRetryAgentDelegation?: () => void
  /** Workflow status the form routed the request to, if any. */
  readonly preferredWorkflowStatusId?: string
  /**
   * Whether {@link preferredWorkflowStatusId} is settled: `loading` while the form submission that
   * holds it is being read, `unavailable` when that read failed. Defaults to `loaded`.
   */
  readonly preferredWorkflowStatusState?: 'loaded' | 'loading' | 'unavailable'
  /** Current locale used for dates. */
  readonly locale: 'ja' | 'en'
  /** Whether the selected entry detail is loading. */
  readonly isLoading?: boolean
  /** Whether an action is currently running for the selected entry. */
  readonly isPending?: boolean
  /** Safe detail or mutation error. */
  readonly errorMessage?: string
  /** Localized message resolver. */
  readonly t: (key: MessageKey) => string
  /** Returns to the queue-only mobile surface. */
  readonly onBack: () => void
  /** Retries the selected detail query. */
  readonly onRetry?: () => void
  /** Applies one explicit revision-fenced triage action. */
  readonly onAction?: (
    entryId: string,
    input: TriageActionInput,
  ) => Promise<TriageEntry>
  /** Saves one accepted Triage Entry as a Customer Request. */
  readonly onCreateCustomerRequest?: (
    entryId: string,
    input: CreateCustomerRequestFromTriageInput,
  ) => Promise<CustomerRequest>
  /** Customers currently visible to the current Workspace member. */
  readonly customerOptions?: readonly Pick<Customer, 'id' | 'name'>[]
  /** Whether the Customer picker is still loading. */
  readonly isCustomerOptionsLoading?: boolean
  /** Whether another Customer picker page is available. */
  readonly hasMoreCustomerOptions?: boolean
  /** Whether another Customer picker page is loading. */
  readonly isLoadingMoreCustomerOptions?: boolean
  /** Safe error message when the Customer picker cannot load its options. */
  readonly customerOptionsErrorMessage?: string
  /** Retries loading Customer picker options. */
  readonly onRetryCustomerOptions?: () => void
  /** Loads exactly one additional Customer picker page. */
  readonly onLoadMoreCustomerOptions?: () => void
  /** Restores queue navigation after a successful action. */
  readonly onActionComplete?: (entryId: string) => void
}

const stateLabelKeys: Record<TriageEntryState, MessageKey> = {
  accepted: 'triage.state.accepted',
  declined: 'triage.state.declined',
  duplicate: 'triage.state.duplicate',
  'needs-information': 'triage.state.needsInformation',
  pending: 'triage.state.pending',
  snoozed: 'triage.state.snoozed',
}

/** Tracks local routing edits that require confirmation before AI adoption. */
type TriageRoutingDirtyState = {
  /** Whether the owner field contains a local edit. */
  owner: boolean
  /** Whether the Project field contains a local edit. */
  project: boolean
}

/**
 * Renders source context, traceability, routing, activity, and safe action forms.
 *
 * Keyboard shortcuts open forms only; the user must explicitly submit every mutation.
 *
 * @param props - Selected entry, loading state, translations, and callbacks.
 * @returns Responsive entry detail pane.
 */
export function TriageEntryDetail({
  accessToken,
  aiAssistanceEnabled = true,
  aiAssistanceController,
  errorMessage,
  customerOptions,
  customerOptionsErrorMessage,
  hasMoreCustomerOptions = false,
  isCustomerOptionsLoading = false,
  isLoadingMoreCustomerOptions = false,
  isAiOperationPending = false,
  isLoading = false,
  isPending = false,
  locale,
  onAuthenticatedApiError,
  onAction,
  onCreateCustomerRequest,
  onActionComplete,
  onBack,
  onOperationPendingChange,
  onRetry,
  onRetryCustomerOptions,
  onLoadMoreCustomerOptions,
  t,
  teamId,
  eligibleAssigneeIdsByProject,
  visibleProjectIds = [],
  workItemConfiguration,
  agentSettings,
  isAgentSettingsLoading = false,
  onRetryAgentDelegation,
  preferredWorkflowStatusId,
  preferredWorkflowStatusState = 'loaded',
  workItemPersonOptions = [],
  initialAcceptCustomFieldValues,
  preferredWorkItemTypeId,
  formThread,
  view,
}: TriageEntryDetailProps) {
  const hasLoadedWorkItemConfiguration = workItemConfiguration !== undefined
  const workItemTypes = useMemo(
    () => hasLoadedWorkItemConfiguration
      ? resolveWorkItemTypes(workItemConfiguration).filter((type) => type.status === 'active')
      : [],
    [hasLoadedWorkItemConfiguration, workItemConfiguration],
  )
  const hasCreatableWorkItemType = hasLoadedWorkItemConfiguration && workItemTypes.length > 0
  const [actionMode, setActionMode] = useState<TriageActionMode>()
  const [selectedWorkItemTypeId, setSelectedWorkItemTypeId] = useState<string>()
  const selectedWorkItemType = resolveTriageWorkItemType(
    workItemTypes,
    selectedWorkItemTypeId,
    preferredWorkItemTypeId,
  )
  const [acceptFieldErrors, setAcceptFieldErrors] = useState<Readonly<Record<string, string | undefined>>>({})
  const [criteria, setCriteria] = useState<{
    /** Criterion texts drafted from the request when the 起票 form opened. */
    readonly drafted: readonly string[]
    /** Rows the operator is editing. */
    readonly draft: AcceptanceCriteriaDraft
  }>({ drafted: [], draft: { nextRowNumber: 1 } })
  /**
   * Whether the operator changed the criteria since the 起票 form last drafted them. A ref, so AI adoption
   * callbacks that run after an awaited approval see edits made while the approval was in flight.
   */
  const criteriaEditedRef = useRef(false)
  /** Acceptance criteria from an adopted AI draft, used instead of the template when 起票 opens for that entry. */
  const aiSuggestedCriteriaRef = useRef<{
    /** Triage entry the AI draft was made for. */
    readonly entryId: string
    /** Suggested criterion texts. */
    readonly texts: readonly string[]
  } | undefined>(undefined)
  const [actionError, setActionError] = useState(false)
  const [actionAnnouncement, setActionAnnouncement] = useState('')
  const [customerRequestError, setCustomerRequestError] = useState(false)
  const [customerRequestAnnouncement, setCustomerRequestAnnouncement] = useState('')
  const [customerId, setCustomerId] = useState(view?.entry.customerId ?? '')
  const [customerRequestImportance, setCustomerRequestImportance] =
    useState<CustomerRequestImportance>('normal')
  const [ownerUserId, setOwnerUserId] = useState(view?.entry.ownerUserId ?? '')
  const [projectId, setProjectId] = useState(
    view?.entry.projectId ?? view?.routingCandidate?.projectId ?? '',
  )
  const [, setRoutingDirty] = useState<TriageRoutingDirtyState>({
    owner: false,
    project: false,
  })
  const routingDirtyRef = useRef<TriageRoutingDirtyState>({
    owner: false,
    project: false,
  })
  const actionTrigger = useRef<HTMLButtonElement | null>(null)
  const createFormId = `triage-action-form-${useId().replaceAll(':', '')}`
  const [isActionMutationPending, setIsActionMutationPending] = useState(false)
  const isActionMutationPendingRef = useRef(false)
  const actionIsPending = isPending || isActionMutationPending || isAiOperationPending
  const acceptCustomFieldDefinitions = useMemo(() => {
    if (!workItemConfiguration) return []
    return resolveWorkItemTypeFormFields(workItemConfiguration, selectedWorkItemType?.id)
  }, [selectedWorkItemType, workItemConfiguration])
  const acceptDefaultCustomFieldValues = useMemo(
    () => createDefaultCustomFieldValues(
      acceptCustomFieldDefinitions,
      projectId || undefined,
    ),
    [acceptCustomFieldDefinitions, projectId],
  )
  const [pinnedAcceptValues, setPinnedAcceptValues] = useState<{
    /** Form-mapped custom field values seen when the 起票 form opened. */
    readonly values?: Readonly<Record<string, CustomFieldValue>>
  }>()
  // While the 起票 form is open, keep the values it opened with so a late form-submission response
  // does not remount the field editor and drop what the operator typed.
  const createInitialCustomFieldValues = actionMode === 'create' && pinnedAcceptValues
    ? pinnedAcceptValues.values
    : initialAcceptCustomFieldValues
  const acceptCustomFieldValues = useMemo(
    () => ({
      ...acceptDefaultCustomFieldValues,
      ...createInitialCustomFieldValues,
    }),
    [acceptDefaultCustomFieldValues, createInitialCustomFieldValues],
  )
  const acceptFieldsEditorKey = `${view?.entry.revision}:${JSON.stringify(createInitialCustomFieldValues)}`
  /**
   * Custom field values as the operator last edited them in the open 起票 form. The field editor is
   * uncontrolled, so the delegation check reads them from the form on each change; they apply only
   * while the editor they were read from is still mounted.
   */
  const [editedAcceptCustomFields, setEditedAcceptCustomFields] = useState<{
    /** Editor mount the values were read from. */
    readonly key: string
    /** Parsed value per applicable field, null when the operator left it empty. */
    readonly values: Readonly<Record<string, CustomFieldValue | null>>
  }>()
  // Each change re-reads every field shown at that moment, so a field shared by two Work Item Types
  // keeps its edit when the Type changes, and a field that unmounts drops out and comes back with its
  // initial value, as the editor recreates it. Keyed by the editor mount only.
  const editedAcceptCustomFieldsKey = acceptFieldsEditorKey
  // Only fields of the selected Type that apply to the current Project reach the new Work Item, so
  // only those count for the delegation check.
  const delegationCustomFieldValues: Readonly<Record<string, CustomFieldValue | null>> = Object.fromEntries(
    Object.entries(
      editedAcceptCustomFields?.key === editedAcceptCustomFieldsKey
        ? { ...acceptCustomFieldValues, ...editedAcceptCustomFields.values }
        : acceptCustomFieldValues,
    ).filter(([fieldId]) => acceptCustomFieldDefinitions.some((definition) =>
      definition.id === fieldId && isCustomFieldApplicable(definition, projectId || undefined))),
  )

  /**
   * Re-reads the custom field values from the 起票 form after the operator changes any control.
   *
   * @param form - The 起票 action form.
   */
  const readEditedAcceptCustomFields = (form: HTMLFormElement) => {
    if (actionMode !== 'create') return
    const formData = new FormData(form)
    const fieldProjectId = readFormValue(formData, 'projectId') || undefined
    const parsed = parseCustomFieldFormData(formData, acceptCustomFieldDefinitions, { projectId: fieldProjectId })
    const values: Record<string, CustomFieldValue | null> = {}
    for (const definition of acceptCustomFieldDefinitions) {
      if (definition.type === 'formula' || !isCustomFieldApplicable(definition, fieldProjectId)) continue
      // A control that mounts only after this change (a Project made it apply) keeps its initial value.
      if (form.elements.namedItem(createCustomFieldFormName(definition.id)) === null) continue
      values[definition.id] = parsed.values[definition.id] ?? null
    }
    setEditedAcceptCustomFields({ key: editedAcceptCustomFieldsKey, values })
  }
  const hasAcceptCustomFields = acceptCustomFieldDefinitions.some((definition) =>
    isCustomFieldApplicable(definition, projectId || undefined),
  )

  const submitCustomerRequest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (
      !view ||
      !onCreateCustomerRequest ||
      !customerId ||
      actionIsPending
    ) return
    setCustomerRequestError(false)
    setCustomerRequestAnnouncement('')
    try {
      await onCreateCustomerRequest(view.entry.id, {
        customerId,
        expectedRevision: view.entry.revision,
        importance: customerRequestImportance,
      })
      setCustomerRequestAnnouncement(t('triage.customerRequest.succeeded'))
    } catch {
      setCustomerRequestError(true)
    }
  }

  /**
   * Fixes the 起票 type and the form-mapped field values to what is shown when the form opens, so
   * a form submission that arrives later does not swap the type or reset fields the operator filled in.
   * While the 起票 form is already open the existing pin is kept, so choosing 起票 again does not remount
   * the field editor and discard what was typed.
   */
  const pinCreateForm = () => {
    if (actionMode === 'create' && pinnedAcceptValues) return
    if (selectedWorkItemTypeId === undefined && selectedWorkItemType) {
      setSelectedWorkItemTypeId(selectedWorkItemType.id)
    }
    setPinnedAcceptValues({ values: initialAcceptCustomFieldValues })
    setEditedAcceptCustomFields(undefined)
    const aiSuggested = aiSuggestedCriteriaRef.current
    const drafted = !view
      ? []
      : aiSuggested?.entryId === view.entry.id
        ? aiSuggested.texts
        : draftTriageAcceptanceCriteria(view.entry, t)
    criteriaEditedRef.current = false
    setCriteria({ drafted, draft: createNewWorkItemAcceptanceCriteriaDraft(drafted) })
  }
  const closeAction = () => {
    setActionMode(undefined)
    setPinnedAcceptValues(undefined)
    setEditedAcceptCustomFields(undefined)
    criteriaEditedRef.current = false
    setActionError(false)
    setAcceptFieldErrors({})
    actionTrigger.current?.focus()
  }
  const activateAction = (
    mode: TriageActionMode,
    trigger?: HTMLButtonElement,
  ) => {
    if (actionIsPending) return
    actionTrigger.current = trigger ?? null
    // Choosing the action that is already open keeps its form as typed, including owner and Project.
    if (mode === actionMode) return
    setActionError(false)
    setAcceptFieldErrors({})
    setActionAnnouncement('')
    setOwnerUserId(view?.entry.ownerUserId ?? '')
    setProjectId(view?.entry.projectId ?? view?.routingCandidate?.projectId ?? '')
    const cleanState = { owner: false, project: false }
    routingDirtyRef.current = cleanState
    setRoutingDirty(cleanState)
    // Leaving 起票 drops its rows, since opening it again drafts them anew.
    if (mode !== 'create') criteriaEditedRef.current = false
    if (mode === 'create') pinCreateForm()
    else setPinnedAcceptValues(undefined)
    setActionMode(mode)
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!view || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Escape' && actionMode) {
      event.preventDefault()
      // As with Cancel, the form stays open while the action is sent, so a failure keeps what was typed.
      if (!actionIsPending) closeAction()
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || actionIsPending) return
    const shortcut = resolveTriageActionShortcut(
      event.key,
      event.target,
      view.entry.capabilities,
    )
    if (!shortcut) return
    event.preventDefault()
    activateAction(
      shortcut,
      event.target instanceof HTMLButtonElement ? event.target : undefined,
    )
  }

  if (isLoading) {
    return <DetailSkeleton label={t('triage.detail.loading')} />
  }

  if (!view) {
    return (
      <aside className="grid min-h-[520px] place-items-center bg-surface p-8 text-center" data-testid="triage-detail-empty">
        <div>
          <p className="text-sm font-semibold text-[var(--workbench-text)]">{t('triage.detail.empty')}</p>
          {errorMessage ? (
            <div className="mt-4 grid justify-items-center gap-3" role="alert">
              <p className="text-sm font-semibold text-fg-red-700">{errorMessage}</p>
              {onRetry ? (
                <button className="workbench-button-secondary min-h-10 px-4" onClick={onRetry} type="button">
                  {t('triage.detail.retry')}
                </button>
              ) : null}
            </div>
          ) : null}
          <button
            className="workbench-button-secondary mt-4 min-h-10 px-4"
            onClick={onBack}
            type="button"
          >
            {t('triage.detail.back')}
          </button>
        </div>
      </aside>
    )
  }

  const entry = view.entry
  const canCreateWorkItemFromTriage = entry.capabilities.canAcceptCreate && hasCreatableWorkItemType
  // The server starts a form request in its routed status, with its due date, only when it converts the form.
  const usesRoutedStatus = entry.source.kind === 'form' && entry.retention.redactedAt === undefined
  const routedStatusState = usesRoutedStatus ? preferredWorkflowStatusState : 'loaded'
  const agentDelegation: TriageAgentDelegationState = !workItemConfiguration || !selectedWorkItemType
    ? { kind: hasLoadedWorkItemConfiguration ? 'unavailable' : 'loading' }
    : routedStatusState !== 'loaded'
      ? { kind: routedStatusState }
    : agentSettings
      ? {
          kind: 'resolved',
          delegation: resolveTriageAgentDelegation({
            settings: agentSettings,
            configuration: workItemConfiguration,
            workItemTypeId: selectedWorkItemType.id,
            ...(usesRoutedStatus && preferredWorkflowStatusId ? { routedWorkflowStatusId: preferredWorkflowStatusId } : {}),
            // Converting a form request also gives the Work Item the form's due date.
            hasDueDate: usesRoutedStatus,
            ...(projectId ? { projectId } : {}),
            acceptanceCriteria: (criteria.draft.rows ?? []).map((row) => row.text.trim()).filter(Boolean),
            customFieldValues: delegationCustomFieldValues,
            // The server gives the Work Item this origin when it converts the request (ADR 0148).
            origin: deriveTriageWorkItemOrigin(entry.source.kind, entry.requester.guest),
          }),
        }
      : { kind: isAgentSettingsLoading ? 'loading' : 'unavailable' }
  const canonicalPath = entry.canonicalWorkItem
    ? createTeamIssuesPath(
        entry.canonicalWorkItem.teamId,
        entry.canonicalWorkItem.workItemId,
      )
    : undefined


  /** Returns whether this AI draft would replace a locally edited routing field or criteria list. */
  const shouldConfirmTriageAdoption = (draft: AiTriageDraft) => (
    (draft.assigneeUserId !== undefined && routingDirtyRef.current.owner) ||
    (draft.projectId !== undefined && routingDirtyRef.current.project) ||
    ((draft.acceptanceCriteria?.length ?? 0) > 0 && canCreateWorkItemFromTriage && criteriaEditedRef.current)
  )

  /** Copies owner, Project, and acceptance-criteria suggestions supported by the triage action contracts. */
  const adoptTriageDraft = (draft: AiTriageDraft, replacementConfirmed = false) => {
    if (actionIsPending || isActionMutationPendingRef.current) return
    if (shouldConfirmTriageAdoption(draft) && !replacementConfirmed) return
    setActionError(false)
    setActionAnnouncement('')
    if (draft.assigneeUserId !== undefined) {
      setOwnerUserId(draft.assigneeUserId.value)
      const nextDirtyState = { ...routingDirtyRef.current, owner: false }
      routingDirtyRef.current = nextDirtyState
      setRoutingDirty(nextDirtyState)
    }
    if (draft.projectId !== undefined) {
      const nextProjectId = draft.projectId.value || undefined
      setProjectId(draft.projectId.value)
      // No form change follows this Project change, so drop edits of fields the new Project hides;
      // those controls unmount and come back with their initial value.
      setEditedAcceptCustomFields((current) => current && {
        ...current,
        values: Object.fromEntries(Object.entries(current.values).filter(([fieldId]) =>
          acceptCustomFieldDefinitions.some((definition) =>
            definition.id === fieldId && isCustomFieldApplicable(definition, nextProjectId)))),
      })
      const nextDirtyState = { ...routingDirtyRef.current, project: false }
      routingDirtyRef.current = nextDirtyState
      setRoutingDirty(nextDirtyState)
    }
    const suggestedCriteria = canCreateWorkItemFromTriage
      ? (draft.acceptanceCriteria ?? []).map((criterion) => criterion.value)
      : []
    if (suggestedCriteria.length > 0) {
      // The suggested criteria replace the template draft whenever 起票 opens for this entry, and become
      // what canceling an edit restores. An open 起票 form takes them at once.
      aiSuggestedCriteriaRef.current = { entryId: entry.id, texts: suggestedCriteria }
      // Replacing the rows while 起票 is closed is harmless: opening it drafts from the same suggestion.
      criteriaEditedRef.current = false
      setCriteria({
        drafted: suggestedCriteria,
        draft: createNewWorkItemAcceptanceCriteriaDraft(suggestedCriteria),
      })
    }
    if (draft.assigneeUserId && entry.capabilities.canAssign) {
      setActionMode('assign')
      return
    }
    if (canCreateWorkItemFromTriage) {
      pinCreateForm()
      setActionMode('create')
      return
    }
    if (entry.capabilities.canAssign) setActionMode('assign')
  }

  const submitAction = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!actionMode || !onAction || actionIsPending || isActionMutationPendingRef.current) return
    if (actionMode === 'create' && !canCreateWorkItemFromTriage) return
    const formData = new FormData(event.currentTarget)
    let customFieldValues: Record<string, CustomFieldValue | null> | undefined
    let acceptanceCriteria: WorkItemAcceptanceCriterionCreateInput[] | undefined
    if (actionMode === 'create') {
      const submittedCriteria = readAcceptanceCriteriaDraftSubmission(formData)
      if (submittedCriteria && 'error' in submittedCriteria) {
        setCriteria((current) => ({
          ...current,
          draft: {
            ...current.draft,
            submitError: {
              error: submittedCriteria.error,
              ...(submittedCriteria.rowKey ? { rowKey: submittedCriteria.rowKey } : {}),
            },
          },
        }))
        setActionError(false)
        return
      }
      acceptanceCriteria = submittedCriteria?.criteria.map(({ text, satisfied }) => ({ text, satisfied }))
    }
    if (actionMode === 'create' && entry.capabilities.canAcceptCreate) {
      const parsedCustomFields = parseCustomFieldFormData(
        formData,
        acceptCustomFieldDefinitions,
        {
          projectId: readFormValue(formData, 'projectId') || undefined,
        },
      )
      if (parsedCustomFields.errors.length > 0) {
        setAcceptFieldErrors(createCustomFieldErrorMessages(
          parsedCustomFields.errors,
          acceptCustomFieldDefinitions,
          locale,
        ))
        setActionError(false)
        return
      }
      setAcceptFieldErrors({})
      const submittedProjectId = readFormValue(formData, 'projectId') || undefined
      customFieldValues = createCustomFieldValuePatch(
        acceptCustomFieldDefinitions,
        createInitialCustomFieldValues,
        parsedCustomFields.values,
        submittedProjectId,
      )
      // The server fills omitted fields from the form answers, which may have arrived after the
      // form opened and are not shown. Clearing every blank field saves exactly what is on screen.
      for (const definition of acceptCustomFieldDefinitions) {
        if (
          definition.type !== 'formula'
          && isCustomFieldApplicable(definition, submittedProjectId)
          && !Object.hasOwn(customFieldValues, definition.id)
        ) {
          customFieldValues[definition.id] = null
        }
      }
    } else {
      setAcceptFieldErrors({})
    }
    const input = createActionInput(entry, actionMode, formData, customFieldValues, acceptanceCriteria)
    if (!input) {
      setActionError(true)
      return
    }
    setActionError(false)
    isActionMutationPendingRef.current = true
    setIsActionMutationPending(true)
    try {
      await onAction(entry.id, input)
      setActionMode(undefined)
      setActionAnnouncement(t('triage.action.succeeded'))
      if (onActionComplete) onActionComplete(entry.id)
      else actionTrigger.current?.focus()
    } catch {
      setActionError(true)
    } finally {
      isActionMutationPendingRef.current = false
      setIsActionMutationPending(false)
    }
  }

  return (
    <aside
      aria-label={t('triage.detail.aria')}
      className="min-w-0 bg-surface"
      data-testid="triage-entry-detail"
      onKeyDown={handleKeyDown}
    >
      <div className="sticky top-0 z-10 border-b border-[var(--workbench-border)] bg-surface px-5 py-4 max-[860px]:px-4">
        <button
          className="mb-3 hidden min-h-10 items-center gap-2 text-sm font-semibold text-[var(--workbench-primary-text)] disabled:cursor-not-allowed disabled:opacity-50 max-[860px]:inline-flex"
          onClick={onBack}
          disabled={actionIsPending}
          type="button"
        >
          ← {t('triage.detail.back')}
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
              <TriageSourceIcon className="h-4 w-4 fill-none stroke-current stroke-2 [stroke-linecap:round] [stroke-linejoin:round]" source={entry.source.kind} />
              {view.sourceLabel}
            </p>
            <h2 className="mt-2 max-w-[780px] text-xl font-semibold text-[var(--workbench-text)]">
              {view.title ?? t('triage.permission.restrictedTitle')}
            </h2>
            <p className="mt-2 text-sm font-medium text-[var(--workbench-muted)]">
              {entry.permission.visibility === 'denied'
                ? t('triage.permission.denied')
                : `${entry.requester.displayName}${entry.requester.guest ? ` · ${t('triage.detail.guest')}` : ''}`}
            </p>
            {entry.canonicalWorkItem ? (
              <span className="mt-2 inline-flex items-center gap-1.5 workbench-badge">
                <WorkItemTypeIcon
                  className="h-3.5 w-3.5 fill-none stroke-current stroke-[1.8] [stroke-linecap:round] [stroke-linejoin:round]"
                  iconToken={resolveWorkItemTypeDefinition(
                    workItemConfiguration,
                    entry.canonicalWorkItem.workItemTypeId,
                  )?.iconToken ?? 'work-item'}
                />
                {resolveWorkItemTypeLabel(
                  { workItemTypeId: entry.canonicalWorkItem.workItemTypeId },
                  workItemConfiguration,
                )}
              </span>
            ) : null}
          </div>
          <span className={stateTone(entry.state)}>{t(stateLabelKeys[entry.state])}</span>
        </div>
      </div>

      <div className="grid gap-6 p-5 max-[860px]:p-4 max-[860px]:pb-36">
        <p aria-live="polite" className="sr-only" role="status">
          {actionAnnouncement}
        </p>
        {errorMessage || actionError ? (
          <p className="border-l-2 border-red-400 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
            {errorMessage ?? t('triage.action.error')}
          </p>
        ) : null}

        <PermissionNotice entry={entry} locale={locale} t={t} />

        <section aria-label={t('triage.action.aria')} className="grid gap-3 max-[860px]:fixed max-[860px]:inset-x-0 max-[860px]:bottom-[var(--workbench-bottom-bar,0px)] max-[860px]:z-20 max-[860px]:border-t max-[860px]:border-[var(--workbench-border)] max-[860px]:bg-surface max-[860px]:px-4 max-[860px]:py-3" data-testid="triage-decisions">
          {hasAnyDecision(entry) ? (
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {TRIAGE_DECISIONS.filter((decision) =>
                isTriageDecisionAvailable(decision, entry.capabilities)).map((decision) => (
                <ActionButton
                  disabled={actionIsPending || (decision === 'create' && !hasCreatableWorkItemType)}
                  key={decision}
                  label={t(triageDecisionLabelKeys[decision])}
                  mode={decision}
                  onActivate={activateAction}
                  primary={decision === 'create'}
                  shortcut={triageDecisionShortcuts[decision]}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm font-semibold text-[var(--workbench-muted)]">{t('triage.action.readOnly')}</p>
          )}
        </section>
        {entry.capabilities.canAssign ? (
          <button
            className="min-h-11 w-fit text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline disabled:opacity-50"
            disabled={actionIsPending}
            onClick={(event) => activateAction('assign', event.currentTarget)}
            type="button"
          >
            {t('triage.action.assign')}
          </button>
        ) : null}

        {actionMode ? (
          <form
            className="grid gap-4 border-l-2 border-[var(--workbench-primary)] bg-[var(--workbench-surface-muted)] p-4"
            data-testid={`triage-action-${actionMode}`}
            id={createFormId}
            onChange={(event) => readEditedAcceptCustomFields(event.currentTarget)}
            onSubmit={(event) => void submitAction(event)}
          >
            <h3 className="text-base font-semibold text-[var(--workbench-text)]">
              {t(actionTitleKey(actionMode))}
            </h3>
            {actionMode === 'assign' ? (
              <>
                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.action.ownerUserId')}
                  <input
                    autoFocus
                    className="workbench-input min-h-10 px-3"
                    name="ownerUserId"
                    onChange={(event) => {
                      setOwnerUserId(event.target.value)
                      const nextDirtyState = { ...routingDirtyRef.current, owner: true }
                      routingDirtyRef.current = nextDirtyState
                      setRoutingDirty(nextDirtyState)
                    }}
                    placeholder={t('triage.action.ownerOptional')}
                    value={ownerUserId}
                  />
                </label>
                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.action.projectId')}
                  <input
                    className="workbench-input min-h-10 px-3"
                    name="projectId"
                    onChange={(event) => {
                      setProjectId(event.target.value)
                      const nextDirtyState = { ...routingDirtyRef.current, project: true }
                      routingDirtyRef.current = nextDirtyState
                      setRoutingDirty(nextDirtyState)
                    }}
                    placeholder={t('triage.action.projectOptional')}
                    value={projectId}
                  />
                </label>
              </>
            ) : actionMode === 'create' ? (
              <>

                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.action.workItemType')}
                  <select
                    className="workbench-input min-h-10 px-3"
                    disabled={actionIsPending || !hasCreatableWorkItemType}
                    name="workItemTypeId"
                    onChange={(event) => {
                      setSelectedWorkItemTypeId(event.target.value)
                      setAcceptFieldErrors({})
                    }}
                    value={selectedWorkItemType?.id ?? 'default'}
                  >
                    {workItemTypes.map((type) => (
                      <option key={type.id} value={type.id}>{type.name}</option>
                    ))}
                  </select>
                  {!hasLoadedWorkItemConfiguration ? (
                    <span className="text-xs font-semibold text-[var(--workbench-muted)]">
                      {t('tasks.detail.loading')}
                    </span>
                  ) : !hasCreatableWorkItemType ? (
                    <span className="text-xs font-semibold text-fg-amber-700">
                      {t('tasks.create.noActiveWorkItemTypes')}
                    </span>
                  ) : null}
                  {selectedWorkItemType?.description ? (
                    <span className="text-xs font-medium text-[var(--workbench-muted)]">
                      {selectedWorkItemType.description}
                    </span>
                  ) : null}
                </label>
                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.action.projectId')}
                  <input
                    autoFocus
                    className="workbench-input min-h-10 px-3"
                    name="projectId"
                    onChange={(event) => {
                      setProjectId(event.target.value)
                      setAcceptFieldErrors({})
                      const nextDirtyState = { ...routingDirtyRef.current, project: true }
                      routingDirtyRef.current = nextDirtyState
                      setRoutingDirty(nextDirtyState)
                    }}
                    placeholder={t('triage.action.projectOptional')}
                    value={projectId}
                  />
                </label>
                {hasAcceptCustomFields ? (
                  <div className="workbench-panel-muted p-4">
                    <WorkItemFieldsEditor
                      definitions={acceptCustomFieldDefinitions}
                      disabled={actionIsPending}
                      errors={acceptFieldErrors}
                      // Keep uncontrolled shared fields mounted while scope applicability changes.
                      key={acceptFieldsEditorKey}
                      locale={locale}
                      personOptions={workItemPersonOptions}
                      projectId={projectId || undefined}
                      testId="triage-accept-custom-fields"
                      values={acceptCustomFieldValues}
                    />
                  </div>
                ) : null}
                {/* While the request is sent the rows stay as submitted; a failure leaves them to edit again. */}
                <fieldset className="grid min-w-0 gap-2" disabled={actionIsPending}>
                  <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">
                    {t('triage.criteria.description')}
                  </p>
                  <WorkItemAcceptanceCriteriaEditor
                    criteria={undefined}
                    draftState={{
                      draft: criteria.draft,
                      // Canceling an edit restores the drafted criteria instead of dropping them.
                      setDraft: (update) => {
                        criteriaEditedRef.current = true
                        setCriteria((current) => ({
                        ...current,
                        draft: keepInheritedAcceptanceCriteria(
                            typeof update === 'function' ? update(current.draft) : update,
                            current.drafted,
                          ),
                        }))
                      },
                    }}
                    formId={createFormId}
                    locale={locale}
                  />
                </fieldset>
                <TriageAgentDelegationNotice onRetry={onRetryAgentDelegation} state={agentDelegation} t={t} />
              </>
            ) : actionMode === 'link' ? (
              <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                {t('triage.action.workItemId')}
                <input autoFocus className="workbench-input min-h-10 px-3" name="workItemId" required />
              </label>
            ) : (
              <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                {actionMode === 'decline' ? t('triage.action.reason') : t('triage.action.message')}
                <textarea autoFocus className="workbench-input min-h-28 px-3 py-2" name={actionMode === 'decline' ? 'reason' : 'message'} required />
              </label>
            )}
            {actionMode !== 'assign' ? (
              <RequesterOutcome decision={actionMode} sourceKind={entry.source.kind} t={t} />
            ) : null}
            <div className="flex justify-end gap-2">
              <button className="workbench-button-secondary min-h-10 px-4" disabled={actionIsPending} onClick={closeAction} type="button">
                {t('triage.action.cancel')}
              </button>
              <button className="workbench-button-primary min-h-10 px-4" disabled={actionIsPending || (actionMode === 'create' && !hasCreatableWorkItemType)} type="submit">
                {actionIsPending ? t('triage.action.pending') : t('triage.action.submit')}
              </button>
            </div>
          </form>
        ) : null}


        {entry.permission.visibility === 'full' ? (
          <>
            <DetailSection title={t('triage.detail.sourcePreview')}>
              <p className="whitespace-pre-wrap break-words text-sm font-medium leading-6 text-[var(--workbench-text)]">
                {view.body || t('triage.detail.sourceBodyEmpty')}
              </p>
              {entry.sourcePreview.sanitized || entry.sourcePreview.truncated ? (
                <p className="mt-3 text-xs font-semibold text-fg-amber-700">
                  {entry.sourcePreview.sanitized && entry.sourcePreview.truncated
                    ? t('triage.detail.sanitizedAndTruncated')
                    : entry.sourcePreview.sanitized
                      ? t('triage.detail.sanitized')
                      : t('triage.detail.truncated')}
                </p>
              ) : null}
            </DetailSection>
            {formThread && entry.source.kind === 'form' ? (
              <TriageFormThread locale={locale} t={t} thread={formThread} />
            ) : null}
            {aiAssistanceEnabled && (accessToken || aiAssistanceController) && (
              entry.capabilities.canAcceptCreate || entry.capabilities.canAssign
            ) ? (
              <AiTriageDraftComposer
                accessToken={accessToken}
                activityLabel={view.title}
                adoptLabel={t('ai.triage.adoptTeam')}
                controller={aiAssistanceController}
                locale={locale}
                onAuthenticatedApiError={onAuthenticatedApiError}
                onAdoptDraft={adoptTriageDraft}
                onOperationPendingChange={onOperationPendingChange}
                canAdoptDraft={(draft) => {
                  const hasInvalidProject = draft.projectId !== undefined &&
                    !visibleProjectIds.includes(draft.projectId.value)
                  const hasUnsupportedAssignee =
                    draft.assigneeUserId !== undefined && !entry.capabilities.canAssign
                  const hasSupportedAssignee =
                    draft.assigneeUserId !== undefined &&
                    entry.capabilities.canAssign &&
                    isEligibleAssigneeForTriage(
                      draft.assigneeUserId.value,
                      draft.projectId?.value ?? (projectId || undefined),
                      eligibleAssigneeIdsByProject,
                    )
                  const hasInvalidAssignee = draft.assigneeUserId !== undefined &&
                    !hasSupportedAssignee
                  const hasSupportedProject =
                    draft.projectId !== undefined &&
                    !hasInvalidProject &&
                    (entry.capabilities.canAssign || entry.capabilities.canAcceptCreate)
                  const hasSupportedCriteria =
                    (draft.acceptanceCriteria?.length ?? 0) > 0 && canCreateWorkItemFromTriage
                  return !hasInvalidProject &&
                    !hasUnsupportedAssignee &&
                    !hasInvalidAssignee &&
                    (hasSupportedAssignee || hasSupportedProject || hasSupportedCriteria)
                }}
                // AI requests must be allowed to start; only domain mutations
                // disable the composer itself. The combined action state still
                // fences every external triage control above and below.
                isMutationPending={isPending || isActionMutationPending}
                shouldConfirmAdoption={shouldConfirmTriageAdoption}
                source={{
                  expectedRevision: entry.revision,
                  teamId,
                  triageEntryId: entry.id,
                  type: 'triage-entry',
                }}
                t={t}
              />
            ) : null}
          </>
        ) : null}

        <DetailSection title={t('triage.detail.trace')}>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <DetailTerm label={t('triage.detail.sourceId')} value={entry.source.sourceId} />
            <DetailTerm label={t('triage.detail.receivedAt')} value={formatDateTime(entry.receivedAt, locale)} />
            <DetailTerm label={t('triage.detail.lastActivityAt')} value={formatDateTime(entry.lastActivityAt, locale)} />
            {entry.source.provider ? <DetailTerm label={t('triage.detail.provider')} value={entry.source.provider} /> : null}
            {entry.requester.email && entry.permission.visibility === 'full' ? (
              <DetailTerm label={t('triage.detail.requesterEmail')} value={entry.requester.email} />
            ) : null}
          </dl>
          {entry.permission.visibility !== 'denied' && entry.sourcePreview.permalink ? (
            <a
              className="mt-4 inline-flex min-h-10 items-center text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline"
              href={entry.sourcePreview.permalink}
              rel="noreferrer noopener"
              target="_blank"
            >
              {t('triage.detail.openSource')} ↗
            </a>
          ) : null}
        </DetailSection>

        <DetailSection title={t('triage.detail.contextCounts')}>
          <div className="grid grid-cols-3 divide-x divide-[var(--workbench-border)] border-y border-[var(--workbench-border)] py-3 text-center">
            <ContextCount label={t('triage.detail.attachments')} value={entry.sourcePreview.attachmentCount} />
            <ContextCount label={t('triage.detail.comments')} value={entry.sourcePreview.commentCount} />
            <ContextCount label={t('triage.detail.watchers')} value={entry.sourcePreview.watcherCount} />
          </div>
        </DetailSection>

        {entry.capabilities.canViewInternalContext ? (
          <DetailSection title={t('triage.detail.routing')}>
            <p className="text-sm font-medium leading-6 text-[var(--workbench-text)]">{entry.routing.reason}</p>
            {entry.routing.candidates.length > 0 ? (
              <ol className="mt-3 divide-y divide-[var(--workbench-border)] border-y border-[var(--workbench-border)]">
                {entry.routing.candidates.map((candidate) => (
                  <li className="flex items-start justify-between gap-3 py-3 text-sm" key={`${candidate.teamId}:${candidate.projectId ?? ''}:${candidate.reason}`}>
                    <span>
                      <strong className="block text-[var(--workbench-text)]">
                        {candidate.teamId}{candidate.projectId ? ` / ${candidate.projectId}` : ''}
                      </strong>
                      <span className="mt-1 block text-xs font-medium text-[var(--workbench-muted)]">{candidate.reason}</span>
                    </span>
                    <span className={candidate.permitted ? 'workbench-badge-success' : 'workbench-badge-danger'}>
                      {candidate.permitted ? t('triage.detail.routePermitted') : t('triage.detail.routeDenied')}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="mt-2 text-sm font-medium text-[var(--workbench-muted)]">{t('triage.detail.routingEmpty')}</p>
            )}
          </DetailSection>
        ) : null}

        <DetailSection title={t('triage.detail.serviceBoundary')}>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <DetailTerm
              label={t('triage.detail.owner')}
              value={entry.ownerUserId ?? t('triage.queue.unowned')}
            />
            <DetailTerm
              label={t('triage.detail.slaDueAt')}
              value={entry.sla ? formatDateTime(entry.sla.dueAt, locale) : t('triage.sla.paused')}
            />
            <DetailTerm
              label={t('triage.detail.retentionExpiresAt')}
              value={formatDateTime(entry.retention.expiresAt, locale)}
            />
            {entry.snoozedUntil ? (
              <DetailTerm label={t('triage.detail.snoozedUntil')} value={formatDateTime(entry.snoozedUntil, locale)} />
            ) : null}
          </dl>
        </DetailSection>

        {entry.capabilities.canViewInternalContext && entry.events.length > 0 ? (
          <DetailSection title={t('triage.detail.activity')}>
            <ol className="divide-y divide-[var(--workbench-border)] border-y border-[var(--workbench-border)]">
              {entry.events.map((activity) => (
                <li className="py-3 text-sm" key={activity.id}>
                  <p className="font-semibold text-[var(--workbench-text)]">{activity.summary}</p>
                  <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">
                    {activity.actorId} · {formatDateTime(activity.createdAt, locale)}
                  </p>
                </li>
              ))}
            </ol>
          </DetailSection>
        ) : null}

        {entry.mergeReceipt ? (
          <DetailSection title={t('triage.detail.mergeReceipt')}>
            <p className="text-sm font-semibold text-[var(--workbench-text)]">
              {t('triage.detail.mergeReceiptSummary')
                .replace('{sources}', String(entry.mergeReceipt.mergedSourceCount))
                .replace('{comments}', String(entry.mergeReceipt.mergedCommentCount))
                .replace('{attachments}', String(entry.mergeReceipt.mergedAttachmentCount))
                .replace('{watchers}', String(entry.mergeReceipt.mergedWatcherCount))}
            </p>
          </DetailSection>
        ) : null}

        {entry.state === 'accepted' && onCreateCustomerRequest && entry.permission.visibility === 'full' ? (
          <DetailSection title={t('triage.detail.customerRequest')}>
            {entry.customerRequestId ? (
              <p className="text-sm font-semibold text-[var(--workbench-text)]">
                {t('triage.customerRequest.associated').replace('{id}', entry.customerRequestId)}
              </p>
            ) : isCustomerOptionsLoading ? (
              <p className="text-sm font-medium text-[var(--workbench-muted)]" role="status">
                {t('triage.customerRequest.loading')}
              </p>
            ) : customerOptionsErrorMessage ? (
              <div className="grid gap-3 border-l-2 border-red-400 bg-red-50 px-3 py-2" role="alert">
                <p className="text-sm font-semibold text-fg-red-700">{customerOptionsErrorMessage}</p>
                {onRetryCustomerOptions ? (
                  <button
                    className="workbench-button-secondary min-h-9 w-fit px-3"
                    onClick={onRetryCustomerOptions}
                    type="button"
                  >
                    {t('customers.retry')}
                  </button>
                ) : null}
              </div>
            ) : customerOptions === undefined ? null : customerOptions.length === 0 ? (
              <p className="text-sm font-medium text-[var(--workbench-muted)]">
                {t('triage.customerRequest.noCustomers')}
              </p>
            ) : (
              <form className="grid gap-4" onSubmit={(event) => void submitCustomerRequest(event)}>
                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.customerRequest.customer')}
                  <select
                    className="workbench-input min-h-10 px-3"
                    onChange={(event) => setCustomerId(event.target.value)}
                    required
                    value={customerId}
                  >
                    <option value="">{t('triage.customerRequest.chooseCustomer')}</option>
                    {customerOptions.map((customer) => (
                      <option key={customer.id} value={customer.id}>{customer.name}</option>
                    ))}
                  </select>
                </label>
                {hasMoreCustomerOptions && onLoadMoreCustomerOptions ? (
                  <button
                    className="workbench-button-secondary min-h-9 w-fit px-3"
                    disabled={isLoadingMoreCustomerOptions}
                    onClick={onLoadMoreCustomerOptions}
                    type="button"
                  >
                    {isLoadingMoreCustomerOptions ? t('customers.loadingMore') : t('customers.loadMore')}
                  </button>
                ) : null}
                <label className="grid gap-1 text-sm font-semibold text-[var(--workbench-text)]">
                  {t('triage.customerRequest.importance')}
                  <select
                    className="workbench-input min-h-10 px-3"
                    onChange={(event) => setCustomerRequestImportance(
                      readCustomerRequestImportance(event.target.value),
                    )}
                    value={customerRequestImportance}
                  >
                    <option value="low">{t('customers.values.importance.low')}</option>
                    <option value="normal">{t('customers.values.importance.normal')}</option>
                    <option value="high">{t('customers.values.importance.high')}</option>
                    <option value="urgent">{t('customers.values.importance.urgent')}</option>
                  </select>
                </label>
                {customerRequestError ? (
                  <p className="border-l-2 border-red-400 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
                    {t('triage.customerRequest.error')}
                  </p>
                ) : null}
                <p aria-live="polite" className="sr-only" role="status">
                  {customerRequestAnnouncement}
                </p>
                <button
                  className="workbench-button-primary min-h-10 w-fit px-4"
                  disabled={actionIsPending}
                  type="submit"
                >
                  {actionIsPending ? t('triage.customerRequest.saving') : t('triage.customerRequest.save')}
                </button>
              </form>
            )}
          </DetailSection>
        ) : null}

        {canonicalPath ? (
          <a className="workbench-button-primary inline-flex min-h-10 w-fit items-center justify-center px-4 no-underline" href={canonicalPath}>
            {t('triage.detail.openCanonical')}
          </a>
        ) : null}

      </div>
    </aside>
  )
}

/** Renders the live source-visibility boundary for a restricted entry. */
function PermissionNotice({ entry, locale, t }: {
  entry: TriageEntry
  locale: 'ja' | 'en'
  t: (key: MessageKey) => string
}) {
  if (entry.permission.visibility === 'full') return null
  return (
    <section className={`border-l-2 px-4 py-3 ${entry.permission.visibility === 'denied' ? 'border-red-400 bg-red-50' : 'border-amber-400 bg-amber-50'}`} role={entry.permission.visibility === 'denied' ? 'alert' : 'status'}>
      <div className="flex items-start gap-3">
        <ShieldIcon className="mt-0.5 h-5 w-5 flex-none fill-none stroke-current stroke-2 [stroke-linecap:round] [stroke-linejoin:round]" />
        <div>
          <h3 className="text-sm font-semibold text-[var(--workbench-text)]">
            {t(`triage.permission.${entry.permission.visibility}`)}
          </h3>
          <p className="mt-1 text-sm font-medium text-[var(--workbench-muted)]">
            {entry.permission.reasonCode ?? t('triage.permission.restrictedDescription')}
          </p>
          <p className="mt-2 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('triage.permission.checkedAt')} {formatDateTime(entry.permission.checkedAt, locale)}
          </p>
        </div>
      </div>
    </section>
  )
}

/** Renders one labeled detail section without nested card styling. */
function DetailSection({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section>
      <h3 className="mb-3 text-xs font-bold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">{title}</h3>
      {children}
    </section>
  )
}

/** Renders one term and value inside detail metadata. */
function DetailTerm({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="font-semibold text-[var(--workbench-muted)]">{label}</dt>
      <dd className="min-w-0 break-words font-medium text-[var(--workbench-text)]">{value}</dd>
    </>
  )
}

/**
 * Checks an AI-proposed owner against the current active member directory.
 *
 * A Project-qualified lookup is preferred whenever the entry has a destination
 * Project. When no destination exists, an active member in any visible Team
 * Project is accepted; an absent directory fails closed.
 *
 * @param assigneeUserId - Proposed Workspace member identifier.
 * @param projectId - Proposed or current destination Project identifier.
 * @param eligibleAssigneeIdsByProject - Current active member keys by Project.
 * @returns Whether the owner is eligible for the destination.
 */
function isEligibleAssigneeForTriage(
  assigneeUserId: string,
  projectId: string | undefined,
  eligibleAssigneeIdsByProject: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): boolean {
  if (!eligibleAssigneeIdsByProject) return false
  const normalizedAssignee = assigneeUserId.trim().toLowerCase()
  if (!normalizedAssignee) return false
  if (projectId) {
    const eligibleMembers = eligibleAssigneeIdsByProject.get(projectId.trim().toLowerCase())
    return eligibleMembers?.has(normalizedAssignee) ?? false
  }
  for (const eligibleMembers of eligibleAssigneeIdsByProject.values()) {
    if (eligibleMembers.has(normalizedAssignee)) return true
  }
  return false
}

/** Renders one retained source-context count. */
function ContextCount({ label, value }: { label: string; value: number }) {
  return (
    <div className="px-2">
      <strong className="block text-lg text-[var(--workbench-text)]">{value}</strong>
      <span className="mt-1 block text-xs font-semibold text-[var(--workbench-muted)]">{label}</span>
    </div>
  )
}

/** Opens one explicit action form and shows its keyboard shortcut. */
function ActionButton({ disabled = false, label, mode, onActivate, primary = false, shortcut }: {
  disabled?: boolean
  label: string
  mode: TriageActionMode
  onActivate: (mode: TriageActionMode, trigger?: HTMLButtonElement) => void
  primary?: boolean
  shortcut?: string
}) {
  return (
    <button
      className={`${primary ? 'workbench-button-primary' : 'workbench-button-secondary'} min-h-11 px-4 disabled:cursor-not-allowed disabled:opacity-50`}
      disabled={disabled}
      onClick={(event) => onActivate(mode, event.currentTarget)}
      type="button"
    >
      {label} {shortcut ? <kbd className="ml-1 text-[10px] opacity-70">{shortcut}</kbd> : null}
    </button>
  )
}

/** Renders the stable loading skeleton for a selected entry. */
function DetailSkeleton({ label }: { label: string }) {
  return (
    <aside aria-label={label} className="animate-pulse bg-surface p-6 motion-reduce:animate-none" role="status">
      <div className="h-4 w-24 rounded bg-slate-200" />
      <div className="mt-4 h-7 w-3/4 rounded bg-slate-200" />
      <div className="mt-8 h-36 rounded bg-slate-100" />
      <div className="mt-6 h-24 rounded bg-slate-100" />
    </aside>
  )
}

/**
 * Builds a revision-fenced action from a reviewed detail form.
 *
 * @param entry - Entry the action applies to.
 * @param actionMode - Open action form.
 * @param formData - Submitted form fields.
 * @param customFieldValues - Custom field values for a new Work Item.
 * @param acceptanceCriteria - Reviewed acceptance criteria for a new Work Item.
 * @returns The action, or undefined when a required field is empty.
 */
function createActionInput(
  entry: TriageEntry,
  actionMode: TriageActionMode,
  formData: FormData,
  customFieldValues?: Record<string, CustomFieldValue | null>,
  acceptanceCriteria?: WorkItemAcceptanceCriterionCreateInput[],
): TriageActionInput | undefined {
  const expectedRevision = entry.revision
  if (actionMode === 'assign') {
    const ownerUserId = readFormValue(formData, 'ownerUserId')
    const projectId = readFormValue(formData, 'projectId')
    return {
      action: 'assign',
      expectedRevision,
      ownerUserId: ownerUserId || null,
      projectId: projectId || null,
    }
  }
  if (actionMode === 'create') {
    const projectId = readFormValue(formData, 'projectId')
    const workItemTypeId = readFormValue(formData, 'workItemTypeId')
    return {
      action: 'accept',
      expectedRevision,
      mode: 'create',
      ...(projectId ? { projectId } : {}),
      ...(workItemTypeId ? { workItemTypeId } : {}),
      ...(customFieldValues && Object.keys(customFieldValues).length > 0
        ? { customFieldValues }
        : {}),
      ...(acceptanceCriteria && acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
    }
  }
  if (actionMode === 'link') {
    const workItemId = readFormValue(formData, 'workItemId')
    return workItemId
      ? { action: 'accept', expectedRevision, mode: 'link', workItemId }
      : undefined
  }
  if (actionMode === 'decline') {
    const reason = readFormValue(formData, 'reason')
    return reason ? { action: 'decline', expectedRevision, reason } : undefined
  }
  const message = readFormValue(formData, 'message')
  return message
    ? { action: 'request-information', expectedRevision, message }
    : undefined
}

/** Resolves the localized heading used by an action form. */
function actionTitleKey(mode: TriageActionMode): MessageKey {
  return mode === 'assign' ? 'triage.action.assign' : triageDecisionLabelKeys[mode]
}

/** Checks whether an entry exposes any of the four decisions. */
function hasAnyDecision(entry: TriageEntry) {
  return TRIAGE_DECISIONS.some((decision) => isTriageDecisionAvailable(decision, entry.capabilities))
}

/**
 * Shows what the requester will see after the decision, before it runs.
 *
 * @param props - Decision, source channel, and translator.
 * @returns A short requester-facing outcome note.
 */
function RequesterOutcome({ decision, sourceKind, t }: {
  decision: TriageDecision
  sourceKind: TriageEntry['source']['kind']
  t: (key: MessageKey) => string
}) {
  const outcome = resolveTriageRequesterOutcome(sourceKind, decision)
  return (
    <section className="grid gap-1 rounded-md border border-[var(--workbench-border)] bg-surface px-3 py-2" data-testid="triage-requester-outcome">
      <h4 className="text-xs font-bold text-[var(--workbench-muted)]">{t('triage.outcome.title')}</h4>
      <p className="text-sm font-medium text-[var(--workbench-text)]">{t(outcome.messageKey)}</p>
      {outcome.noteKey ? (
        <p className="text-xs font-semibold text-[var(--workbench-muted)]">{t(outcome.noteKey)}</p>
      ) : null}
    </section>
  )
}

/** Resolves the semantic badge class for an entry state. */
function stateTone(state: TriageEntryState) {
  if (state === 'accepted') return 'workbench-badge-success'
  if (state === 'declined' || state === 'duplicate') return 'workbench-badge-danger'
  if (state === 'needs-information' || state === 'snoozed') return 'workbench-badge'
  return 'workbench-badge-primary'
}

/** Keeps Customer Request importance inside the supported contract values. */
function readCustomerRequestImportance(value: string): CustomerRequestImportance {
  if (value === 'low' || value === 'high' || value === 'urgent') return value
  return 'normal'
}

/** Reads and trims one string field from an action form. */
function readFormValue(formData: FormData, key: string) {
  const value = formData.get(key)
  return typeof value === 'string' ? value.trim() : ''
}

/** Formats an ISO timestamp using the active locale with a safe fallback. */
function formatDateTime(value: string, locale: 'ja' | 'en') {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}
