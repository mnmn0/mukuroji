import {
  PROJECT_RETROSPECTIVE_DISPOSITIONS,
  PROJECT_RETROSPECTIVE_EVIDENCE_MAX,
  PROJECT_RETROSPECTIVE_LESSON_TEXT_MAX_LENGTH,
  PROJECT_RETROSPECTIVE_LESSONS_MAX,
  PROJECT_RETROSPECTIVE_SUMMARY_MAX_LENGTH,
  type ProjectRetrospective,
  type ProjectRetrospectiveDisposition,
  type ProjectRetrospectiveEvidence,
  type ProjectRetrospectiveLessonKind,
} from '@mukuroji/contracts'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { MessageKey } from '../../shared/i18n/i18n'
import type { RetrospectiveForm, RetrospectiveFormLesson } from '../model/projectRetrospectiveForm'

const inputClassName =
  'min-h-11 rounded-md border border-tone-d3d8df bg-surface px-3 text-sm font-medium text-fg-1c1d1f outline-none transition focus:border-tone-2563eb focus:ring-4 focus:ring-tone-2563eb/10 disabled:bg-[var(--workbench-surface-muted)]'
const textAreaClassName =
  'min-h-20 rounded-md border border-tone-d3d8df bg-surface px-3 py-2 text-sm font-medium text-fg-1c1d1f outline-none transition focus:border-tone-2563eb focus:ring-4 focus:ring-tone-2563eb/10 disabled:bg-[var(--workbench-surface-muted)]'
const labelClassName = 'grid gap-1.5 text-sm font-semibold text-fg-505967'

/** A Project record offered as a lesson's evidence. */
export type ProjectClosureEvidenceOption = ProjectRetrospectiveEvidence

/** A Project an unfinished Work Item can move to. */
export type ProjectClosureDestinationOption = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
}

/** Status shown under the actions after a save or a close. */
export type ProjectClosureMessage = {
  /** Whether the message reports a success or a failure. */
  kind: 'success' | 'error'
  /** Message text. */
  text: string
  /** Action offered with the message: loading the latest revision after a conflict. */
  action?: 'load-latest'
}

/** Props of the Project closure and retrospective screen. */
export type ProjectClosureViewProps = {
  /** Project name shown in the heading. */
  projectName: string
  /** Whether the Project is already closed. */
  isClosed: boolean
  /** Whether the viewer may edit the retrospective and close the Project. */
  canEdit: boolean
  /** Saved status of the retrospective: none, draft, or confirmed with who and when. */
  savedStatus: { kind: 'none' } | { kind: 'draft' } | { kind: 'confirmed'; by: string; at: string }
  /** Current form. */
  form: RetrospectiveForm
  /** Comma-separated charter tags. */
  tags: string
  /** Whether the form or the tags differ from what is saved. */
  isDirty: boolean
  /** Whether a save or a close is running. */
  isBusy: boolean
  /** Whether a moved Work Item still lacks a destination. */
  hasMissingDestination: boolean
  /**
   * Whether the form holds more unfinished rows than a save accepts, after rows of a later revision
   * were added; saving waits until the screen is opened again.
   */
  hasTooManyUnfinished: boolean
  /** Whether a lesson cites records but has no text, so saving would drop its evidence. */
  hasIncompleteLesson: boolean
  /** Whether a row hidden while the Work Items cannot be read holds a decision not saved yet. */
  hasHiddenDecision?: boolean
  /** Drops the decisions on rows hidden while the Work Items cannot be read. */
  onDiscardHiddenDecisions?: () => void
  /** Records a lesson can cite. */
  evidenceOptions: readonly ProjectClosureEvidenceOption[]
  /** Projects an unfinished Work Item can move to. */
  destinationOptions: readonly ProjectClosureDestinationOption[]
  /** Whether the risk or decision log failed to load, so evidence and drafts are incomplete. */
  recordsUnavailable: boolean
  /** Whether both logs have loaded, so drafting from records sees every record. */
  recordsLoaded: boolean
  /** Unfinished Work Items left out because a retrospective holds at most 100 rows. */
  unlistedUnfinishedCount: number
  /** Whether the Project's current Work Items could not be read, so only saved rows are listed. */
  workItemsUnavailable: boolean
  /**
   * Rows whose decision cannot be changed now: saved rows whose Work Item no longer belongs to the
   * Project (the server refuses a change to them), and every row while the Work Items are unread.
   */
  lockedUnfinishedIds: ReadonlySet<string>
  /** Whether the last read of the Work Items failed while an earlier list is still shown. */
  workItemsStale: boolean
  /** Loads the records and Work Items again. */
  onReloadRecords: () => void
  /** Result of the last action. */
  message?: ProjectClosureMessage
  /** Path back to the Project overview. */
  overviewHref: string
  /** Translator. */
  t: (key: MessageKey) => string
  /** Replaces the form. */
  onFormChange: (form: RetrospectiveForm) => void
  /** Replaces the tags. */
  onTagsChange: (tags: string) => void
  /** Appends lessons drafted from the records. */
  onDraftFromRecords: () => void
  /** Adds an empty lesson. */
  onAddLesson: (kind: ProjectRetrospectiveLessonKind) => void
  /** Saves the retrospective, confirming it or keeping it a draft. */
  onSave: (confirmed: boolean) => void
  /** Closes the Project; the view calls it only after the viewer confirmed. */
  onClose: () => void
  /** Loads the latest retrospective and charter after a conflict. */
  onLoadLatest: () => void
  /**
   * Retrospective as stored by the latest read after a conflict, shown next to the form so the
   * manager compares it before saving; `null` when nobody saved one, `undefined` when not loaded.
   */
  latestRetrospective?: ProjectRetrospective | null
  /** Comma-separated charter tags of that latest read. */
  latestTags?: string
}

