import type { WorkItemConfiguration, WorkItemSchedule, WorkItemScheduleCalendarPolicy } from '@mukuroji/contracts'
import { useId, useRef, useState } from 'react'
import { type Locale, type MessageKey } from '../../shared/i18n/i18n'
import { type CreateTeamIssueInput } from '../api'
import { type ProjectDirectoryTeam, type ProjectMember } from '../../projects/api'
import { useWorkCalendar } from '../../workspace/queries/useWorkCalendar'
import {
  countTaskSchedulePolicyWorkingDays,
  createDefaultDueDateTaskSchedule,
  createDefaultTaskScheduleCalendarPolicy,
  createDefaultUnscheduledTaskSchedule,
} from '../../tasks/model/taskSchedule'
import type { WorkspaceMember } from '../../workspace/api'
import {
  createDefaultCustomFieldValues,
  isCustomFieldApplicable,
  parseCustomFieldFormData,
} from '../../work-items/model/customFields'
import { WorkItemFieldsEditor } from '../../work-items/ui/WorkItemFieldsEditor'
import {
  createCustomFieldErrorMessages,
  resolveCreateWorkflowStatuses,
  resolveWorkItemPersonOptions,
  resolveWorkItemTypeDefinition,
  resolveWorkItemTypeFormFields,
  resolveCreatableWorkItemTypeId,
  resolveWorkItemTypes,
  resolveWorkItemTypeWorkflow,
} from '../../work-items/model/workItemDisplay'
import {
  formatLocalDateInputValue,
  formatProjectMemberOption,
  issuePriorities,
  resolveIssuePriority,
} from '../model/teamIssueDisplay'
import {
  draftCustomFieldValuesApply,
  pickDuplicatedCustomFieldValues,
  type WorkItemDuplicateDraft,
  type WorkItemTemplate,
} from '../model/workItemDuplicate'
import { readAcceptanceCriteriaDraftSubmission } from '../../work-items/model/acceptanceCriteria'
import { WorkItemAcceptanceCriteriaEditor } from '../../work-items/ui/WorkItemAcceptanceCriteriaEditor'
import {
  createNewWorkItemAcceptanceCriteriaDraft,
  keepInheritedAcceptanceCriteria,
  type AcceptanceCriteriaDraft,
} from '../../work-items/ui/useAcceptanceCriteriaDraft'
import { WorkItemTemplatePicker } from './WorkItemTemplatePicker'
import { useSessionDraft } from '../../auth/useSessionDraft'
import {
  createWorkItemCreateSessionDraft,
  parseWorkItemCreateSessionDraft,
  type WorkItemCreateSessionDraft,
} from '../../work-items/model/workItemCreateSessionDraft'

/**
 * Renders the panel that creates a Work Item in the active Team.
 *
 * @param props - Create panel props.
 * @returns The create panel.
 */
