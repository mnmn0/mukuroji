import type {
  CanonicalWorkItem,
  FocusItem,
  FocusPolicyOverrides,
  FocusPolicyTarget,
  FocusQueueResponse,
} from '@mukuroji/contracts'
import { useId, useState, type MouseEvent, type ReactNode } from 'react'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import type { FocusQueueActionId, FocusQueueMutationError, FocusQueueSnoozeFeedback } from '../mutations/useFocusQueueActions'
import {
  formatFocusTimestamp,
  getFocusActionabilityMessageKey,
  getFocusInvolvementMessageKey,
  getFocusPolicyForEditor,
  getFocusSignalMessageKey,
} from '../model/focusQueue'
import {
  countCalendarDays,
  formatLocalCalendarDate,
  getHomeFocusActionMessageKey,
  getHomePullRequestReasonMessageKey,
  resolveHomeFocusIndex,
  type HomeAttentionRow,
  type HomeFocusRow,
  type HomeQueue as HomeQueueModel,
  splitHomeTasksByDue,
} from '../model/homeQueue'
import { FocusPolicyPanel } from './FocusPolicyPanel'
import { FocusProjectLogEntries } from './FocusProjectLogEntries'
import { FocusUpdateDeadlines } from './FocusUpdateDeadlines'
import { FocusUpdateReviews } from './FocusUpdateReviews'

/** Props of {@link HomeQueue}. */
export type HomeQueueProps = {
  /** Home rows grouped in display order. */
  queue: HomeQueueModel
  /** Focus snapshot that also carries update deadlines, reviews, Project log entries, and policies. */
  response?: FocusQueueResponse
  /** Whether the first Focus snapshot is loading. */
  isLoading?: boolean
  /** Whether the Focus request failed. */
  hasError?: boolean
  /** Current locale used for timestamps. */
  locale: Locale
  /** Latest failed row action, when one is shown. */
  mutationError?: FocusQueueMutationError
  /** Latest successful snooze available for Undo. */
  snoozeFeedback?: FocusQueueSnoozeFeedback
  /** Whether the latest policy save failed. */
  policyError?: boolean
  /** Returns whether one row action is in flight. */
  isActionPending: (itemId: string, action: FocusQueueActionId) => boolean
  /** Short "Team · Project" text of a Work Item. */
  describeWorkItem: (workItem: CanonicalWorkItem) => string | undefined
  /** Completes a Work Item through its completed status. */
  onComplete: (item: FocusItem) => Promise<void>
  /** Removes the shown action error. */
  onDismissMutationError: () => void
  /** Removes the shown snooze feedback. */
  onDismissSnoozeFeedback: () => void
  /** Opens a Work Item. */
  onOpenItem: (item: FocusItem) => void
  /** Opens an application path, such as the comment of a mention. */
  onOpenPath: (path: string) => void
  /** Retries the Focus request. */
  onRetry: () => void
  /** Puts an item off until the given time, or brings it back with null. */
  onSnooze: (item: FocusItem, snoozedUntil: string | null) => Promise<void>
  /** Restores the snooze state before the latest change. */
  onUndoSnooze: () => Promise<void>
  /** Saves a personal or Team ranking rule. */
  onUpdatePolicy: (target: FocusPolicyTarget, expectedVersion: number, overrides: FocusPolicyOverrides) => Promise<void>
  /** Wake time used by the "later" action. */
  resolveLaterUntil: () => string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Group the page adds below the Work Items, such as unread notifications. */
  footer?: ReactNode
  /** Groups the page adds after the member's own tasks, such as agents at work. */
  afterMine?: ReactNode
  /** Today's local date in `YYYY-MM-DD` form; defaults to the device's date. */
  today?: string
}

/**
 * Home: one column of the member's work. What others wait on comes first, each row says why it is
 * there and offers the one action that clears it.
 *
 * @param props - Home rows, Focus snapshot, and row actions.
 * @returns The Home column.
 */