/** Lesson groups in display order. */
const LESSON_GROUPS: readonly { kind: ProjectRetrospectiveLessonKind; titleKey: MessageKey }[] = [
  { kind: 'change', titleKey: 'projects.closure.lessons.change' },
  { kind: 'keep', titleKey: 'projects.closure.lessons.keep' },
]

/** Message key of each disposition. */
const DISPOSITION_KEYS: Record<ProjectRetrospectiveDisposition, MessageKey> = {
  'left-open': 'projects.closure.unfinished.leftOpen',
  moved: 'projects.closure.unfinished.moved',
  cancelled: 'projects.closure.unfinished.cancelled',
}

/** Message key of each evidence kind. */
const EVIDENCE_KIND_KEYS: Record<ProjectRetrospectiveEvidence['kind'], MessageKey> = {
  decision: 'projects.closure.evidence.decision',
  raid: 'projects.closure.evidence.raid',
  'work-item': 'projects.closure.evidence.workItem',
}

/**
 * Renders the screen between running and closed: lessons checked against the Project's records,
 * a summary and tags for later readers, and where each unfinished Work Item goes.
 *
 * @param props - Form state, options, and actions.
 * @returns The closure screen.
 */
export function ProjectClosureView(props: ProjectClosureViewProps) {
  const { form, t, canEdit, isBusy, isClosed } = props
  const disabled = !canEdit || isBusy
  // Closing asks once more before the Project stops taking new Work Items.
  const [isConfirmingClose, setIsConfirmingClose] = useState(false)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const closeCancelRef = useRef<HTMLButtonElement>(null)
  // The confirmation takes the focus when it opens, so a keyboard or screen reader user meets it.
  useEffect(() => {
    if (isConfirmingClose) closeCancelRef.current?.focus()
  }, [isConfirmingClose])
  /**
   * Replaces or removes one lesson of the form.
   *
   * @param key - Key of the lesson to change.
   * @param change - Returns the changed lesson, or null to remove it.
   */
  const updateLesson = (key: string, change: (lesson: RetrospectiveFormLesson) => RetrospectiveFormLesson | null) => {
    props.onFormChange({
      ...form,
      lessons: form.lessons.flatMap((lesson) => {
        if (lesson.key !== key) return [lesson]
        const next = change(lesson)
        return next ? [next] : []
      }),
    })
  }
  const canAddLesson = form.lessons.length < PROJECT_RETROSPECTIVE_LESSONS_MAX

  return (
    <div className="mx-auto grid w-full max-w-4xl gap-4 pb-6" data-testid="project-closure">
      <header className="grid gap-1">
        <Link className="w-fit text-sm font-semibold text-fg-505967 underline-offset-2 hover:underline" to={props.overviewHref}>
          {props.projectName}
        </Link>
        <h1 className="text-xl font-semibold text-fg-1c1d1f">{t('projects.closure.title')}</h1>
        <p className="text-sm font-medium text-fg-505967" data-testid="project-closure-status">
          {props.savedStatus.kind === 'confirmed'
            ? t('projects.closure.status.confirmed').replace('{by}', props.savedStatus.by).replace('{at}', props.savedStatus.at)
            : t(props.savedStatus.kind === 'draft' ? 'projects.closure.status.draft' : 'projects.closure.status.none')}
        </p>
      </header>

      {isClosed ? (
        <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-fg-slate-700" role="status">
          {t('projects.closure.closedNotice')}
        </p>
      ) : null}
      {!canEdit ? (
        <p className="text-sm font-medium text-fg-505967">{t('projects.closure.readOnly')}</p>
      ) : null}

      {props.latestRetrospective !== undefined ? (
        <section
          aria-labelledby="project-closure-latest"
          className="grid gap-2 rounded-md border border-amber-200 bg-amber-50 p-4"
          data-testid="project-closure-latest"
        >
          <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-closure-latest">{t('projects.closure.latest.title')}</h2>
          <p className="text-sm font-medium text-fg-505967">{t('projects.closure.latest.description')}</p>
          <dl className="grid gap-2 text-sm text-fg-1c1d1f">
            <div>
              <dt className="font-semibold">{t('projects.closure.summary')}</dt>
              <dd className="whitespace-pre-wrap break-words" data-testid="project-closure-latest-summary">
                {props.latestRetrospective?.summary || t('projects.closure.evidence.none')}
              </dd>
            </div>
            <div>
              <dt className="font-semibold">{t('projects.closure.lessons')}</dt>
              <dd>
                {(props.latestRetrospective?.lessons.length ?? 0) > 0 ? (
                  <ul className="grid gap-1" data-testid="project-closure-latest-lessons">
                    {props.latestRetrospective?.lessons.map((lesson, index) => (
                      <li className="break-words" key={`${lesson.kind}-${index}`}>
                        {t(lesson.kind === 'change' ? 'projects.closure.lessons.change' : 'projects.closure.lessons.keep')}: {lesson.text}
                        {lesson.evidence.length > 0 ? (
                          <span className="block text-fg-505967">
                            {t('projects.closure.evidence')}: {lesson.evidence.map((ref) => `${t(EVIDENCE_KIND_KEYS[ref.kind])} ${ref.label}`).join('、')}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : t('projects.closure.evidence.none')}
              </dd>
            </div>
            <div>
              <dt className="font-semibold">{t('projects.closure.unfinished').replace('{count}', String(props.latestRetrospective?.unfinishedWorkItems.length ?? 0))}</dt>
              <dd>
                {(props.latestRetrospective?.unfinishedWorkItems.length ?? 0) > 0 ? (
                  <ul className="grid gap-1" data-testid="project-closure-latest-unfinished">
                    {props.latestRetrospective?.unfinishedWorkItems.map((item) => (
                      <li className="break-words" key={item.workItemId}>
                        {item.title}: {t(DISPOSITION_KEYS[item.disposition])}
                        {item.disposition === 'moved' && item.destinationProjectId
                          ? `（${props.destinationOptions.find((option) => option.id === item.destinationProjectId)?.name
                            ?? t('projects.closure.unfinished.destinationUnavailable').replace('{id}', item.destinationProjectId)}）`
                          : null}
                      </li>
                    ))}
                  </ul>
                ) : t('projects.closure.evidence.none')}
              </dd>
            </div>
            <div>
              <dt className="font-semibold">{t('projects.closure.tags')}</dt>
              <dd className="break-words">{props.latestTags || t('projects.closure.evidence.none')}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      <section aria-labelledby="project-closure-lessons" className="grid gap-3 rounded-md border border-tone-d3d8df bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-closure-lessons">{t('projects.closure.lessons')}</h2>
          {canEdit ? (
            <button
              className="workbench-button-secondary min-h-11 px-3 disabled:opacity-50"
              data-testid="project-closure-draft"
              disabled={disabled || !canAddLesson || !props.recordsLoaded}
              type="button"
              onClick={props.onDraftFromRecords}
            >
              {t('projects.closure.draftFromRecords')}
            </button>
          ) : null}
        </div>
        {props.recordsUnavailable ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2" role="alert">
            <p className="text-sm font-semibold text-fg-red-700">{t('projects.closure.recordsUnavailable')}</p>
            <button className="workbench-button-secondary min-h-11 px-3" data-testid="project-closure-records-reload" type="button" onClick={props.onReloadRecords}>
              {t('projects.closure.reload')}
            </button>
          </div>
        ) : null}
        {LESSON_GROUPS.map((group) => {
          const lessons = form.lessons.filter((lesson) => lesson.kind === group.kind)
          return (
            <div className="grid gap-2" data-testid={`project-closure-lessons-${group.kind}`} key={group.kind}>
              <h3 className="text-sm font-semibold text-fg-1c1d1f">{t(group.titleKey)}</h3>
              {lessons.length === 0 ? (
                <p className="text-sm font-medium text-fg-505967">{t('projects.closure.lessons.empty')}</p>
              ) : (
                <ul className="grid gap-2">
                  {lessons.map((lesson) => (
                    <LessonEditor
                      disabled={disabled}
                      evidenceOptions={props.evidenceOptions}
                      key={lesson.key}
                      lesson={lesson}
                      t={t}
                      onChange={(change) => updateLesson(lesson.key, change)}
                    />
                  ))}
                </ul>
              )}
              {canEdit ? (
                <button
                  className="w-fit min-h-11 rounded-md px-2 text-sm font-semibold text-fg-505967 underline-offset-2 hover:underline disabled:opacity-50"
                  data-testid={`project-closure-add-${group.kind}`}
                  disabled={disabled || !canAddLesson}
                  type="button"
                  onClick={() => props.onAddLesson(group.kind)}
                >
                  {t('projects.closure.lessons.add')}
                </button>
              ) : null}
            </div>
          )
        })}
      </section>

      <section aria-labelledby="project-closure-summary" className="grid gap-3 rounded-md border border-tone-d3d8df bg-surface p-4">
        <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-closure-summary">{t('projects.closure.forLaterReaders')}</h2>
        <label className={labelClassName}>
          {t('projects.closure.summary')}
          <textarea
            className={textAreaClassName}
            data-testid="project-closure-summary-input"
            disabled={disabled}
            maxLength={PROJECT_RETROSPECTIVE_SUMMARY_MAX_LENGTH}
            value={form.summary}
            onChange={(event) => props.onFormChange({ ...form, summary: event.target.value })}
          />
        </label>
        <label className={labelClassName}>
          {t('projects.closure.tags')}
          <input
            className={inputClassName}
            data-testid="project-closure-tags"
            disabled={disabled}
            value={props.tags}
            onChange={(event) => props.onTagsChange(event.target.value)}
          />
        </label>
      </section>

      <section aria-labelledby="project-closure-unfinished" className="grid gap-3 rounded-md border border-tone-d3d8df bg-surface p-4">
        <h2 className="text-base font-semibold text-fg-1c1d1f" id="project-closure-unfinished">
          {t('projects.closure.unfinished').replace('{count}', String(form.unfinished.length))}
        </h2>
        {props.workItemsUnavailable ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="project-closure-work-items-unavailable" role="status">
            <p className="text-sm font-medium text-fg-505967">{t('projects.closure.unfinished.unavailable')}</p>
            <button className="workbench-button-secondary min-h-11 px-3" data-testid="project-closure-work-items-reload" type="button" onClick={props.onReloadRecords}>
              {t('projects.closure.reload')}
            </button>
          </div>
        ) : null}
        {props.workItemsStale ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="project-closure-work-items-stale" role="status">
            <p className="text-sm font-medium text-fg-505967">{t('projects.closure.unfinished.stale')}</p>
            <button className="workbench-button-secondary min-h-11 px-3" data-testid="project-closure-work-items-stale-reload" type="button" onClick={props.onReloadRecords}>
              {t('projects.closure.reload')}
            </button>
          </div>
        ) : null}
        {props.unlistedUnfinishedCount > 0 ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-fg-amber-900" data-testid="project-closure-unfinished-overflow" role="status">
            {t('projects.closure.unfinished.overflow').replace('{count}', String(props.unlistedUnfinishedCount))}
          </p>
        ) : null}
        {form.unfinished.length === 0 ? (
          // A list that could not be read is not shown as an empty one.
          props.workItemsUnavailable ? null : (
            <p className="text-sm font-medium text-fg-505967" data-testid="project-closure-unfinished-empty">{t('projects.closure.unfinished.empty')}</p>
          )
        ) : (
          <ul className="grid gap-2">
            {form.unfinished.map((item) => (
              <li
                className="grid grid-cols-[minmax(0,1fr)_12rem_12rem] items-center gap-2 rounded-md border border-tone-d3d8df p-2 max-[980px]:grid-cols-1"
                data-testid="project-closure-unfinished-item"
                key={item.workItemId}
              >
                <span className="grid min-w-0 gap-1">
                  <span className="break-words text-sm font-semibold text-fg-1c1d1f">{item.title}</span>
                  {/* While the Work Items are unread, the notice above already says why. */}
                  {props.lockedUnfinishedIds.has(item.workItemId) && !props.workItemsUnavailable ? (
                    <span className="text-xs font-medium text-fg-505967" data-testid="project-closure-unfinished-locked">
                      {t('projects.closure.unfinished.locked')}
                    </span>
                  ) : null}
                </span>
                <select
                  aria-label={t('projects.closure.unfinished.disposition').replace('{title}', item.title)}
                  className={inputClassName}
                  disabled={disabled || props.lockedUnfinishedIds.has(item.workItemId)}
                  value={item.disposition}
                  onChange={(event) => {
                    const disposition = readDisposition(event.target.value)
                    props.onFormChange({
                      ...form,
                      unfinished: form.unfinished.map((candidate) => candidate.workItemId === item.workItemId
                        ? { ...candidate, disposition, destinationProjectId: disposition === 'moved' ? candidate.destinationProjectId : '' }
                        : candidate),
                    })
                  }}
                >
                  {PROJECT_RETROSPECTIVE_DISPOSITIONS.map((disposition) => (
                    <option key={disposition} value={disposition}>{t(DISPOSITION_KEYS[disposition])}</option>
                  ))}
                </select>
                {item.disposition === 'moved' ? (
                  <select
                    aria-label={t('projects.closure.unfinished.destination').replace('{title}', item.title)}
                    className={inputClassName}
                    disabled={disabled || props.lockedUnfinishedIds.has(item.workItemId)}
                    value={item.destinationProjectId}
                    onChange={(event) => props.onFormChange({
                      ...form,
                      unfinished: form.unfinished.map((candidate) => candidate.workItemId === item.workItemId
                        ? { ...candidate, destinationProjectId: event.target.value }
                        : candidate),
                    })}
                  >
                    <option value="">{t('projects.closure.unfinished.chooseDestination')}</option>
                    {props.destinationOptions.map((option) => (
                      <option key={option.id} value={option.id}>{option.name}</option>
                    ))}
                    {item.destinationProjectId !== '' && !props.destinationOptions.some((option) => option.id === item.destinationProjectId) ? (
                      // A saved destination that is archived or not readable now stays visible, but cannot be picked anew.
                      <option disabled value={item.destinationProjectId}>
                        {t('projects.closure.unfinished.destinationUnavailable').replace('{id}', item.destinationProjectId)}
                      </option>
                    ) : null}
                  </select>
                ) : <span aria-hidden="true" />}
              </li>
            ))}
          </ul>
        )}
      </section>

      {props.message ? (
        <p
          className={props.message.kind === 'error'
            ? 'rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700'
            : 'rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-fg-slate-700'}
          data-testid="project-closure-message"
          role={props.message.kind === 'error' ? 'alert' : 'status'}
        >
          {props.message.text}
          {props.message.action === 'load-latest' && canEdit ? (
            <button
              className="workbench-button-secondary mt-2 block min-h-11 px-4 disabled:opacity-50"
              data-testid="project-closure-load-latest"
              disabled={isBusy}
              type="button"
              onClick={props.onLoadLatest}
            >
              {t('projects.closure.loadLatest')}
            </button>
          ) : null}
        </p>
      ) : null}

      {canEdit ? (
        <div
          className="sticky bottom-0 z-10 grid gap-2 border-t border-tone-d3d8df bg-[var(--workbench-canvas)] py-3 min-[981px]:static min-[981px]:border-0 min-[981px]:bg-transparent"
          data-testid="project-closure-actions"
        >
          {props.hasMissingDestination ? (
            <p className="text-sm font-semibold text-fg-red-700">{t('projects.closure.unfinished.missingDestination')}</p>
          ) : null}
          {props.hasTooManyUnfinished ? (
            <p className="text-sm font-semibold text-fg-red-700" data-testid="project-closure-too-many-unfinished" role="alert">
              {t('projects.closure.unfinished.tooMany')}
            </p>
          ) : null}
          {!isClosed && props.hasHiddenDecision ? (
            <div className="grid gap-2" data-testid="project-closure-hidden-decision">
              <p className="text-sm font-semibold text-fg-red-700">{t('projects.closure.unfinished.hiddenDecision')}</p>
              <button
                className="workbench-button-secondary min-h-11 w-fit px-4 disabled:opacity-50"
                data-testid="project-closure-discard-hidden"
                disabled={disabled}
                type="button"
                onClick={props.onDiscardHiddenDecisions}
              >
                {t('projects.closure.unfinished.discardHidden')}
              </button>
            </div>
          ) : null}
          {props.hasIncompleteLesson ? (
            <p className="text-sm font-semibold text-fg-red-700" data-testid="project-closure-incomplete-lesson">
              {t('projects.closure.lessons.incomplete')}
            </p>
          ) : null}
          {!isClosed && props.isDirty ? (
            <p className="text-sm font-medium text-fg-505967">{t('projects.closure.saveBeforeClose')}</p>
          ) : null}
          {!isClosed && !props.isDirty && props.savedStatus.kind !== 'confirmed' ? (
            <p className="text-sm font-medium text-fg-505967" data-testid="project-closure-unreviewed-note">
              {t('projects.closure.unreviewedNote')}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2 max-[980px]:grid max-[980px]:grid-cols-2">
            <button
              className="workbench-button-secondary min-h-11 px-4 disabled:opacity-50"
              data-testid="project-closure-save-draft"
              disabled={disabled || props.hasMissingDestination || props.hasIncompleteLesson || props.hasTooManyUnfinished}
              type="button"
              onClick={() => props.onSave(false)}
            >
              {t('projects.closure.saveDraft')}
            </button>
            <button
              className="workbench-button-secondary min-h-11 px-4 disabled:opacity-50"
              data-testid="project-closure-confirm"
              disabled={disabled || props.hasMissingDestination || props.hasIncompleteLesson || props.hasTooManyUnfinished}
              type="button"
              onClick={() => props.onSave(true)}
            >
              {t('projects.closure.confirm')}
            </button>
            {!isClosed ? (
              <button
                className="workbench-button-primary min-h-11 px-4 disabled:opacity-50 max-[980px]:col-span-2"
                data-testid="project-closure-close"
                disabled={disabled || props.isDirty}
                ref={closeButtonRef}
                type="button"
                onClick={() => setIsConfirmingClose(true)}
              >
                {t('projects.closure.close')}
              </button>
            ) : null}
          </div>
          {!isClosed && isConfirmingClose ? (
            <div
              aria-labelledby="project-closure-close-title"
              className="grid gap-2 rounded-md border border-amber-200 bg-amber-50 p-3"
              data-testid="project-closure-close-confirmation"
              role="alertdialog"
            >
              <p className="text-sm font-semibold text-fg-amber-800" id="project-closure-close-title">
                {t('projects.closure.closeTitle')}
              </p>
              <p className="text-sm font-medium text-fg-amber-800">{t('projects.closure.closeDescription')}</p>
              <div className="flex flex-wrap gap-2">
                <button
                  className="workbench-button-primary min-h-11 px-4 disabled:opacity-50"
                  data-testid="project-closure-close-confirm"
                  disabled={disabled || props.isDirty}
                  type="button"
                  onClick={() => {
                    setIsConfirmingClose(false)
                    props.onClose()
                  }}
                >
                  {t('projects.closure.closeConfirm')}
                </button>
                <button
                  className="workbench-button-secondary min-h-11 px-4"
                  data-testid="project-closure-close-cancel"
                  ref={closeCancelRef}
                  type="button"
                  onClick={() => {
                    setIsConfirmingClose(false)
                    // The focus goes back to the button that opened the confirmation.
                    closeButtonRef.current?.focus()
                  }}
                >
                  {t('projects.closure.closeCancel')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Props of one lesson editor. */
type LessonEditorProps = {
  /** The lesson. */
  lesson: RetrospectiveFormLesson
  /** Records the lesson can cite. */
  evidenceOptions: readonly ProjectClosureEvidenceOption[]
  /** Whether editing is off. */
  disabled: boolean
  /** Translator. */
  t: (key: MessageKey) => string
  /** Applies a change; returning `null` removes the lesson. */
  onChange: (change: (lesson: RetrospectiveFormLesson) => RetrospectiveFormLesson | null) => void
}

/**
 * Renders one lesson: its text, its cited records, and controls to cite or remove.
 *
 * @param props - Lesson and handlers.
 * @returns The list item.
 */
function LessonEditor({ lesson, evidenceOptions, disabled, t, onChange }: LessonEditorProps) {
  const cited = new Set(lesson.evidence.map((ref) => `${ref.kind}:${ref.id}`))
  const available = evidenceOptions.filter((option) => !cited.has(`${option.kind}:${option.id}`))
  return (
    <li className="grid gap-2 rounded-md border border-tone-d3d8df p-3" data-testid="project-closure-lesson">
      <textarea
        aria-label={t('projects.closure.lessons.text')}
        className={textAreaClassName}
        disabled={disabled}
        maxLength={PROJECT_RETROSPECTIVE_LESSON_TEXT_MAX_LENGTH}
        value={lesson.text}
        onChange={(event) => onChange((current) => ({ ...current, text: event.target.value }))}
      />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-fg-505967">{t('projects.closure.evidence')}</span>
        {lesson.evidence.length === 0 ? (
          <span className="text-xs font-medium text-fg-505967">{t('projects.closure.evidence.none')}</span>
        ) : null}
        {lesson.evidence.map((ref) => (
          <span
            className="inline-flex min-h-8 items-center gap-1 rounded-full border border-tone-d3d8df px-2.5 text-xs font-semibold text-fg-1c1d1f"
            data-testid="project-closure-evidence"
            key={`${ref.kind}:${ref.id}`}
          >
            <span className="text-fg-505967">{t(EVIDENCE_KIND_KEYS[ref.kind])}</span>
            <span className="max-w-[16rem] truncate">{ref.label}</span>
            {!disabled ? (
              <button
                aria-label={t('projects.closure.evidence.remove').replace('{label}', ref.label)}
                className="grid min-h-8 min-w-8 place-items-center rounded-full text-fg-505967 hover:bg-slate-100"
                type="button"
                onClick={() => onChange((current) => ({
                  ...current,
                  evidence: current.evidence.filter((candidate) => candidate.kind !== ref.kind || candidate.id !== ref.id),
                }))}
              >
                ×
              </button>
            ) : null}
          </span>
        ))}
      </div>
      {!disabled ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {available.length > 0 && lesson.evidence.length < PROJECT_RETROSPECTIVE_EVIDENCE_MAX ? (
            <select
              aria-label={t('projects.closure.evidence.add')}
              className={`${inputClassName} max-w-full`}
              value=""
              onChange={(event) => {
                const option = available.find((candidate) => `${candidate.kind}:${candidate.id}` === event.target.value)
                if (option) onChange((current) => ({ ...current, evidence: [...current.evidence, option] }))
              }}
            >
              <option value="">{t('projects.closure.evidence.add')}</option>
              {available.map((option) => (
                <option key={`${option.kind}:${option.id}`} value={`${option.kind}:${option.id}`}>
                  {`${t(EVIDENCE_KIND_KEYS[option.kind])}: ${option.label}`}
                </option>
              ))}
            </select>
          ) : <span />}
          <button
            className="min-h-11 rounded-md px-2 text-sm font-semibold text-fg-red-700 underline-offset-2 hover:underline"
            type="button"
            onClick={() => onChange(() => null)}
          >
            {t('projects.closure.lessons.remove')}
          </button>
        </div>
      ) : null}
    </li>
  )
}

/**
 * Reads a disposition from a select value.
 *
 * @param value - Select value.
 * @returns The disposition; unknown values fall back to left open.
 */
function readDisposition(value: string): ProjectRetrospectiveDisposition {
  return value === 'moved' || value === 'cancelled' ? value : 'left-open'
}