export function CreateIssuePanel({
  assigneeLoadErrorMessage,
  assigneeOptions,
  calendarPolicy,
  canCreateUnassignedIssue,
  configuration,
  duplicateDraft,
  errorMessage,
  initialDueDate,
  initialProjectId,
  initialStartDate,
  rangeCalendar,
  locale,
  onApplyTemplate,
  onCancel,
  onDraftDirtyChange,
  onRetryAssignees,
  onRetryTemplates,
  onSubmit,
  projects,
  sessionDraftKey,
  submitPaused = false,
  t,
  templateLoadFailed = false,
  templates = [],
  workItemTypeId,
  workflowStatusId,
  workspaceMembers,
}: {
  /** Message shown when the assignee candidates could not be read, so the required choice is explained. */
  assigneeLoadErrorMessage?: string
  assigneeOptions: ProjectMember[]
  /** Workspace working calendar the new Work Item keeps; the default policy is used when omitted. */
  calendarPolicy?: WorkItemScheduleCalendarPolicy
  /** Whether an unassigned Team-owned Work Item is an authorized create destination. */
  canCreateUnassignedIssue: boolean
  configuration?: WorkItemConfiguration
  /** Values copied from an existing Work Item; the member can edit them before saving. */
  duplicateDraft?: WorkItemDuplicateDraft
  errorMessage?: string
  /** Due date the form starts with, such as one kept across a template change; today when absent. */
  initialDueDate?: string
  /** Project the form starts in, such as the Project whose plan opened it; ignored when it cannot be chosen. */
  initialProjectId?: string
  /** Start date the form starts with, making the new Work Item a date range up to its due date. */
  initialStartDate?: string
  /**
   * Reads the working calendar of the Team, or of the chosen Project, to count the days of a date
   * range; without it the range is counted with `calendarPolicy`.
   */
  rangeCalendar?: {
    /** Session access token. */
    accessToken: string
    /** Team the Work Item is created in. */
    teamId: string
  }
  locale: Locale
  /**
   * Restarts the panel from a Work Item template, or from an empty form when undefined. The due
   * date entered so far is passed along so the restarted form keeps it. Without the callback, the
   * template picker is hidden.
   */
  onApplyTemplate?: (template: WorkItemTemplate | undefined, dueDate: string, startDate: string) => void
  onCancel: () => void
  /**
   * Reports whether the title or the description holds text the member typed, so the page can
   * ask before leaving the form.
   */
  onDraftDirtyChange?: (isDirty: boolean) => void
  onSubmit: (input: CreateTeamIssueInput) => Promise<void>
  projects: ProjectDirectoryTeam['projects']
  /**
   * Identifies the Team's new Work Item form, so its title and description survive an ended
   * session and come back after the same account signs in again. Without it nothing is kept.
   */
  sessionDraftKey?: string
  /**
   * Holds the form back from sending while another operation on the page blocks creating, so the
   * typed draft is neither sent nor marked as saved.
   */
  submitPaused?: boolean
  t: (key: MessageKey) => string
  /** Whether the Work Item templates could not be loaded. */
  templateLoadFailed?: boolean
  /** Reads the assignee candidates again after their read failed. */
  onRetryAssignees?: () => void
  /** Loads the Work Item templates again after a failed load. */
  onRetryTemplates?: () => void
  /** Enabled Work Item templates of the Team. */
  templates?: readonly WorkItemTemplate[]
  /** Initial Work Item Type inherited from a Board column. */
  workItemTypeId?: string
  workflowStatusId?: string
  workspaceMembers: WorkspaceMember[]
}) {
  const today = formatLocalDateInputValue()
  const formId = useId()
  const [sessionDraft, setSessionDraft] = useState<WorkItemCreateSessionDraft>()
  const [restoredSessionDraft, setRestoredSessionDraft] = useState<WorkItemCreateSessionDraft>()
  useSessionDraft<WorkItemCreateSessionDraft>({
    key: sessionDraftKey,
    value: sessionDraft,
    parse: parseWorkItemCreateSessionDraft,
    onRestore: (draft) => {
      // Text typed since the form came back wins over the kept one.
      if (sessionDraft) return
      setRestoredSessionDraft(draft)
      setSessionDraft(draft)
      // The kept draft is gone once restored, so closing the form with its text asks first as typed text does.
      onDraftDirtyChange?.(draft.title.trim() !== '' || draft.description.trim() !== '')
    },
  })
  // A copied date range starts the form from its first day, so keeping the dates keeps the range.
  const duplicateDraftStartDate = duplicateDraft?.schedule?.mode === 'date-range'
    ? duplicateDraft.schedule.startDate
    : ''
  const draftCriteria = duplicateDraft?.acceptanceCriteria ?? []
  const [acceptanceCriteriaDraft, setAcceptanceCriteriaDraft] = useState<AcceptanceCriteriaDraft>(() =>
    createNewWorkItemAcceptanceCriteriaDraft(draftCriteria))
  // Until a Project is picked, the starting Project follows the directory, which can arrive after the panel opens.
  const [pickedProjectId, setSelectedProjectId] = useState<string>()
  const selectedProjectId = pickedProjectId ??
    resolveInitialProjectId(projects, canCreateUnassignedIssue, duplicateDraft?.assignedProjectId ?? initialProjectId)
  const [scheduleError, setScheduleError] = useState<MessageKey>()
  // While a create is sent the form is locked, so a changed title cannot be sent as a second Work Item.
  const submittingRef = useRef(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A range is counted in the working days of where the Work Item goes: the chosen Project, or the Team.
  const destinationCalendar = useWorkCalendar(rangeCalendar?.accessToken, rangeCalendar?.teamId, selectedProjectId || undefined, rangeCalendar !== undefined)
  const [carriesContributors, setCarriesContributors] = useState(true)
  const duplicatedContributors = duplicateDraft?.contributorAssignments ?? []
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string | undefined>>>({})
  const workItemTypes = resolveWorkItemTypes(configuration)
  const creatableWorkItemTypes = workItemTypes.filter((type) => type.status === 'active')
  const hasLoadedWorkItemConfiguration = configuration !== undefined
  const hasCreatableWorkItemType = hasLoadedWorkItemConfiguration &&
    creatableWorkItemTypes.length > 0
  // A picked template's type wins over the type of the surface the panel was opened from.
  const requestedWorkItemTypeId = (duplicateDraft?.sourceTemplate ? duplicateDraft.workItemTypeId : undefined) ??
    workItemTypeId ??
    duplicateDraft?.workItemTypeId
  const contextualWorkItemTypeId = requestedWorkItemTypeId && creatableWorkItemTypes.some((type) =>
    type.id === requestedWorkItemTypeId,
  )
    ? requestedWorkItemTypeId
    : undefined
  const [selectedWorkItemTypeId, setSelectedWorkItemTypeId] = useState(
    contextualWorkItemTypeId ?? creatableWorkItemTypes[0]?.id ?? 'default',
  )
  const effectiveWorkItemTypeId = resolveCreatableWorkItemTypeId(
    workItemTypes,
    selectedWorkItemTypeId,
  )
  const selectedWorkItemType = resolveWorkItemTypeDefinition(configuration, effectiveWorkItemTypeId) ??
    creatableWorkItemTypes[0]
  const customFieldDefinitions = resolveWorkItemTypeFormFields(
    configuration,
    effectiveWorkItemTypeId,
  )
  const selectedWorkflow = resolveWorkItemTypeWorkflow(configuration, effectiveWorkItemTypeId)
  const workflowStatuses = resolveCreateWorkflowStatuses(configuration, effectiveWorkItemTypeId)
  const contextualWorkflowStatusId = workflowStatusId && workflowStatuses.some((status) => status.id === workflowStatusId)
    ? workflowStatusId
    : undefined
  const initialWorkflowStatusId = contextualWorkflowStatusId ?? selectedWorkflow?.initialStatusId ??
    workflowStatuses[0]?.id ?? ''
  const personOptions = resolveWorkItemPersonOptions(workspaceMembers)
  const defaultCustomFieldValues = configuration
    ? {
        ...createDefaultCustomFieldValues(customFieldDefinitions, selectedProjectId || undefined),
        ...(duplicateDraft && draftCustomFieldValuesApply(duplicateDraft, effectiveWorkItemTypeId)
          ? pickDuplicatedCustomFieldValues(duplicateDraft, customFieldDefinitions)
          : {}),
      }
    : {}
  const initialAssigneeUserId = duplicateDraft &&
    assigneeOptions.some((member) => member.id === duplicateDraft.assigneeUserId)
    ? duplicateDraft.assigneeUserId
    : ''
  const hasCustomFields = customFieldDefinitions.some((definition) =>
    isCustomFieldApplicable(definition, selectedProjectId || undefined),
  ) ?? false

  return (
    <section className="workbench-panel mb-5 min-w-0 p-5">
      <form
        className="grid min-w-0 gap-4"
        data-testid="create-issue-form"
        id={formId}
        // Restored text remounts the fields so they start from it.
        key={restoredSessionDraft ? 'restored' : 'initial'}
        onChange={(event) => {
          // Only typing in the title or description changes the draft. Other controls, such as the
          // template picker that restarts the form, would otherwise report the text from before the restart.
          if (!isTypedTextField(event.target)) return
          const formData = new FormData(event.currentTarget)
          const title = formData.get('title')
          const description = formData.get('description')
          const titleText = typeof title === 'string' ? title : ''
          const descriptionText = typeof description === 'string' ? description : ''
          setSessionDraft(createWorkItemCreateSessionDraft(titleText, descriptionText))
          onDraftDirtyChange?.(titleText.trim() !== '' || descriptionText.trim() !== '')
        }}
        onKeyDown={(event) => {
          // Enter that confirms Japanese text in an input method never sends the form.
          if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          if (submittingRef.current || submitPaused || !hasLoadedWorkItemConfiguration || !hasCreatableWorkItemType) return
          const formData = new FormData(event.currentTarget)
          const title = String(formData.get('title') ?? '').trim()
          const description = String(formData.get('description') ?? '').trim()
          const assignedProjectId = String(formData.get('assignedProjectId') ?? '').trim()
          const assigneeUserId = String(formData.get('assigneeUserId') ?? '').trim()
          const dueDate = String(formData.get('dueDate') ?? '').trim()
          const startDate = String(formData.get('startDate') ?? '').trim()
          // A copy whose dates were kept keeps the source's whole schedule, its planned effort too, so
          // it needs no working calendar to count the range again.
          const copiedSchedule = duplicateDraft?.schedule &&
            startDate === duplicateDraftStartDate && dueDate === (duplicateDraft.dueDate ?? '')
            ? structuredClone(duplicateDraft.schedule)
            : undefined
          const calendarMissing: MessageKey = destinationCalendar.error ? 'issues.create.calendarUnavailable' : 'issues.create.calendarLoading'
          // A calendar kept from an earlier read may be out of date while the latest read is running or after it failed, so it is not used then.
          const rangeSchedule: CreateRangeSchedule = copiedSchedule
            ? { kind: 'none' }
            : rangeCalendar && startDate && (!destinationCalendar.data || destinationCalendar.error || destinationCalendar.isValidating)
            ? { kind: 'error', message: calendarMissing }
            : readCreateRangeSchedule(startDate, dueDate, destinationCalendar.data?.resolvedPolicy ?? calendarPolicy)
          if (rangeSchedule.kind === 'error') {
            setScheduleError(rangeSchedule.message)
            return
          }
          setScheduleError(undefined)
          const defaultSchedule = dueDate
            ? createDefaultDueDateTaskSchedule(dueDate)
            : createDefaultUnscheduledTaskSchedule()
          const enteredSchedule: WorkItemSchedule = rangeSchedule.kind === 'range'
            ? rangeSchedule.schedule
            : calendarPolicy
              ? { ...defaultSchedule, calendarPolicy: structuredClone(calendarPolicy) }
              : defaultSchedule
          const schedule = copiedSchedule ??
            (duplicateDraft?.schedule ? keepDuplicatedScheduleFields(enteredSchedule, duplicateDraft.schedule) : enteredSchedule)
          const workflowStatusId = String(
            formData.get('workflowStatusId') ?? initialWorkflowStatusId,
          ).trim()
          const workflowStatus = workflowStatuses.find((status) => status.id === workflowStatusId)
          const parsedCustomFields = configuration
            ? parseCustomFieldFormData(formData, customFieldDefinitions, {
                applyDefaults: true,
                projectId: assignedProjectId || undefined,
              })
            : { errors: [], values: {} }

          const acceptanceCriteria = readAcceptanceCriteriaDraftSubmission(formData)
          if (acceptanceCriteria && 'error' in acceptanceCriteria) {
            setAcceptanceCriteriaDraft((current) => ({
              ...current,
              submitError: {
                error: acceptanceCriteria.error,
                ...(acceptanceCriteria.rowKey ? { rowKey: acceptanceCriteria.rowKey } : {}),
              },
            }))
            return
          }

          if (!workflowStatus || parsedCustomFields.errors.length > 0) {
            setFieldErrors(createCustomFieldErrorMessages(
              parsedCustomFields.errors,
              customFieldDefinitions,
              locale,
            ))
            return
          }

          setFieldErrors({})
          // Sent text is no longer at risk of being lost by leaving; a failed create reports it again.
          onDraftDirtyChange?.(false)

          submittingRef.current = true
          setIsSubmitting(true)
          void onSubmit({
            title,
            description,
            assignedProjectId: assignedProjectId || undefined,
            assigneeUserId,
            customFieldValues: parsedCustomFields.values,
            priority: resolveIssuePriority(formData.get('priority')),
            schedule,
            workItemTypeId: effectiveWorkItemTypeId,
            workflowStatusId,
            ...(duplicateDraft?.duplicateOf ? { duplicateOf: duplicateDraft.duplicateOf } : {}),
            ...(carriesContributors && duplicatedContributors.length > 0
              ? { contributorAssignments: duplicatedContributors }
              : {}),
            ...(acceptanceCriteria && acceptanceCriteria.criteria.length > 0
              ? { acceptanceCriteria: acceptanceCriteria.criteria.map(({ text, satisfied }) => ({ text, satisfied })) }
              : {}),
          }).finally(() => {
            submittingRef.current = false
            setIsSubmitting(false)
          })
        }}
      >
        <fieldset aria-busy={isSubmitting} className="contents" data-testid="create-issue-fields" disabled={isSubmitting}>
        {onApplyTemplate && !(duplicateDraft && !duplicateDraft.sourceTemplate) ? (
          <WorkItemTemplatePicker
            hasLoadError={templateLoadFailed}
            onRetry={onRetryTemplates}
            onSelect={(template) => {
              const form = globalThis.document.getElementById(formId)
              const formData = form instanceof HTMLFormElement ? new FormData(form) : undefined
              const dueDate = formData?.get('dueDate')
              const startDate = formData?.get('startDate')
              // A template restarts the form, so typed text is only dropped once the member agrees.
              if (
                hasTypedCreateText(formData) &&
                !globalThis.window.confirm(t('tasks.create.discardConfirm'))
              ) return
              onApplyTemplate(template, typeof dueDate === 'string' ? dueDate : today, typeof startDate === 'string' ? startDate : '')
            }}
            selectedTemplateId={duplicateDraft?.sourceTemplate?.id}
            t={t}
            templates={templates}
            testId="create-issue-template"
          />
        ) : null}
        {restoredSessionDraft ? (
          <p className="text-xs font-semibold text-fg-amber-900" role="status">
            {t('tasks.create.sessionDraftRestored')}
          </p>
        ) : null}
        {duplicateDraft ? (
          <p className="text-sm font-medium text-[var(--workbench-muted)]" data-testid="create-issue-duplicate-note">
            {duplicateDraft.sourceTemplate
              ? t('issues.template.note').replace('{name}', duplicateDraft.sourceTemplate.name)
              : t('issues.duplicate.note')}
          </p>
        ) : null}
        <div className="grid grid-cols-1 gap-3 min-[1180px]:grid-cols-2">
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('issues.create.title')}
            <input
              className="workbench-input h-10 w-full min-w-0 px-3"
              defaultValue={restoredSessionDraft?.title ?? duplicateDraft?.title}
              name="title"
              placeholder={t('issues.create.titlePlaceholder')}
              required
            />
          </label>
          {configuration ? (
            <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
              {t('tasks.create.workItemType')}
              <select
                className="workbench-input h-10 w-full min-w-0 px-3"
                data-testid="create-issue-work-item-type"
                disabled={!hasCreatableWorkItemType}
                name="workItemTypeId"
                onChange={(event) => setSelectedWorkItemTypeId(event.target.value)}
                value={effectiveWorkItemTypeId}
              >
                {workItemTypes.map((type) => (
                  <option disabled={type.status === 'archived'} key={type.id} value={type.id}>
                    {type.name}{type.status === 'archived' ? ` (${t('tasks.create.archived')})` : ''}
                  </option>
                ))}
              </select>
              {selectedWorkItemType?.description ? (
                <span className="text-xs font-medium text-[var(--workbench-muted)]">
                  {selectedWorkItemType.description}
                </span>
              ) : null}
              {!hasCreatableWorkItemType ? (
                <span className="text-xs font-semibold text-fg-amber-700">
                  {t('tasks.create.noActiveWorkItemTypes')}
                </span>
              ) : null}
            </label>
          ) : null}
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('issues.create.project')}
            <select
              className="workbench-input h-10 w-full min-w-0 px-3"
              name="assignedProjectId"
              onChange={(event) => setSelectedProjectId(event.target.value)}
              value={selectedProjectId}
            >
              {canCreateUnassignedIssue ? (
                <option value="">{t('issues.project.unassigned')}</option>
              ) : null}
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('issues.create.assignee')}
            <select
              className="workbench-input h-10 w-full min-w-0 px-3"
              defaultValue={initialAssigneeUserId}
              name="assigneeUserId"
              required
            >
              <option disabled hidden value="">
                {t('tasks.create.assigneeSelectPlaceholder')}
              </option>
              {assigneeOptions.map((member) => (
                <option key={member.id} value={member.id}>
                  {formatProjectMemberOption(member)}
                </option>
              ))}
            </select>
            {/* The assignee is required, so a failed read of the candidates says so and offers the read again. */}
            {assigneeLoadErrorMessage ? (
              <span className="flex flex-wrap items-center gap-2 font-normal text-fg-red-700" data-testid="create-issue-assignees-error" role="alert">
                {assigneeLoadErrorMessage}
                {onRetryAssignees ? (
                  <button
                    className="workbench-button-secondary min-h-[36px] px-3"
                    data-testid="create-issue-assignees-retry"
                    onClick={onRetryAssignees}
                    type="button"
                  >
                    {t('issues.error.retry')}
                  </button>
                ) : null}
              </span>
            ) : null}
          </label>
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('issues.create.startDate')}
            <input className="workbench-input h-10 w-full min-w-0 px-3" defaultValue={initialStartDate ?? duplicateDraftStartDate} name="startDate" type="date" />
          </label>
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('tasks.column.dueDate')}
            <input className="workbench-input h-10 w-full min-w-0 px-3" defaultValue={initialDueDate ?? duplicateDraft?.dueDate ?? today} name="dueDate" type="date" />
          </label>
          {scheduleError ? (
            <div className="flex flex-wrap items-center gap-2 min-[1180px]:col-span-2">
              <p className="text-sm font-bold text-fg-red-600" data-testid="create-issue-schedule-error" role="alert">{t(scheduleError)}</p>
              {scheduleError === 'issues.create.calendarUnavailable' ? (
                // The calendar is read again in place, so the values typed into the form stay.
                <button
                  className="workbench-button-secondary h-8 px-3 text-sm"
                  data-testid="create-issue-calendar-retry"
                  onClick={() => {
                    setScheduleError(undefined)
                    void destinationCalendar.mutate()
                  }}
                  type="button"
                >
                  {t('issues.create.calendarRetry')}
                </button>
              ) : null}
            </div>
          ) : null}
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('tasks.column.status')}
            <select
              className="workbench-input h-10 w-full min-w-0 px-3"
              defaultValue={initialWorkflowStatusId}
              key={effectiveWorkItemTypeId}
              name="workflowStatusId"
            >
              {workflowStatuses.map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            {t('tasks.column.priority')}
            <select className="workbench-input h-10 w-full min-w-0 px-3" defaultValue={duplicateDraft?.priority ?? 'medium'} name="priority">
              {issuePriorities.map((priority) => (
                <option key={priority} value={priority}>
                  {t(`tasks.priority.${priority}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="grid min-w-0 gap-2 text-sm font-semibold text-[var(--workbench-text)]">
          {t('issues.create.description')}
          <textarea
            className="workbench-input min-h-20 w-full min-w-0 px-3 py-2"
            defaultValue={restoredSessionDraft?.description ?? duplicateDraft?.description}
            name="description"
            placeholder={t('issues.create.descriptionPlaceholder')}
          />
        </label>
        {hasCustomFields ? (
          <div className="workbench-panel-muted p-4">
            <WorkItemFieldsEditor
              definitions={customFieldDefinitions}
              errors={fieldErrors}
              locale={locale}
              personOptions={personOptions}
              projectId={selectedProjectId || undefined}
              values={defaultCustomFieldValues}
            />
          </div>
        ) : null}
        <WorkItemAcceptanceCriteriaEditor
          criteria={undefined}
          draftState={{
            draft: acceptanceCriteriaDraft,
            // Canceling an edit restores the criteria the draft started with.
            setDraft: (update) => setAcceptanceCriteriaDraft((current) =>
              keepInheritedAcceptanceCriteria(typeof update === 'function' ? update(current) : update, draftCriteria)),
          }}
          formId={formId}
          locale={locale}
        />
        {duplicatedContributors.length > 0 ? (
          <label className="flex min-w-0 items-center gap-2 text-sm font-semibold text-[var(--workbench-text)]">
            <input
              checked={carriesContributors}
              data-testid="create-issue-duplicate-contributors"
              onChange={(event) => setCarriesContributors(event.target.checked)}
              type="checkbox"
            />
            {t('issues.duplicate.contributors').replace(
              '{count}',
              String(duplicatedContributors.length),
            )}
          </label>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <button className="workbench-button-primary h-10 px-4 disabled:cursor-not-allowed disabled:border-slate-300 disabled:bg-slate-300" disabled={!hasCreatableWorkItemType || submitPaused} type="submit">
            {t('issues.create.submit')}
          </button>
          <button className="workbench-button-secondary h-10 px-4" onClick={onCancel} type="button">
            {t('tasks.create.cancel')}
          </button>
          {errorMessage ? <p className="text-sm font-bold text-fg-red-600">{errorMessage}</p> : null}
        </div>
        </fieldset>
      </form>
    </section>
  )
}

/** Schedule the start and due dates of the form ask for: a date range, none, or a reason to fix them. */
type CreateRangeSchedule =
  | {
      /** Both dates are usable and the new Work Item covers them. */
      kind: 'range'
      /** Date range sent with the new Work Item. */
      schedule: DateRangeSchedule
    }
  | {
      /** No start date, so the schedule is left as the form builds it. */
      kind: 'none'
    }
  | {
      /** The dates cannot be used. */
      kind: 'error'
      /** Message that says why. */
      message: MessageKey
    }

/** Date-range schedule the form sends when a start date is given. */
type DateRangeSchedule = Extract<CreateTeamIssueInput['schedule'], { mode: 'date-range' }>

/**
 * Tells whether a form change came from the title or description field, the only text a draft keeps.
 *
 * @param target - Element the change event came from.
 * @returns True for the title input or the description textarea.
 */
function isTypedTextField(target: EventTarget): boolean {
  return (target instanceof HTMLInputElement && target.name === 'title') ||
    (target instanceof HTMLTextAreaElement && target.name === 'description')
}

/**
 * Tells whether the create form holds a title or description the member typed.
 *
 * @param formData - Current values of the create form, when the form is found.
 * @returns Whether the title or description has text beyond spaces.
 */
function hasTypedCreateText(formData: FormData | undefined): boolean {
  const title = formData?.get('title')
  const description = formData?.get('description')
  return (typeof title === 'string' && title.trim() !== '') ||
    (typeof description === 'string' && description.trim() !== '')
}

/**
 * Reads the start date of the form. With one, the new Work Item covers the start through the due
 * date, counted in working days of the calendar it keeps; without one it keeps a deadline.
 *
 * @param startDate - Start date entered, or an empty string.
 * @param dueDate - Due date entered, or an empty string.
 * @param calendarPolicy - Working calendar the new Work Item keeps, when known.
 * @returns The date range, nothing to change, or why the dates cannot be used.
 */
function readCreateRangeSchedule(
  startDate: string,
  dueDate: string,
  calendarPolicy: WorkItemScheduleCalendarPolicy | undefined,
): CreateRangeSchedule {
  if (!startDate) return { kind: 'none' }
  if (!dueDate || dueDate < startDate) return { kind: 'error', message: 'issues.create.startAfterDue' }
  const policy = calendarPolicy ? structuredClone(calendarPolicy) : createDefaultTaskScheduleCalendarPolicy()
  const durationDays = countCreateRangeWorkingDays(startDate, dueDate, policy)
  if (durationDays === undefined) return { kind: 'error', message: 'issues.create.rangeOutOfBounds' }
  if (durationDays === 0) return { kind: 'error', message: 'issues.create.noWorkingDay' }
  return { kind: 'range', schedule: { calendarPolicy: policy, durationDays, endDate: dueDate, mode: 'date-range', startDate } }
}

/**
 * Keeps what a copy takes from its source when the member gave it other dates: the source's
 * planned effort, and a milestone stays a milestone on the new date unless a start date was entered.
 *
 * @param entered - Schedule built from the dates entered on the form.
 * @param source - Schedule of the Work Item being copied.
 * @returns The entered schedule with the source's milestone mode and planned effort carried over.
 */
function keepDuplicatedScheduleFields(entered: WorkItemSchedule, source: WorkItemSchedule): WorkItemSchedule {
  const effort = source.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: source.plannedEffortMinutes }
  if (source.mode === 'milestone' && entered.mode === 'due-date') {
    return {
      calendarPolicy: entered.calendarPolicy,
      durationDays: 0,
      endDate: entered.dueDate,
      mode: 'milestone',
      startDate: entered.dueDate,
      ...effort,
    }
  }
  return { ...entered, ...effort }
}

/**
 * Counts the working days of the entered range, turning the counter's range checks (a year
 * before 1000, or a range longer than the counter allows) into a missing count.
 *
 * @param startDate - Start date entered.
 * @param dueDate - Due date entered.
 * @param policy - Working calendar the new Work Item keeps.
 * @returns The working-day count, or undefined when the dates are out of the counter's range.
 */
function countCreateRangeWorkingDays(
  startDate: string,
  dueDate: string,
  policy: WorkItemScheduleCalendarPolicy,
): number | undefined {
  try {
    return countTaskSchedulePolicyWorkingDays(startDate, dueDate, policy)
  } catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
}

/**
 * Chooses the Project the create panel starts with.
 *
 * @param projects - Projects the member may create into.
 * @param canCreateUnassignedIssue - Whether a Team-owned Work Item is allowed.
 * @param duplicatedProjectId - Project of the duplicated Work Item, when there is one.
 * @returns The initial Project ID, or an empty string for a Team-owned Work Item.
 */
function resolveInitialProjectId(
  projects: ProjectDirectoryTeam['projects'],
  canCreateUnassignedIssue: boolean,
  duplicatedProjectId: string | undefined,
) {
  if (duplicatedProjectId && projects.some((project) => project.id === duplicatedProjectId)) {
    return duplicatedProjectId
  }
  return canCreateUnassignedIssue ? '' : projects[0]?.id ?? ''
}