export function HomeQueue(props: HomeQueueProps) {
  const { hasError = false, isLoading = false, locale, queue, response, t } = props
  // Pull requests and the footer load on their own, so a pending Focus request only holds its own groups.
  const isFocusLoading = isLoading && !response
  // Pull requests and the footer load on their own, so a failed Focus request only replaces its own groups.
  const hasFocusLoadError = hasError && !response
  // A failed refresh keeps the last snapshot on screen, but says it may be out of date.
  const hasFocusRefreshError = hasError && Boolean(response)
  const weekEstimateMinutes = splitHomeTasksByDue(queue.mine, props.today ?? formatLocalCalendarDate(new Date())).weekEstimateMinutes
  const mineEstimate = weekEstimateMinutes > 0
    ? t('workspace.home.mine.weekEstimate').replace('{hours}', formatHours(weekEstimateMinutes))
    : undefined
  const hasUpdates = Boolean(response?.updateReviews?.length || response?.updateDeadlines?.length)
  const hasProjectLog = Boolean(response?.projectLogEntries?.length || response?.projectLogIncomplete)
  const isEmpty = !isFocusLoading && !hasError && queue.attention.length === 0 && queue.mine.length === 0 &&
    queue.waitingOnOthers.length === 0 && queue.snoozed.length === 0 && !hasUpdates && !hasProjectLog

  return (
    <div className="mx-auto grid w-full max-w-[880px] gap-6" data-testid="home-queue">
      <HomeFeedback {...props} />
      {isFocusLoading ? <HomeQueueLoading t={t} /> : null}
      {hasFocusLoadError ? (
        <div
          className="grid place-items-center gap-3 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-5 py-8 text-center"
          data-testid="home-focus-error"
          role="alert"
        >
          <p className="text-app-body font-semibold text-[var(--workbench-text)]">{t('workspace.focus.loadError')}</p>
          <button className="workbench-button-secondary min-h-[44px] px-4" onClick={props.onRetry} type="button">
            {t('workspace.focus.retry')}
          </button>
        </div>
      ) : null}
      {hasFocusRefreshError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3"
          data-testid="home-focus-refresh-error"
          role="alert"
        >
          <p className="text-app-body font-semibold text-[var(--workbench-warning)]">{t('workspace.focus.refreshError')}</p>
          <button className="workbench-button-secondary min-h-[44px] px-4" onClick={props.onRetry} type="button">
            {t('workspace.focus.retry')}
          </button>
        </div>
      ) : null}
      {isEmpty ? (
        <p className="rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-5 py-10 text-center text-app-body text-[var(--workbench-muted)]">
          {t('workspace.home.empty')}
        </p>
      ) : null}
      {queue.attention.length > 0 || hasUpdates || hasProjectLog ? (
        <HomeGroup count={queue.attention.length} testId="home-group-attention" title={t('workspace.home.group.attention')}>
          {queue.attention.length > 0 ? (
            <ul className="divide-y divide-[var(--workbench-border)]">
              {queue.attention.map((row) => <HomeAttentionListItem key={row.id} row={row} {...props} />)}
            </ul>
          ) : null}
          {response?.updateReviews && response.updateReviews.length > 0 ? (
            <FocusUpdateReviews locale={locale} reviews={response.updateReviews} t={t} />
          ) : null}
          {response?.updateDeadlines && response.updateDeadlines.length > 0 ? (
            <FocusUpdateDeadlines deadlines={response.updateDeadlines} locale={locale} t={t} />
          ) : null}
          {response && hasProjectLog ? (
            <FocusProjectLogEntries
              entries={response.projectLogEntries ?? []}
              incomplete={response.projectLogIncomplete === true}
              onRetry={props.onRetry}
              t={t}
            />
          ) : null}
        </HomeGroup>
      ) : null}
      {queue.mine.length > 0 ? (
        <HomeGroup
          aside={mineEstimate}
          count={queue.mine.length}
          testId="home-group-mine"
          title={t('workspace.home.group.mine')}
        >
          <HomeMineBuckets {...props} />
        </HomeGroup>
      ) : null}
      {props.afterMine}
      {queue.waitingOnOthers.length > 0 ? (
        <HomeGroup count={queue.waitingOnOthers.length} testId="home-group-waiting" title={t('workspace.home.group.waiting')}>
          <HomeFocusList rows={queue.waitingOnOthers} {...props} />
        </HomeGroup>
      ) : null}
      {queue.snoozed.length > 0 ? (
        <details className="group" data-testid="home-group-snoozed">
          <summary className="flex min-h-[44px] cursor-pointer items-center gap-2 text-app-meta font-semibold text-[var(--workbench-muted)]">
            {t('workspace.home.group.snoozed')}
            <span className="tabular-nums">{queue.snoozed.length}</span>
          </summary>
          <div className="mt-2 overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
            <HomeFocusList rows={queue.snoozed} snoozed {...props} />
          </div>
        </details>
      ) : null}
      {props.footer}
      {response ? <HomePolicySettings {...props} response={response} /> : null}
    </div>
  )
}

