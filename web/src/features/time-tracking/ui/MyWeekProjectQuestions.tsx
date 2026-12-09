import {
  WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH,
  WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH,
  type ProjectWeeklyReportForm,
  type WeeklyReportFormField,
  type WeeklyReportProjectAnswers,
} from '@mukuroji/contracts'
import { useId } from 'react'
import {
  readMyWeekAnswerInputs,
  readMyWeekAnswerProblems,
  type MyWeekAnswerDrafts,
  type MyWeekAnswerInput,
} from '../model/myWeekQuestions'
import { joinNames } from './myTimeText'
import { interpolate, type TimeTrackingTranslator } from './timeTrackingText'

/** The questions one Team's Projects ask the member this week. */
export type MyWeekQuestionGroup = {
  /** Team ID. */
  teamId: string
  /** Team name. */
  teamName: string
  /** Form in force for each of the member's Projects in the Team. */
  forms: readonly ProjectWeeklyReportForm[]
  /** Answers of the Team's latest submitted version, shown until the member types. */
  stored: readonly WeeklyReportProjectAnswers[]
  /** Versions the Team holds, which the typed answers are kept against. */
  submissionCount: number
}

/** Props of the Project questions of the week. */
export type MyWeekProjectQuestionsProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** Questions per Team, for Teams whose questions were read. */
  groups: readonly MyWeekQuestionGroup[]
  /** Project names per Team, keyed by Team ID and then Project ID. */
  projectNames: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Answers as typed. */
  drafts: MyWeekAnswerDrafts
  /** Teams whose questions could not be read. */
  failedTeamNames: readonly string[]
  /** Teams whose report waits for an answer to be given or fixed. */
  blockedTeamNames: readonly string[]
  /** Teams whose answers are too many or, with their questions, too large to submit together. */
  oversizedTeamNames: readonly string[]
  /** Teams whose answers wait for their week to start in the Workspace. */
  notStartedTeamNames: readonly string[]
  /** Whether some Team's questions are still being read. */
  isLoading: boolean
  /** Whether the inputs are turned off, such as while the week is being submitted. */
  disabled: boolean
  /** Reads everything again. */
  onRetry: () => void
  /**
   * Replaces the inputs of one Project.
   *
   * @param teamId - Team of the Project.
   * @param projectId - Project ID.
   * @param formVersion - Version of the form the answers were typed for.
   * @param submissionCount - Versions the Team holds, which the answers were typed against.
   * @param inputs - Every input of the Project after the change.
   */
  onChange: (teamId: string, projectId: string, formVersion: number, submissionCount: number, inputs: Readonly<Record<string, MyWeekAnswerInput>>) => void
}

/**
 * Asks the questions the member's Projects set for the weekly report, one block per Project. The
 * answers go with the Team's weekly report when the week is submitted.
 *
 * @param props - Questions, answers, and actions.
 * @returns Questions, or nothing when no Project asks any and every read succeeded.
 */
