import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { type MessageKey } from '../../shared/i18n/i18n'

/** Groups of the right column, in the order the page shows them. */
export type WorkItemPageGroupId = 'assignment' | 'schedule' | 'effort' | 'relations' | 'files' | 'classification'

/** One group of the right column: who, when, how much, and what the Work Item links to. */
export type WorkItemPageGroup = {
  /** Group, which names its heading. */
  id: WorkItemPageGroupId
  /** Fields of the group. */
  content: ReactNode
}

/** Part of the page shown at phone width, where the right column cannot sit beside the body. */
export type WorkItemPageMobileView = 'timeline' | 'criteria' | 'details'

/** Asks the page to show one part at phone width, such as where a failed save needs attention. */
export type WorkItemPageReveal = {
  /** Part to show. */
  view: WorkItemPageMobileView
  /** Object behind the request, such as the save error; a new object asks again. */
  source: object
}

/** Phone-width parts, in the order of their switch. */
const mobileViews: readonly WorkItemPageMobileView[] = ['timeline', 'criteria', 'details']

/** Heading of each right-column group. */
const groupHeadingKeys: Readonly<Record<WorkItemPageGroupId, MessageKey>> = {
  assignment: 'issues.page.group.assignment',
  schedule: 'issues.page.group.schedule',
  effort: 'issues.page.group.effort',
  relations: 'issues.page.group.relations',
  files: 'issues.page.group.files',
  classification: 'issues.page.group.classification',
}

/** Label of each phone-width part. */
const mobileViewKeys: Readonly<Record<WorkItemPageMobileView, MessageKey>> = {
  timeline: 'issues.page.view.timeline',
  criteria: 'issues.page.view.criteria',
  details: 'issues.page.view.details',
}

/** Props of {@link WorkItemPage}. */
export type WorkItemPageProps = {
  /** Acceptance criteria and the completion gate. */
  acceptanceCriteria: ReactNode
  /** Agent handoff and AI assistance, shown above the body at every width. */
  assistance: ReactNode
  /** Title and description editors. */
  body: ReactNode
  /** Hidden form that the editors on both columns submit through. */
  editorForm: ReactNode
  /** Right-column groups. */
  groups: readonly WorkItemPageGroup[]
  /** Page header with the title, state, and actions. */
  header: ReactNode
  /** Parts that need the person now, such as a failed save's editor or a new decision draft. */
  reveals?: readonly WorkItemPageReveal[]
  /** Translates a message key. */
  t: (key: MessageKey) => string
  /** Timeline of comments, activity, decisions, Runs, and time; absent when the type hides it. */
  timeline: ReactNode
}

/**
 * Lays out one Work Item as its own page: the body and timeline on the left, and who, when, and how
 * much on the right. At phone width one part shows at a time, chosen by a switch under the header;
 * the other parts stay mounted so typed input survives the switch.
 *
 * @param props - Page parts.
 * @returns The Work Item page.
 */
