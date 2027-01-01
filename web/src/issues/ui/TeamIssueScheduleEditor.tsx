import { useState } from 'react'
import type { WorkItemSchedule, WorkItemScheduleChangePreview } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import { areTaskSchedulesEqual, resolveTaskScheduleEndDate, resolveTaskScheduleStartDate } from '../../tasks/model/taskSchedule'
import { isSchedulePreviewStaleError } from '../../tasks/mutations/createWorkItemListScheduleMutations'
import { TaskSchedulePreviewMetadata } from '../../tasks/ui/TaskSchedulePreviewMetadata'
import { TeamIssuesApiError } from '../api/errors'
import { describeTeamIssueSchedule } from '../model/teamIssueDisplay'
import { createEditedTeamIssueSchedule, readTeamIssueScheduleMode } from '../model/teamIssueScheduleEdit'

/** Props of a Work Item's schedule editor. */
export type TeamIssueScheduleEditorProps = {
  /** Schedule the Work Item has now; the editor starts from it. */
  schedule: WorkItemSchedule
  /** Whether the editor's inputs and confirmation are unavailable, as while another save is sent. */
  disabled: boolean
  /** Asks the server what the new schedule changes, including the Work Items it pushes. */
  onPreview: (schedule: WorkItemSchedule) => Promise<WorkItemScheduleChangePreview>
  /** Applies a reviewed schedule with every change its preview showed. */
  onConfirm: (schedule: WorkItemSchedule, preview: WorkItemScheduleChangePreview) => Promise<void>
  /** Translator for labels. */
  t: (key: MessageKey) => string
}

/** A schedule change under review, from the preview request to its confirmation. */
type ScheduleReview = {
  /** Schedule asked for. */
  schedule: WorkItemSchedule
  /** Server preview, once read. */
  preview?: WorkItemScheduleChangePreview
  /** Where the review stands. */
  status: 'loading' | 'ready' | 'saving' | 'failed'
  /** Message of a failed preview or confirmation. */
  error?: MessageKey
}

/**
 * Edits a Work Item's schedule mode and dates: clears its dates, or makes it a deadline, a date
 * range, or a milestone. As on the plan, the change is first previewed, with the dependent Work
 * Items it pushes, and applies only once confirmed. The planned effort keeps its own editor and
 * is not changed here. Remount it with a key per Work Item revision so it starts from the saved
 * schedule.
 *
 * @param props - Schedule, availability, preview and confirmation, and translator.
 * @returns The schedule editor.
 */