/**
 * Renders one titled group of Home.
 *
 * @param props - Title, row count, test id, and rows.
 * @returns The group section.
 */
function HomeGroup({
  aside,
  children,
  count,
  testId,
  title,
}: {
  /** Short summary shown at the end of the title row. */
  aside?: string
  /** Rows of the group. */
  children: ReactNode
  /** Number of rows shown next to the title. */
  count: number
  /** Stable test id. */
  testId: string
  /** Group title. */
  title: string
}) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="grid gap-2" data-testid={testId}>
      <h2 className="flex items-center gap-2 text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
        {title}
        {count > 0 ? <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]">{count}</span> : null}
        {aside ? <span className="ml-auto text-app-meta font-normal text-[var(--workbench-muted)]">{aside}</span> : null}
      </h2>
      <div className="grid gap-3 overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        {children}
      </div>
    </section>
  )
}

/**
 * Renders the member's own tasks split into "due today", "this week", and "later on".
 *
 * @param props - Home rows and callbacks.
 * @returns The buckets that have tasks, each under its own heading.
 */
function HomeMineBuckets(props: HomeQueueProps) {
  const { queue, t } = props
  const buckets = splitHomeTasksByDue(queue.mine, props.today ?? formatLocalCalendarDate(new Date()))
  const sections = [
    { key: 'today', rows: buckets.today, title: t('workspace.home.mine.today') },
    { key: 'week', rows: buckets.week, title: t('workspace.home.mine.week') },
    { key: 'later', rows: buckets.later, title: t('workspace.home.mine.later') },
  ].filter((section) => section.rows.length > 0)
  return (
    <div className="divide-y divide-[var(--workbench-border)]">
      {sections.map((section) => (
        <div data-testid={`home-mine-${section.key}`} key={section.key}>
          <h3 className="bg-[var(--workbench-surface-muted)] px-4 py-1.5 text-app-caption font-semibold text-[var(--workbench-muted)]">
            {section.title}
            <span className="ml-2 tabular-nums">{section.rows.length}</span>
          </h3>
          <HomeFocusList rows={section.rows} {...props} />
        </div>
      ))}
    </div>
  )
}

/**
 * Formats minutes as hours with at most one decimal.
 *
 * @param minutes - Duration in minutes.
 * @returns Hours, such as "1.5".
 */
function formatHours(minutes: number): string {
  return String(Math.round(minutes / 6) / 10)
}

/**
 * Says when a task is due relative to today.
 *
 * @param dueDate - Local due date, or an empty string.
 * @param today - Today's local date.
 * @param t - Localized message resolver.
 * @returns "Due today", "N days late", or "Due M/D"; undefined without a due date.
 */
function describeHomeDue(dueDate: string, today: string, t: (key: MessageKey) => string): string | undefined {
  if (!dueDate) return undefined
  const days = countCalendarDays(dueDate, today)
  if (days === 0) return t('workspace.home.task.dueToday')
  if (days > 0) return t('workspace.home.task.overdue').replace('{days}', String(days))
  const [, month, day] = dueDate.split('-')
  return t('workspace.home.task.dueOn').replace('{date}', `${Number(month)}/${Number(day)}`)
}

/**
 * Renders a list of Work Item rows.
 *
 * @param props - Rows, whether they are snoozed, and Home callbacks.
 * @returns The list.
 */
