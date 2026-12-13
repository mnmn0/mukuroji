import type {
  ProjectPrecedentDeliverable,
  ProjectPrecedentDecision,
  ProjectPrecedentResponse,
  ProjectPrecedentStep,
  ProjectPrecedentStumble,
  ProjectPrecedentUpdate,
  ProjectPrecedentWorkItem,
} from '@mukuroji/contracts'
import { useId, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { formatPrecedentDate } from '../model/formatPrecedentDate'

/** What the procedure screen shows instead of a procedure. */
export type ProjectPrecedentViewState = 'loading' | 'error' | 'not-found' | 'missing-team'

/** Props of the pure past Project procedure screen (#865). */
export type ProjectPrecedentViewProps = {
  /** The procedure, once read. */
  procedure?: ProjectPrecedentResponse
  /** Why no procedure is shown, when none is. */
  state?: ProjectPrecedentViewState
  /** Address of the precedent search to go back to. */
  backHref: string
  /** Form that creates a Project with the same steps, for members who may create Projects. */
  copyForm?: ReactNode
  /** Reads the procedure again after a failed read, shown with the error. */
  onRetry?: () => void
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Card surface shared by the sections. */
const sectionClassName = 'grid gap-3 rounded-lg border border-[var(--workbench-border)] bg-surface p-4'

/** Messages of the states shown instead of a procedure. */
const stateKeys: Record<ProjectPrecedentViewState, MessageKey> = {
  loading: 'precedent.loading',
  error: 'precedent.error',
  'not-found': 'precedent.notFound',
  'missing-team': 'precedent.missingTeam',
}

/**
 * Renders how a past Project went: its steps in order, what each ran into and decided, what it
 * left, and who worked on it and is still here to ask.
 *
 * @param props - Procedure or state, back link, retry, locale, and copy.
 * @returns The procedure screen.
 */
export function ProjectPrecedentView({ backHref, copyForm, locale, onRetry, procedure, state, t }: ProjectPrecedentViewProps) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="mx-auto grid w-full max-w-[960px] gap-5">
      <div className="grid gap-1">
        <Link
          className="inline-flex min-h-[44px] w-fit items-center text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
          to={backHref}
        >
          {t('precedent.back')}
        </Link>
        <h2 className="break-words text-xl font-semibold text-[var(--workbench-text)]" id={headingId}>
          {procedure?.name ?? t('precedent.title')}
        </h2>
      </div>
      {procedure ? <ProcedureBody copyForm={copyForm} locale={locale} procedure={procedure} t={t} /> : (
        <div className="grid gap-2">
          <p
            className="text-app-body text-[var(--workbench-muted)]"
            role={state === 'loading' ? 'status' : 'alert'}
          >
            {t(stateKeys[state ?? 'loading'])}
          </p>
          {state === 'error' && onRetry ? (
            <button
              className="workbench-button-secondary min-h-[44px] w-fit px-4"
              onClick={onRetry}
              type="button"
            >
              {t('precedent.retry')}
            </button>
          ) : null}
        </div>
      )}
    </section>
  )
}

/** Props of the procedure body. */
type ProcedureBodyProps = {
  /** The procedure. */
  procedure: ProjectPrecedentResponse
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Form that creates a Project with the same steps, when the member may. */
  copyForm?: ReactNode
}

/**
 * Renders the procedure once read.
 *
 * @param props - Procedure, locale, copy form, and copy.
 * @returns The sections.
 */