export function WorkItemPage({
  acceptanceCriteria,
  assistance,
  body,
  editorForm,
  groups,
  header,
  reveals = [],
  t,
  timeline,
}: WorkItemPageProps) {
  const hasTimeline = timeline !== null && timeline !== undefined && timeline !== false
  const [selectedMobileView, setMobileView] = useState<WorkItemPageMobileView>(hasTimeline ? 'timeline' : 'details')
  const [seenRevealSources, setSeenRevealSources] = useState<readonly object[]>(() =>
    reveals.map((reveal) => reveal.source))
  // Only a request the page has not seen yet moves the view, so an old one never masks a new one.
  const freshReveal = reveals.find((reveal) => !seenRevealSources.includes(reveal.source))
  if (freshReveal) {
    setSeenRevealSources(reveals.map((reveal) => reveal.source))
    if (freshReveal.view !== 'timeline' || hasTimeline) setMobileView(freshReveal.view)
  }
  // A type change can take the timeline away while it is shown; the details stand in for it.
  const mobileView = selectedMobileView === 'timeline' && !hasTimeline ? 'details' : selectedMobileView
  const groupHeadingId = useId()

  /**
   * Hides a part at phone width unless the switch selects it; wide screens show every part.
   *
   * @param view - Part the element belongs to.
   * @returns Class names for the part.
   */
  const mobileVisibility = (view: WorkItemPageMobileView) => mobileView === view ? '' : 'max-lg:hidden'
  // Set while one save's validation pass is being handled, so only its first invalid control counts.
  const isRevealingInvalidControl = useRef(false)

  /**
   * Shows the part holding the first invalid control of a save, so the browser's hidden-field
   * validation does not silently block the save at phone width.
   *
   * @param event - Invalid event captured from a control of the editor form.
   */
  const revealInvalidControl = (event: FormEvent<HTMLElement>) => {
    const control = event.target
    if (isRevealingInvalidControl.current) return
    isRevealingInvalidControl.current = true
    requestAnimationFrame(() => {
      isRevealingInvalidControl.current = false
    })
    if (!isValidatedControl(control) || control.getClientRects().length > 0) return
    const view = readMobileView(control.closest('[data-work-item-page-part]')?.getAttribute('data-work-item-page-part'))
    if (!view) return
    setMobileView(view)
    // Once shown, the control can take focus and explain what to fix.
    requestAnimationFrame(() => {
      control.focus()
      control.reportValidity()
    })
  }

  return (
    <article
      className="min-w-0 px-[clamp(16px,3vw,34px)] py-5"
      data-testid="team-issue-detail-pane"
      onInvalidCapture={revealInvalidControl}
    >
      {editorForm}
      {header}
      <div
        aria-label={t('issues.page.view.label')}
        className="mt-4 flex gap-1 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-1 lg:hidden"
        role="group"
      >
        {mobileViews.filter((view) => view !== 'timeline' || hasTimeline).map((view) => (
          <button
            aria-pressed={mobileView === view}
            data-work-item-page-view={view}
            className="min-h-[44px] flex-1 rounded-md px-3 text-sm font-semibold text-[var(--workbench-muted)] aria-pressed:bg-surface aria-pressed:text-[var(--workbench-text)] aria-pressed:shadow-sm"
            key={view}
            onClick={() => setMobileView(view)}
            type="button"
          >
            {t(mobileViewKeys[view])}
          </button>
        ))}
      </div>
      <div className="mt-5 grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
        <div className="grid min-w-0 gap-5">
          {assistance}
          <div className={`grid min-w-0 gap-4 ${mobileVisibility('details')}`} data-testid="work-item-page-body" data-work-item-page-part="details">
            {body}
          </div>
          <div className={`grid min-w-0 gap-4 ${mobileVisibility('criteria')}`} data-testid="work-item-page-criteria" data-work-item-page-part="criteria">
            {acceptanceCriteria}
          </div>
          {hasTimeline ? (
            <div className={`min-w-0 ${mobileVisibility('timeline')}`} data-testid="work-item-page-timeline" data-work-item-page-part="timeline">
              {timeline}
            </div>
          ) : null}
        </div>
        <aside
          aria-label={t('issues.page.aside')}
          className={`grid min-w-0 gap-5 lg:border-l lg:border-[var(--workbench-border)] lg:pl-6 ${mobileVisibility('details')}`}
          data-testid="work-item-page-aside"
          data-work-item-page-part="details"
        >
          {groups.map((group) => (
            <section
              aria-labelledby={`${groupHeadingId}-${group.id}`}
              className="grid min-w-0 gap-3"
              data-testid={`work-item-page-group-${group.id}`}
              key={group.id}
            >
              <h2
                className="text-xs font-bold tracking-wide text-[var(--workbench-muted)]"
                id={`${groupHeadingId}-${group.id}`}
              >
                {t(groupHeadingKeys[group.id])}
              </h2>
              {group.content}
            </section>
          ))}
        </aside>
      </div>
    </article>
  )
}

/**
 * Reads a phone-width part from a data attribute.
 *
 * @param value - Attribute value.
 * @returns The part, or nothing when the value names none.
 */
function readMobileView(value: string | null | undefined): WorkItemPageMobileView | undefined {
  return mobileViews.find((view) => view === value)
}

/**
 * Tells whether an element takes part in form validation and can report it.
 *
 * @param element - Target of an invalid event.
 * @returns Whether the element is an input, select, or textarea.
 */
function isValidatedControl(element: EventTarget): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  return element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement
}

/** Props of {@link WorkItemPageHeader}. */
export type WorkItemPageHeaderProps = {
  /** Decision, duplicate, and archive actions. */
  actions: ReactNode
  /** Link back to the list the Work Item was opened from. */
  backLink?: ReactNode
  /** Key and its copy action; absent when the Work Item has no key. */
  keyActions: ReactNode
  /** Owner shown under the title. */
  ownerName: string
  /** Priority badge. */
  priorityBadge: ReactNode
  /** Save button with its read-only notice and failure. */
  saveControls: ReactNode
  /** Workflow status badge. */
  statusBadge: ReactNode
  /** Title of the Work Item. */
  title: string
  /** Translates a message key. */
  t: (key: MessageKey) => string
}

/**
 * Renders the header of a Work Item page: key, title, state, owner, and actions.
 *
 * @param props - Header parts.
 * @returns The page header.
 */
export function WorkItemPageHeader({
  actions,
  backLink,
  keyActions,
  ownerName,
  priorityBadge,
  saveControls,
  statusBadge,
  title,
  t,
}: WorkItemPageHeaderProps) {
  return (
    <header className="grid min-w-0 gap-3">
      {backLink || keyActions ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {backLink}
          {keyActions}
        </div>
      ) : null}
      <h1 className="min-w-0 break-words text-xl font-semibold leading-7 text-[var(--workbench-text)] lg:text-2xl lg:leading-8">
        {title}
      </h1>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-[var(--workbench-muted)]">
        {statusBadge}
        {priorityBadge}
        <span>{t('workItems.owner.label')} {ownerName}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {actions}
        <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full [&>button]:max-sm:w-full">
          {saveControls}
        </div>
      </div>
    </header>
  )
}