function HomeFocusList({ rows, snoozed = false, ...props }: HomeQueueProps & {
  /** Rows to render. */
  rows: readonly HomeFocusRow[]
  /** Whether the rows are snoozed, so the row offers "bring back" instead of "later". */
  snoozed?: boolean
}) {
  return (
    <ul className="divide-y divide-[var(--workbench-border)]">
      {rows.map((row) => <HomeFocusListItem key={row.id} row={row} snoozed={snoozed} {...props} />)}
    </ul>
  )
}

/**
 * Renders one attention row, which is a Work Item or a pull request.
 *
 * @param props - Row and Home callbacks.
 * @returns The list item.
 */
function HomeAttentionListItem({ row, ...props }: HomeQueueProps & {
  /** Row to render. */
  row: HomeAttentionRow
}) {
  if (row.kind === 'focus') return <HomeFocusListItem row={row} {...props} />
  const { pullRequest } = row
  const { t } = props
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-testid={`home-pull-request-${pullRequest.repositoryId}-${pullRequest.number}`}>
      <div className="min-w-0 flex-[1_1_320px]">
        <p className="text-app-caption font-semibold text-[var(--workbench-primary-text)]">
          {t(getHomePullRequestReasonMessageKey(row.reason))}
        </p>
        <p className="mt-0.5 truncate text-app-body font-semibold text-[var(--workbench-text)]">{pullRequest.title}</p>
        <p className="mt-0.5 truncate text-app-caption text-[var(--workbench-muted)]">
          {`${pullRequest.repository}#${pullRequest.number}`}
        </p>
      </div>
      <a
        className="workbench-button-secondary inline-flex min-h-[44px] items-center px-3 no-underline"
        href={pullRequest.url}
        rel="noreferrer"
        target="_blank"
      >
        {t('workspace.home.action.openPullRequest')}
      </a>
    </li>
  )
}

/**
 * Renders one Work Item row: why it is here, what it is, and the action that clears it.
 *
 * @param props - Row, whether it is snoozed, and Home callbacks.
 * @returns The list item.
 */