export function TeamIssueScheduleEditor({ disabled, onConfirm, onPreview, schedule, t }: TeamIssueScheduleEditorProps) {
  const [mode, setMode] = useState<WorkItemSchedule['mode']>(schedule.mode)
  const [invalid, setInvalid] = useState(false)
  const [review, setReview] = useState<ScheduleReview>()
  const startDate = resolveTaskScheduleStartDate(schedule) ?? ''
  const endDate = resolveTaskScheduleEndDate(schedule) ?? ''

  /**
   * Reads the preview of a requested schedule; a result for a review since closed is dropped.
   *
   * @param next - Schedule asked for.
   */
  const requestPreview = (next: WorkItemSchedule) => {
    setReview({ schedule: next, status: 'loading' })
    onPreview(next).then(
      (preview) => setReview((current) => current?.schedule === next ? { schedule: next, preview, status: 'ready' } : current),
      (error: unknown) => setReview((current) => current?.schedule === next
        ? { schedule: next, status: 'failed', error: describeScheduleChangeError(error) }
        : current),
    )
  }

  /** Applies the reviewed schedule; a success remounts the editor on the new revision. */
  const confirm = () => {
    if (review?.status !== 'ready' || !review.preview) return
    const { preview, schedule: next } = review
    setReview({ ...review, status: 'saving' })
    onConfirm(next, preview).catch((error: unknown) => setReview((current) => current?.schedule === next
      ? { schedule: next, status: 'failed', error: describeScheduleChangeError(error) }
      : current))
  }

  const direct = review?.preview?.impacts.find((impact) => impact.kind === 'direct')
  const blocked = (review?.preview?.conflicts.length ?? 0) > 0

  return (
    <div className="grid grid-cols-1 gap-3">
      <form
        aria-label={t('tasks.schedule.title')}
        className="grid grid-cols-1 gap-3"
        data-testid="team-issue-schedule-editor"
        onSubmit={(event) => {
          event.preventDefault()
          const formData = new FormData(event.currentTarget)
          const next = createEditedTeamIssueSchedule({
            mode,
            startDate: String(formData.get('scheduleStartDate') ?? ''),
            endDate: String(formData.get('scheduleEndDate') ?? ''),
          }, schedule)
          setInvalid(!next)
          if (!next || areTaskSchedulesEqual(schedule, next)) return
          requestPreview(next)
        }}
      >
        {/* While a change is reviewed the inputs keep what was asked, so the preview matches them. */}
        <fieldset className="contents" disabled={disabled || review !== undefined}>
          <label className="grid min-w-0 gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
            {t('tasks.schedule.mode')}
            <select
              className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
              name="scheduleMode"
              onChange={(event) => {
                setMode(readTeamIssueScheduleMode(event.currentTarget.value))
                setInvalid(false)
              }}
              value={mode}
            >
              <option value="unscheduled">{t('tasks.schedule.unscheduled')}</option>
              <option value="due-date">{t('tasks.schedule.dueDate')}</option>
              <option value="date-range">{t('tasks.schedule.dateRange')}</option>
              <option value="milestone">{t('tasks.schedule.milestone')}</option>
            </select>
          </label>
          {mode === 'date-range' || mode === 'milestone' ? (
            <ScheduleDateInput
              defaultValue={startDate}
              label={mode === 'milestone' ? t('tasks.schedule.milestoneDate') : t('tasks.schedule.startDate')}
              name="scheduleStartDate"
            />
          ) : null}
          {mode === 'date-range' || mode === 'due-date' ? (
            <ScheduleDateInput
              defaultValue={endDate}
              label={mode === 'due-date' ? t('tasks.schedule.dueDate') : t('tasks.schedule.endDate')}
              name="scheduleEndDate"
            />
          ) : null}
          {invalid ? (
            <p className="text-sm font-semibold text-fg-red-700" role="alert">{t('tasks.schedule.invalid')}</p>
          ) : null}
          <button className="workbench-button-secondary min-h-[44px] px-3" type="submit">
            {t('tasks.schedule.reviewChange')}
          </button>
        </fieldset>
      </form>
      {review ? (
        <section
          aria-label={t('tasks.schedule.reviewChange')}
          className="grid gap-2 rounded-lg border border-[var(--workbench-primary-border)] bg-[var(--workbench-primary-surface)] px-3 py-3 text-sm"
          data-testid="team-issue-schedule-preview"
        >
          <div aria-live="polite" role="status">
            {review.status === 'loading' ? <p>{t('issues.schedule.previewLoading')}</p> : null}
            {review.status === 'saving' ? <p>{t('issues.schedule.saving')}</p> : null}
            {review.error ? <p className="font-semibold text-fg-red-700">{t(review.error)}</p> : null}
          </div>
          {direct ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="font-semibold">{t('tasks.schedule.before')}</dt>
              <dd data-testid="team-issue-schedule-before">{describeTeamIssueSchedule(direct.before, t)}</dd>
              <dt className="font-semibold">{t('tasks.schedule.after')}</dt>
              <dd data-testid="team-issue-schedule-after">{describeTeamIssueSchedule(direct.after, t)}</dd>
            </dl>
          ) : null}
          {review.preview ? <TaskSchedulePreviewMetadata preview={review.preview} t={t} /> : null}
          {blocked ? <p className="font-semibold text-fg-red-700">{t('tasks.schedule.confirmBlocked')}</p> : null}
          <div className="flex flex-wrap gap-2">
            <button
              className="workbench-button-primary min-h-[44px] px-4 font-semibold"
              data-testid="team-issue-schedule-confirm"
              disabled={disabled || blocked || review.status !== 'ready'}
              onClick={confirm}
              type="button"
            >
              {t('issues.schedule.confirm')}
            </button>
            <button
              className="workbench-button-secondary min-h-[44px] px-4 font-semibold"
              data-testid="team-issue-schedule-cancel"
              disabled={review.status === 'saving'}
              onClick={() => setReview(undefined)}
              type="button"
            >
              {t('issues.schedule.cancel')}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  )
}

/**
 * Names why a schedule preview or confirmation failed.
 *
 * @param error - Failure of the request.
 * @returns Message for a changed schedule or dependency, a refusal, or any other failure.
 */
function describeScheduleChangeError(error: unknown): MessageKey {
  if (isSchedulePreviewStaleError(error)) return 'tasks.schedule.previewStale'
  if (error instanceof TeamIssuesApiError && error.status === 403) return 'tasks.action.permission'
  return 'tasks.action.updateError'
}

/** Props of one required date input of the schedule editor. */
type ScheduleDateInputProps = {
  /** Date shown first, as `YYYY-MM-DD`, or empty. */
  defaultValue: string
  /** Visible label. */
  label: string
  /** Form field name. */
  name: string
}

/**
 * Renders one required date input of the schedule editor.
 *
 * @param props - Starting value, label, and field name.
 * @returns A labeled date input.
 */
function ScheduleDateInput({ defaultValue, label, name }: ScheduleDateInputProps) {
  return (
    <label className="grid min-w-0 gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
      {label}
      <input
        className="workbench-input h-9 w-full min-w-0 px-3 disabled:bg-[var(--workbench-surface-muted)] disabled:text-[var(--workbench-muted)]"
        defaultValue={defaultValue}
        name={name}
        required
        type="date"
      />
    </label>
  )
}