export function MyWeekProjectQuestions({
  blockedTeamNames,
  disabled,
  drafts,
  failedTeamNames,
  groups,
  isLoading,
  notStartedTeamNames,
  onChange,
  onRetry,
  oversizedTeamNames,
  projectNames,
  t,
}: MyWeekProjectQuestionsProps) {
  const id = useId()
  const asking = groups.filter((group) => group.forms.some((form) => form.fields.length > 0))
  if (isLoading && asking.length === 0) {
    // Until the questions are read the report cannot be submitted, so say why.
    return <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="my-week-project-questions-loading" role="status">{t('timeTracking.myTime.questions.loading')}</p>
  }
  if (asking.length === 0 && failedTeamNames.length === 0) return null
  // A Team name tells Projects apart only when more than one Team asks.
  const namesTeams = asking.length > 1
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="grid min-w-0 gap-3 border-t border-[var(--workbench-border)] pt-3"
      data-testid="my-week-project-questions"
    >
      <div className="grid gap-1">
        <h3 className="text-app-body font-semibold text-[var(--workbench-text)]" id={`${id}-title`}>{t('timeTracking.myTime.questions.title')}</h3>
        <p className="text-app-caption text-[var(--workbench-muted)]">{t('timeTracking.myTime.questions.description')}</p>
      </div>
      {failedTeamNames.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
          <span className="min-w-0 flex-1">{interpolate(t('timeTracking.myTime.questions.loadError'), { teams: joinNames(t, failedTeamNames) })}</span>
          <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">{t('timeTracking.myTime.retry')}</button>
        </div>
      ) : null}
      {asking.flatMap((group) => group.forms.filter((form) => form.fields.length > 0).map((form) => {
        const project = projectNames[group.teamId]?.[form.projectId] ?? t('timeTracking.myTime.questions.unknownProject')
        const inputs = readMyWeekAnswerInputs(group.teamId, form, drafts, group.stored, group.submissionCount)
        const problems = readMyWeekAnswerProblems(form, inputs)
        return (
          <fieldset className="grid min-w-0 gap-3 rounded-lg border border-[var(--workbench-border)] px-4 py-3" key={`${group.teamId}\u0000${form.projectId}`}>
            <legend className="px-1 text-app-meta font-semibold text-[var(--workbench-text)]">
              {namesTeams ? interpolate(t('timeTracking.myTime.questions.projectInTeam'), { project, team: group.teamName }) : project}
            </legend>
            {form.fields.map((field) => (
              <QuestionInput
                disabled={disabled}
                field={field}
                hasProblem={problems[field.fieldId] === 'invalid'}
                idPrefix={`${id}-${group.teamId}-${form.projectId}`}
                key={field.fieldId}
                onChange={(value) => onChange(group.teamId, form.projectId, form.version, group.submissionCount, { ...inputs, [field.fieldId]: value })}
                t={t}
                value={Object.hasOwn(inputs, field.fieldId) ? inputs[field.fieldId] : undefined}
              />
            ))}
          </fieldset>
        )
      }))}
      {isLoading ? <p className="text-app-meta text-[var(--workbench-muted)]" role="status">{t('timeTracking.myTime.questions.loading')}</p> : null}
      {notStartedTeamNames.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" role="status">
          {interpolate(t('timeTracking.myTime.questions.notStarted'), { teams: joinNames(t, notStartedTeamNames) })}
        </p>
      ) : null}
      {oversizedTeamNames.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-warning)]" role="status">
          {interpolate(t('timeTracking.myTime.questions.tooLarge'), { teams: joinNames(t, oversizedTeamNames) })}
        </p>
      ) : null}
      {blockedTeamNames.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-warning)]" role="status">
          {interpolate(t('timeTracking.myTime.questions.blocked'), { teams: joinNames(t, blockedTeamNames) })}
        </p>
      ) : null}
    </section>
  )
}

/** Props of one question's input. */
type QuestionInputProps = {
  /** Translator. */
  t: TimeTrackingTranslator
  /** The question. */
  field: WeeklyReportFormField
  /** What the input holds. */
  value: MyWeekAnswerInput | undefined
  /** Whether the answer does not fit the question. */
  hasProblem: boolean
  /** Whether the input is turned off. */
  disabled: boolean
  /** Prefix of the element IDs, unique to the Project. */
  idPrefix: string
  /**
   * Replaces the answer.
   *
   * @param value - New answer.
   */
  onChange: (value: MyWeekAnswerInput) => void
}

/**
 * One question with the input its kind asks for.
 *
 * @param props - Question, answer, and change handler.
 * @returns Labelled input.
 */