function HomeFocusListItem({ row, snoozed = false, ...props }: HomeQueueProps & {
  /** Row to render. */
  row: HomeFocusRow
  /** Whether the row is snoozed. */
  snoozed?: boolean
}) {
  const { describeWorkItem, isActionPending, locale, onComplete, onOpenItem, onOpenPath, onSnooze, resolveLaterUntil, t } = props
  const { item } = row
  const busy = isActionPending(item.id, 'complete') || isActionPending(item.id, 'snooze')
  const reasons = item.signals.map((signal) => t(getFocusSignalMessageKey(signal.type)))
  const waitingReasons = item.section === 'waiting'
    ? item.actionability.reasons.map((reason) => t(getFocusActionabilityMessageKey(reason)))
    : []
  const involvementKey = item.involvement === 'contributor' ? getFocusInvolvementMessageKey(item.involvement) : undefined
  const context = describeWorkItem(item.workItem)
  const due = describeHomeDue(item.workItem.dueDate, props.today ?? formatLocalCalendarDate(new Date()), t)
  const estimateMinutes = item.workItem.schedule.plannedEffortMinutes
  const estimate = estimateMinutes
    ? t('workspace.home.task.estimate').replace('{hours}', formatHours(estimateMinutes))
    : undefined
  const meta = [context, due, estimate, involvementKey ? t(involvementKey) : undefined].filter(Boolean).join(' · ')

  /** Runs the row's in-place action. */
  const runPrimaryAction = (event: MouseEvent<HTMLButtonElement>) => {
    if (row.action === 'complete') {
      const restoreFocus = captureHomeRowFocus(event.currentTarget)
      void onComplete(item).catch(() => undefined).finally(restoreFocus)
    } else if (row.action === 'open' || !row.sourcePath) onOpenItem(item)
    else onOpenPath(row.sourcePath)
  }

  /** Snoozes the row, or brings it back, and keeps keyboard focus in the queue. */
  const toggleSnooze = (event: MouseEvent<HTMLButtonElement>) => {
    const restoreFocus = captureHomeRowFocus(event.currentTarget)
    void onSnooze(item, snoozed ? null : resolveLaterUntil()).catch(() => undefined).finally(restoreFocus)
  }

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-home-row="true" data-testid={`home-item-${item.workItem.teamId}-${item.workItem.id}`}>
      <div className="min-w-0 flex-[1_1_320px]">
        {reasons.length > 0 || waitingReasons.length > 0 ? (
          <p className={`text-app-caption font-semibold ${item.section === 'now' ? 'text-[var(--workbench-primary-text)]' : 'text-[var(--workbench-muted)]'}`}>
            {[...reasons, ...waitingReasons].join(' · ')}
          </p>
        ) : null}
        <button
          className="mt-0.5 block max-w-full truncate text-left text-app-body font-semibold text-[var(--workbench-text)] hover:underline"
          data-home-row-focus="true"
          onClick={() => onOpenItem(item)}
          type="button"
        >
          {item.workItem.title}
        </button>
        {meta ? <p className="mt-0.5 truncate text-app-caption text-[var(--workbench-muted)]">{meta}</p> : null}
        {snoozed && item.snoozedUntil ? (
          <p className="mt-0.5 text-app-caption text-[var(--workbench-muted)]">
            {t('workspace.focus.snooze.until').replace('{time}', formatFocusTimestamp(item.snoozedUntil, locale))}
          </p>
        ) : null}
      </div>
      <div className="flex flex-none items-center gap-2">
        {snoozed ? null : (
          <button
            className={row.action === 'open' ? 'workbench-button-secondary min-h-[44px] px-3' : 'workbench-button-primary min-h-[44px] px-3'}
            disabled={busy}
            onClick={runPrimaryAction}
            type="button"
          >
            {t(getHomeFocusActionMessageKey(row.action))}
          </button>
        )}
        {item.capabilities.snooze ? (
          <button
            className="min-h-[44px] rounded-md px-3 text-app-meta font-semibold text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)] disabled:opacity-50"
            disabled={busy}
            onClick={toggleSnooze}
            title={snoozed ? undefined : t('workspace.focus.snooze.tomorrow')}
            type="button"
          >
            {t(snoozed ? 'workspace.home.action.unsnooze' : 'workspace.home.action.later')}
          </button>
        ) : null}
      </div>
    </li>
  )
}

/**
 * Shows the latest action failure or the snooze Undo.
 *
 * @param props - Feedback state and its callbacks.
 * @returns The notices, or nothing.
 */
function HomeFeedback({ locale, mutationError, onDismissMutationError, onDismissSnoozeFeedback, onUndoSnooze, snoozeFeedback, t }: HomeQueueProps) {
  return (
    <>
      {mutationError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]" role="alert">
          <span>
            {t(mutationError === 'conflict'
              ? 'workspace.focus.actionConflict'
              : mutationError === 'openChildren'
                ? 'issues.error.openChildren'
                : 'workspace.focus.actionError')}
          </span>
          <button className="min-h-[44px] px-3 font-semibold" onClick={onDismissMutationError} type="button">
            {t('workspace.focus.action.dismiss')}
          </button>
        </div>
      ) : null}
      {snoozeFeedback ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-4 py-2 text-app-meta" role="status">
          <span>
            {snoozeFeedback.snoozedUntil
              ? t('workspace.focus.snooze.feedback').replace('{time}', formatFocusTimestamp(snoozeFeedback.snoozedUntil, locale))
              : t('workspace.focus.action.unsnooze')}
          </span>
          <span className="flex gap-2">
            <button className="workbench-button-secondary min-h-[44px] px-3" onClick={() => void onUndoSnooze().catch(() => undefined)} type="button">
              {t('workspace.focus.action.undo')}
            </button>
            <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-muted)]" onClick={onDismissSnoozeFeedback} type="button">
              {t('workspace.focus.action.dismiss')}
            </button>
          </span>
        </div>
      ) : null}
    </>
  )
}

/**
 * Keeps the ranking rules behind a disclosure at the end of Home.
 *
 * @param props - Focus snapshot, policy state, and save callback.
 * @returns The disclosure with the rule editor.
 */
