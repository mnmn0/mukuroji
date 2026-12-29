import { useState } from 'react'
import type { WorkItemSchedule } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import { areTaskSchedulesEqual, resolveTaskScheduleEndDate, resolveTaskScheduleStartDate } from '../../tasks/model/taskSchedule'
import { createEditedTeamIssueSchedule, readTeamIssueScheduleMode } from '../model/teamIssueScheduleEdit'

/** Props of a Work Item's schedule editor. */
export type TeamIssueScheduleEditorProps = {
  /** Schedule the Work Item has now; the editor starts from it. */
  schedule: WorkItemSchedule
  /** Whether the editor's inputs and save are unavailable, as while another save is sent. */
  disabled: boolean
  /** Saves the new schedule; a failure is shown by the page, and the entered values stay. */
  onSave: (schedule: WorkItemSchedule) => Promise<void>
  /** Translator for labels. */
  t: (key: MessageKey) => string
}

/**
 * Edits a Work Item's schedule mode and dates: clears its dates, or makes it a deadline, a date
 * range, or a milestone. The planned effort keeps its own editor and is not changed here.
 * Remount it with a key per Work Item revision so it starts from the saved schedule.
 *
 * @param props - Schedule, availability, save, and translator.
 * @returns The schedule editor.
 */
export function TeamIssueScheduleEditor({ disabled, onSave, schedule, t }: TeamIssueScheduleEditorProps) {
  const [mode, setMode] = useState<WorkItemSchedule['mode']>(schedule.mode)
  const [invalid, setInvalid] = useState(false)
  const startDate = resolveTaskScheduleStartDate(schedule) ?? ''
  const endDate = resolveTaskScheduleEndDate(schedule) ?? ''

  return (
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
        void onSave(next).catch(() => undefined)
      }}
    >
      <fieldset className="contents" disabled={disabled}>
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
          {t('issues.schedule.save')}
        </button>
      </fieldset>
    </form>
  )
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