function QuestionInput({ disabled, field, hasProblem, idPrefix, onChange, t, value }: QuestionInputProps) {
  const inputId = `${idPrefix}-${field.fieldId}`
  const labelId = `${inputId}-label`
  const errorId = `${inputId}-error`
  const text = typeof value === 'string' ? value : ''
  const invalidProps = hasProblem ? { 'aria-invalid': true, 'aria-describedby': errorId } : {}
  const inputClass = 'workbench-input min-h-[44px] w-full min-w-0 px-3'
  const choiceClass = 'flex min-h-[44px] items-center gap-2 text-app-meta text-[var(--workbench-text)]'

  /**
   * Renders the input of the question's kind.
   *
   * @returns Input.
   */
  const renderInput = () => {
    switch (field.kind) {
      case 'short-text':
        return (
          <input
            {...invalidProps}
            className={inputClass}
            disabled={disabled}
            id={inputId}
            maxLength={WEEKLY_REPORT_SHORT_TEXT_ANSWER_MAX_LENGTH}
            onChange={(event) => onChange(event.target.value)}
            required={field.required}
            type="text"
            value={text}
          />
        )
      case 'long-text':
        return (
          <textarea
            {...invalidProps}
            className="workbench-input min-h-24 w-full min-w-0 px-3 py-2"
            disabled={disabled}
            id={inputId}
            maxLength={WEEKLY_REPORT_LONG_TEXT_ANSWER_MAX_LENGTH}
            onChange={(event) => onChange(event.target.value)}
            required={field.required}
            value={text}
          />
        )
      case 'number':
        return (
          <input
            {...invalidProps}
            className={inputClass}
            disabled={disabled}
            id={inputId}
            inputMode="decimal"
            onChange={(event) => onChange(event.target.value)}
            required={field.required}
            type="text"
            value={text}
          />
        )
      case 'date':
        return (
          <input
            {...invalidProps}
            className={inputClass}
            disabled={disabled}
            id={inputId}
            onChange={(event) => onChange(event.target.value)}
            required={field.required}
            type="date"
            value={text}
          />
        )
      case 'select':
        return (
          <select
            {...invalidProps}
            className={inputClass}
            disabled={disabled}
            id={inputId}
            onChange={(event) => onChange(event.target.value)}
            required={field.required}
            value={text}
          >
            <option value="">{t('timeTracking.myTime.questions.choose')}</option>
            {(field.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
          </select>
        )
      case 'checkbox': {
        const checked = Array.isArray(value) ? value : []
        return (
          <div {...invalidProps} aria-labelledby={labelId} className="flex flex-wrap gap-x-4" role="group">
            {(field.options ?? []).map((option) => (
              <label className={choiceClass} key={option}>
                <input
                  checked={checked.includes(option)}
                  className="h-4 w-4"
                  disabled={disabled}
                  onChange={(event) => {
                    // Kept in the order the options are listed, whatever order they were ticked in.
                    const next = event.target.checked ? [...checked, option] : checked.filter((item) => item !== option)
                    onChange((field.options ?? []).filter((item) => next.includes(item)))
                  }}
                  type="checkbox"
                />
                <span className="min-w-0 break-words">{option}</span>
              </label>
            ))}
          </div>
        )
      }
      case 'yes-no':
        return (
          <div {...invalidProps} aria-labelledby={labelId} aria-required={field.required} className="flex flex-wrap gap-x-4" role="radiogroup">
            {([true, false] as const).map((answer) => (
              <label className={choiceClass} key={String(answer)}>
                <input
                  checked={value === answer}
                  className="h-4 w-4"
                  disabled={disabled}
                  name={inputId}
                  onChange={() => onChange(answer)}
                  type="radio"
                />
                {t(answer ? 'timeTracking.myTime.questions.yes' : 'timeTracking.myTime.questions.no')}
              </label>
            ))}
            {field.required ? null : (
              // An optional question can be left unanswered again after a choice.
              <label className={choiceClass}>
                <input
                  checked={typeof value !== 'boolean'}
                  className="h-4 w-4"
                  disabled={disabled}
                  name={inputId}
                  onChange={() => onChange('')}
                  type="radio"
                />
                {t('timeTracking.myTime.questions.unanswered')}
              </label>
            )}
          </div>
        )
    }
  }

  // Grouped inputs are named by the group, a single input by its label.
  const isGroup = field.kind === 'checkbox' || field.kind === 'yes-no'
  return (
    <div className="grid min-w-0 gap-1" data-testid="my-week-question">
      {isGroup ? (
        <span className="flex flex-wrap items-center gap-2 text-app-meta font-semibold text-[var(--workbench-text)]" id={labelId}>
          {field.label}
          {field.required ? <RequiredMark t={t} /> : null}
        </span>
      ) : (
        <label className="flex flex-wrap items-center gap-2 text-app-meta font-semibold text-[var(--workbench-text)]" htmlFor={inputId} id={labelId}>
          {field.label}
          {field.required ? <RequiredMark t={t} /> : null}
        </label>
      )}
      {renderInput()}
      {hasProblem ? <p className="text-app-caption text-[var(--workbench-danger)]" id={errorId}>{t('timeTracking.myTime.questions.invalid')}</p> : null}
    </div>
  )
}

/** Props of the required mark. */
type RequiredMarkProps = {
  /** Translator. */
  t: TimeTrackingTranslator
}

/**
 * Marks a question the member must answer.
 *
 * @param props - Translator.
 * @returns Badge.
 */
function RequiredMark({ t }: RequiredMarkProps) {
  return <span className="workbench-badge-warning px-1.5 py-0 text-app-micro">{t('timeTracking.myTime.questions.required')}</span>
}