function HomePolicySettings({ isActionPending, onUpdatePolicy, policyError = false, response, t }: HomeQueueProps & {
  /** Loaded Focus snapshot. */
  response: FocusQueueResponse
}) {
  const [selectedTeamId, setSelectedTeamId] = useState<string>()
  const editableTeamIds = response.policyCapabilities.editableTeamIds.filter((teamId) =>
    response.effectivePolicies.some((policy) => policy.teamId === teamId))
  const preferredTeamId = selectedTeamId !== undefined && editableTeamIds.includes(selectedTeamId)
    ? selectedTeamId
    : undefined
  const policy = getFocusPolicyForEditor(response, undefined, preferredTeamId)
  const teamId = policy?.teamId
  const teamPolicy = teamId === undefined
    ? undefined
    : response.teamPolicies.find((candidate) => candidate.target.type === 'team' && candidate.target.teamId === teamId)
  return (
    <details className="border-t border-[var(--workbench-border)] pt-3" data-testid="home-policy">
      <summary className="flex min-h-[44px] cursor-pointer items-center text-app-meta font-semibold text-[var(--workbench-muted)]">
        {t('workspace.home.policy')}
      </summary>
      <FocusPolicyPanel
        canEditPersonal={response.policyCapabilities.canEditPersonal}
        canEditTeam={teamId !== undefined && response.policyCapabilities.editableTeamIds.includes(teamId)}
        editableTeamIds={editableTeamIds}
        hasError={policyError}
        isSaving={isActionPending('policy-editor', 'policy')}
        onSave={onUpdatePolicy}
        onTeamChange={setSelectedTeamId}
        personalPolicy={response.userPolicy}
        policy={policy}
        teamPolicy={teamPolicy}
        t={t}
      />
    </details>
  )
}

/**
 * Renders placeholder rows while the first Focus snapshot loads.
 *
 * @param props - Message resolver.
 * @returns The loading placeholder.
 */
function HomeQueueLoading({ t }: {
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  return (
    <div aria-live="polite" className="grid w-full gap-2" data-testid="home-focus-loading" role="status">
      <span className="sr-only">{t('workspace.focus.loading')}</span>
      {[0, 1, 2].map((index) => (
        <span aria-hidden="true" className="grid h-[72px] gap-2 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-4 py-3" key={index}>
          <span className="h-3 w-1/4 animate-pulse rounded bg-[var(--workbench-surface-muted)]" />
          <span className="h-4 w-2/3 animate-pulse rounded bg-[var(--workbench-surface-muted)]" />
        </span>
      ))}
    </div>
  )
}

/**
 * Remembers where a row action started, so focus can return to the queue once the action settles.
 * When the button that was pressed is gone (a completed row) or hidden (a row moved into the
 * collapsed snoozed group), focus moves to the title of the row now in the same position.
 *
 * @param trigger - Button that started the action.
 * @returns Callback that restores focus on the next frame.
 */
function captureHomeRowFocus(trigger: HTMLElement): () => void {
  const queue = trigger.closest('[data-testid="home-queue"]')
  const rows = queue ? visibleHomeRows(queue) : []
  const row = trigger.closest('[data-home-row]')
  const previousIndex = row ? rows.indexOf(row) : -1
  return () => {
    globalThis.requestAnimationFrame(() => {
      if (!queue || !queue.isConnected) return
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body && active.getClientRects().length > 0) return
      const remaining = visibleHomeRows(queue)
      const index = resolveHomeFocusIndex(remaining.length, previousIndex)
      const target = index === undefined ? undefined : remaining[index]?.querySelector('[data-home-row-focus]')
      if (target instanceof HTMLElement) {
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'nearest' })
      }
    })
  }
}

/**
 * Lists the Work Item rows of Home that are on screen, leaving out rows in a collapsed group.
 *
 * @param queue - Home column element.
 * @returns Visible rows in document order.
 */
function visibleHomeRows(queue: Element): Element[] {
  return Array.from(queue.querySelectorAll('[data-home-row]')).filter((row) => row.getClientRects().length > 0)
}