function ProcedureBody({ copyForm, locale, procedure, t }: ProcedureBodyProps) {
  const { unplaced } = procedure
  const hasUnplaced = unplaced.decisions.length + unplaced.stumbles.length + unplaced.updates.length + unplaced.deliverables.length > 0
  return (
    <>
      <div className="grid gap-2">
        <ul className="flex flex-wrap gap-1.5 text-[11px]">
          <li className="rounded-full bg-[var(--workbench-surface-muted)] px-2 py-0.5 font-semibold text-[var(--workbench-text)]">
            {t(procedure.closed ? 'precedent.closed' : 'precedent.open')}
          </li>
          {procedure.tags.map((tag) => (
            <li className="rounded-full bg-[var(--workbench-surface-muted)] px-2 py-0.5 text-[var(--workbench-text)]" key={tag}>{tag}</li>
          ))}
        </ul>
        {procedure.purpose ? (
          <p className="break-words text-app-body text-[var(--workbench-text)]">
            <span className="font-semibold">{t('precedent.purpose')}: </span>{procedure.purpose}
          </p>
        ) : null}
      </div>

      {procedure.incomplete ? (
        <p className="rounded-md bg-[var(--workbench-surface-muted)] p-3 text-app-caption text-[var(--workbench-text)]" role="note">
          {t('precedent.incomplete')}
        </p>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="grid min-w-0 content-start gap-5">
          <Section title={t('precedent.steps')} hint={t('precedent.steps.hint')}>
            {procedure.steps.length === 0 ? (
              <p className="text-app-caption text-[var(--workbench-muted)]">{t('precedent.steps.empty')}</p>
            ) : (
              <ol className="grid gap-3">
                {procedure.steps.map((step, index) => (
                  <StepCard key={step.workItemId} locale={locale} number={index + 1} step={step} t={t} />
                ))}
              </ol>
            )}
          </Section>
          {hasUnplaced ? (
            <Section title={t('precedent.unplaced')} hint={t('precedent.unplaced.hint')}>
              <RecordLists
                decisions={unplaced.decisions}
                locale={locale}
                stumbles={unplaced.stumbles}
                t={t}
                updates={unplaced.updates}
              />
              <DeliverableList deliverables={unplaced.deliverables} t={t} />
            </Section>
          ) : null}
        </div>

        <div className="grid min-w-0 content-start gap-5">
          {copyForm}
          <Section title={t('precedent.retrospective')}>
            <p
              className={procedure.retrospective === 'confirmed'
                ? 'text-app-caption font-semibold text-[var(--workbench-text)]'
                : 'text-app-caption font-semibold text-[var(--workbench-muted)]'}
            >
              {t(procedure.retrospective === 'confirmed' ? 'precedent.retrospective.confirmed' : 'precedent.retrospective.unconfirmed')}
            </p>
            {procedure.summary ? <p className="break-words text-app-body text-[var(--workbench-text)]">{procedure.summary}</p> : null}
            {procedure.lessons.length === 0 ? (
              <p className="text-app-caption text-[var(--workbench-muted)]">{t('precedent.lessons.empty')}</p>
            ) : (
              <ul className="grid gap-1.5">
                {procedure.lessons.map((lesson, index) => (
                  <li className="grid gap-0.5" key={`${lesson.kind}-${index}`}>
                    <span className="text-app-caption font-semibold text-[var(--workbench-muted)]">
                      {t(lesson.kind === 'change' ? 'precedent.lesson.change' : 'precedent.lesson.keep')}
                    </span>
                    <span className="break-words text-app-body text-[var(--workbench-text)]">{lesson.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title={t('precedent.members')} hint={t('precedent.members.hint')}>
            {procedure.members.length === 0 ? (
              <p className="text-app-caption text-[var(--workbench-muted)]">{t('precedent.members.empty')}</p>
            ) : (
              <ul className="grid gap-1.5">
                {procedure.members.map((member) => (
                  <li className="flex flex-wrap items-baseline justify-between gap-x-2" key={member.memberKey}>
                    <span className="min-w-0 break-words text-app-body text-[var(--workbench-text)]">{member.name ?? member.memberKey}</span>
                    <span className="text-app-caption text-[var(--workbench-muted)]">
                      <span className={member.active ? 'font-semibold text-[var(--workbench-text)]' : undefined}>
                        {t(member.active ? 'precedent.members.active' : 'precedent.members.inactive')}
                      </span>
                      {member.workItemCount > 0 ? ` · ${t('precedent.members.workItems').replace('{count}', String(member.workItemCount))}` : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
    </>
  )
}

/** Props of a titled section. */
type SectionProps = {
  /** Heading. */
  title: string
  /** Short explanation under the heading. */
  hint?: string
  /** Content. */
  children: ReactNode
}

/**
 * Renders a titled card section.
 *
 * @param props - Heading, hint, and content.
 * @returns The section.
 */
function Section({ children, hint, title }: SectionProps) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className={sectionClassName}>
      <div className="grid gap-0.5">
        <h3 className="text-app-body font-semibold text-[var(--workbench-text)]" id={headingId}>{title}</h3>
        {hint ? <p className="text-app-caption text-[var(--workbench-muted)]">{hint}</p> : null}
      </div>
      {children}
    </section>
  )
}

/** Props of one step. */
type StepCardProps = {
  /** The step. */
  step: ProjectPrecedentStep
  /** Position of the step, from 1. */
  number: number
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders one step with what was done, what got in the way, what was decided, and what it left.
 *
 * @param props - Step, position, locale, and copy.
 * @returns The step.
 */
function StepCard({ locale, number, step, t }: StepCardProps) {
  const titleId = useId()
  const period = step.actualStartDate
    ? `${formatPrecedentDate(step.actualStartDate, locale)} – ${step.actualEndDate ? formatPrecedentDate(step.actualEndDate, locale) : ''}`
    : t('precedent.step.noDates')
  return (
    <li aria-labelledby={titleId} className="grid gap-3 border-t border-[var(--workbench-border)] pt-3 first:border-t-0 first:pt-0">
      <div className="grid gap-0.5">
        <span className="text-app-caption font-semibold text-[var(--workbench-muted)]">
          {t('precedent.step.label').replace('{number}', String(number))} · {period}
        </span>
        <Link
          className="inline-flex min-h-[44px] w-fit items-center font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
          id={titleId}
          to={step.href}
        >
          <span className="min-w-0 break-words">{step.title}</span>
        </Link>
      </div>
      <Part title={t('precedent.step.done')}>
        <ul className="grid gap-0.5">
          {step.done.map((workItem) => <DoneItem key={workItem.workItemId} locale={locale} t={t} workItem={workItem} />)}
        </ul>
      </Part>
      <RecordLists decisions={step.decisions} locale={locale} stumbles={step.stumbles} t={t} updates={step.updates} />
      <DeliverableList deliverables={step.deliverables} t={t} />
    </li>
  )
}

/** Props of the links a step or the unplaced records left behind. */
type DeliverableListProps = {
  /** Links to show. */
  deliverables: readonly ProjectPrecedentDeliverable[]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders the links left on Work Items, or nothing when there are none.
 *
 * @param props - Links and copy.
 * @returns The headed list, or `null`.
 */
function DeliverableList({ deliverables, t }: DeliverableListProps) {
  if (deliverables.length === 0) return null
  return (
    <Part title={t('precedent.step.deliverables')}>
      <ul className="grid gap-0.5">
        {deliverables.map((deliverable) => (
          <li key={`${deliverable.workItemId}-${deliverable.url}`}>
            <a
              className="inline-flex min-h-[44px] items-center break-all text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
              href={deliverable.url}
              rel="noopener noreferrer"
              target="_blank"
            >
              {deliverable.title ?? deliverable.url}
            </a>
          </li>
        ))}
      </ul>
    </Part>
  )
}

/** Props of a part of a step. */
type PartProps = {
  /** Heading. */
  title: string
  /** Content. */
  children: ReactNode
}

/**
 * Renders a small headed part of a step.
 *
 * @param props - Heading and content.
 * @returns The part.
 */
function Part({ children, title }: PartProps) {
  return (
    <div className="grid gap-1">
      <h4 className="text-app-caption font-semibold text-[var(--workbench-text)]">{title}</h4>
      {children}
    </div>
  )
}

/** Props of one Work Item done in a step. */
type DoneItemProps = {
  /** The Work Item. */
  workItem: ProjectPrecedentWorkItem
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Renders one Work Item of a step with its state and end date.
 *
 * @param props - Work Item, locale, and copy.
 * @returns The row.
 */
function DoneItem({ locale, t, workItem }: DoneItemProps) {
  const status = workItem.statusCategory === 'completed'
    ? t('precedent.status.completed')
    : workItem.statusCategory === 'canceled' ? t('precedent.status.canceled') : t('precedent.status.open')
  return (
    <li className="flex flex-wrap items-center gap-x-2">
      <Link
        className="inline-flex min-h-[44px] min-w-0 items-center text-app-caption font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
        to={workItem.href}
      >
        <span className="min-w-0 break-words">{workItem.title}</span>
      </Link>
      <span className="text-app-caption text-[var(--workbench-muted)]">
        {[status, workItem.actualEndDate ? formatPrecedentDate(workItem.actualEndDate, locale) : undefined].filter(Boolean).join(' · ')}
      </span>
      {workItem.agentReady ? (
        <span className="rounded-full bg-[var(--workbench-primary-surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--workbench-primary-text)]">
          {t('precedent.agentReady')}
        </span>
      ) : null}
    </li>
  )
}

/** Props of the record lists of a step or of the unplaced records. */
type RecordListsProps = {
  /** Risks, issues, and change requests. */
  stumbles: readonly ProjectPrecedentStumble[]
  /** Decisions. */
  decisions: readonly ProjectPrecedentDecision[]
  /** Status updates. */
  updates: readonly ProjectPrecedentUpdate[]
  /** Locale used for dates. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Messages of the log entry kinds. */
const stumbleKindKeys: Record<ProjectPrecedentStumble['kind'], MessageKey> = {
  risk: 'precedent.stumble.risk',
  issue: 'precedent.stumble.issue',
  'change-request': 'precedent.stumble.change-request',
}

/** Messages of the update health values. */
const healthKeys: Record<ProjectPrecedentUpdate['health'], MessageKey> = {
  unknown: 'precedent.health.unknown',
  'on-track': 'precedent.health.on-track',
  'at-risk': 'precedent.health.at-risk',
  'off-track': 'precedent.health.off-track',
}

/**
 * Renders what got in the way, what was decided, and the updates; an empty list says so.
 *
 * @param props - Records, locale, and copy.
 * @returns The lists.
 */
function RecordLists({ decisions, locale, stumbles, t, updates }: RecordListsProps) {
  const none = <p className="text-app-caption text-[var(--workbench-muted)]">{t('precedent.step.none')}</p>
  return (
    <>
      <Part title={t('precedent.step.stumbles')}>
        {stumbles.length === 0 ? none : (
          <ul className="grid gap-1">
            {stumbles.map((stumble) => (
              <li className="grid gap-0.5" key={stumble.id}>
                <span className="break-words text-app-caption text-[var(--workbench-text)]">
                  <span className="font-semibold">{t(stumbleKindKeys[stumble.kind])}: </span>{stumble.title}
                </span>
                {stumble.response ? <span className="break-words text-app-caption text-[var(--workbench-muted)]">{stumble.response}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Part>
      <Part title={t('precedent.step.decisions')}>
        {decisions.length === 0 ? none : (
          <ul className="grid gap-1">
            {decisions.map((decision) => (
              <li className="grid gap-0.5" key={decision.id}>
                <span className="break-words text-app-caption text-[var(--workbench-text)]">
                  <span className="font-semibold">{formatPrecedentDate(decision.decidedAt, locale)}: </span>{decision.title}
                </span>
                {decision.rationale ? <span className="break-words text-app-caption text-[var(--workbench-muted)]">{decision.rationale}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Part>
      {updates.length > 0 ? (
        <Part title={t('precedent.step.updates')}>
          <ul className="grid gap-1">
            {updates.map((update) => (
              <li className="break-words text-app-caption text-[var(--workbench-text)]" key={update.id}>
                <span className="font-semibold">{formatPrecedentDate(update.createdAt, locale)} · {t(healthKeys[update.health])}: </span>
                {update.summary}
              </li>
            ))}
          </ul>
        </Part>
      ) : null}
    </>
  )
}
