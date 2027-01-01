import type { WorkItemScheduleOperation, WorkspaceWeekStartDay } from '@mukuroji/contracts'
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import type { MessageKey } from '../../../shared/i18n/i18n'
import {
  createPlanCalendarDropOperation,
  createPlanCalendarMonth,
  createPlanCalendarShiftOperation,
  createPlanCalendarUnscheduleOperation,
  createPlanRowKey,
  planWeekdayKeys,
  resolvePlanCalendarDate,
  shiftPlanMonth,
  type PlanCalendarDraft,
} from '../model/planCalendar'
import { addDays, isPlanRowEditable, type PlanRow } from '../model/planRows'

/** Translation function used by the calendar. */
type PlanCalendarTranslator = (key: MessageKey) => string

/** Days picked so far for a new Work Item made from the calendar. */
type PlanCalendarRangePick =
  | {
      /** Days are not being picked for a new Work Item. */
      kind: 'off'
    }
  | {
      /** The next day picked is the first day of the new Work Item. */
      kind: 'start'
    }
  | {
      /** The next day picked is the last day of the new Work Item. */
      kind: 'end'
      /** First day picked, as `YYYY-MM-DD`. */
      startDate: string
    }

/** A keyboard move in progress, tied to the version of the Work Item it began on. */
type PlanCalendarMove = PlanCalendarDraft & {
  /** Revision of the Work Item when the move began; a reload with another one drops the move. */
  revision: number
}

/** Props of {@link PlanCalendar}. */
export type PlanCalendarProps = {
  /** Plan lines in display order. */
  rows: readonly PlanRow[]
  /** Month shown, in `YYYY-MM` form. */
  month: string
  /** Shows another month. */
  onMonthChange: (month: string) => void
  /** Day the Workspace week starts on; 0 is Sunday. */
  weekStartDay: WorkspaceWeekStartDay
  /** Opens one line's Work Item. */
  onOpen: (row: PlanRow) => void
  /**
   * Asks for the review of a date change; without it the cards cannot be moved, as for a viewer
   * who cannot edit or while another change is being reviewed.
   */
  onScheduleChange?: (row: PlanRow, operation: WorkItemScheduleOperation, startMonth: string) => void
  /**
   * Opens the create form for a Work Item running over two picked days, given in order; without it
   * days cannot be picked, as for a viewer who cannot create.
   */
  onCreateRange?: (startDate: string, endDate: string) => void
  /** Today as `YYYY-MM-DD`, marked on the calendar. */
  today: string
  /** Translation function. */
  t: PlanCalendarTranslator
}

/**
 * Shows the plan on a month calendar: each Work Item on its start date, or on its deadline or
 * milestone date when it has no range, and the Work Items with no dates in a list under it.
 *
 * Cards can be dropped on another date, on the list of Work Items with no dates, or moved from
 * the keyboard; every change is reviewed before it is applied. On a phone only the dates that
 * hold Work Items are listed.
 *
 * @param props - Lines, month, and callbacks.
 * @returns The month navigation, the calendar, and the list of Work Items with no dates.
 */
export function PlanCalendar({ rows, month, onMonthChange, weekStartDay, onOpen, onScheduleChange, onCreateRange, today, t }: PlanCalendarProps) {
  const [storedDraft, setDraft] = useState<PlanCalendarMove>()
  // Picking days for a new Work Item: off, waiting for the first day, or holding the first day.
  const [rangePick, setRangePick] = useState<PlanCalendarRangePick>({ kind: 'off' })
  // Once days can no longer be picked for a new Work Item, a pick in progress ends with it.
  if (!onCreateRange && rangePick.kind !== 'off') setRangePick({ kind: 'off' })
  const [dragged, setDragged] = useState<PlanRow>()
  const sectionRef = useRef<HTMLElement>(null)
  const cancelledRowKey = useRef<string | undefined>(undefined)
  // Month shown when the current keyboard move began, shown again when the move is dropped.
  const startMonth = useRef(month)
  // A move is made against the dates the card had when it began: if a reload brings another
  // version of the Work Item, the move is dropped rather than carried onto the new dates. It is
  // dropped the same way when a reload makes the card read-only for the viewer.
  const draft = storedDraft && rows.some((row) => createPlanRowKey(row) === storedDraft.rowKey && row.workItem.revision === storedDraft.revision && isPlanRowEditable(row))
    ? storedDraft
    : undefined
  // A dropped move is cleared for good, so it cannot come back if a later reload makes the card
  // editable again with the same revision. Only what is needed to give back its month and focus is kept.
  const [droppedMove, setDroppedMove] = useState<PlanCalendarMove>()
  if (storedDraft && !draft) {
    setDraft(undefined)
    setDroppedMove(storedDraft)
  }
  // A drag in progress is dropped for good the same way, so a drop after the card is editable
  // again does not bring it back.
  if (dragged && !rows.some((row) => createPlanRowKey(row) === createPlanRowKey(dragged) && row.workItem.revision === dragged.workItem.revision && isPlanRowEditable(row))) {
    setDragged(undefined)
  }
  const droppedRowKey = droppedMove?.rowKey
  const layout = createPlanCalendarMonth(rows, month, weekStartDay, draft)
  const editable = onScheduleChange !== undefined
  const weekdays = Array.from({ length: 7 }, (_, index) => planWeekdayKeys[(weekStartDay + index) % 7] ?? 'plan.calendar.day.sun')

  // A dropped move gives back the month it began in, as Esc does, and then the card's focus once
  // that month is drawn. It is handled once: later month changes are the viewer's own.
  const handledDrop = useRef<PlanCalendarMove | undefined>(undefined)
  useEffect(() => {
    if (!droppedRowKey || handledDrop.current === droppedMove) return
    if (startMonth.current !== month) {
      onMonthChange(startMonth.current)
      return
    }
    handledDrop.current = droppedMove
    sectionRef.current?.querySelector<HTMLElement>(`[data-plan-calendar-row="${CSS.escape(droppedRowKey)}"]`)?.focus()
  }, [droppedRowKey, droppedMove, month, onMonthChange])

  // The card being moved is drawn in another cell, so focus follows it to its new button, and
  // back to its own day when the move is dropped.
  useEffect(() => {
    const rowKey = draft?.rowKey ?? cancelledRowKey.current
    cancelledRowKey.current = undefined
    if (!rowKey) return
    const card = sectionRef.current?.querySelector<HTMLElement>(`[data-plan-calendar-row="${CSS.escape(rowKey)}"]`)
    card?.focus()
  }, [draft])

  /**
   * Gives the card being dragged as it is now, or nothing when a reload brought another version of
   * its Work Item or made the card read-only, so a drag made against old dates or rights is
   * dropped before it is reviewed.
   */
  const currentDragged = () => dragged && rows.find((row) => createPlanRowKey(row) === createPlanRowKey(dragged) && row.workItem.revision === dragged.workItem.revision && isPlanRowEditable(row))

  /** Hands a finished change over for review. */
  const review = (row: PlanRow, operation: WorkItemScheduleOperation | undefined) => {
    setDraft(undefined)
    setDragged(undefined)
    if (operation) onScheduleChange?.(row, operation, startMonth.current)
  }

  /**
   * Moves a card from the keyboard, or finishes or drops the move. A card with no dates is first
   * placed on today, or on the first day of the month shown, and then moves like any other; a
   * card with dates loses them with Delete.
   */
  const handleCardKey = (row: PlanRow, event: KeyboardEvent<HTMLButtonElement>) => {
    if (!editable || !isPlanRowEditable(row)) return
    const rowKey = createPlanRowKey(row)
    const current = draft?.rowKey === rowKey ? draft : undefined
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
    const saved = resolvePlanCalendarDate(row)
    const anchor = saved ?? current?.from
    if (step !== undefined) {
      event.preventDefault()
      if (!current) startMonth.current = month
      if (!anchor) {
        setDraft({ rowKey, revision: row.workItem.revision, days: 0, from: today.startsWith(month) ? today : `${month}-01` })
        return
      }
      setDraft({ rowKey, revision: row.workItem.revision, days: (current?.days ?? 0) + step, ...(current?.from ? { from: current.from } : {}) })
      // The card stays on screen, and so keeps the focus, when it moves into another month.
      const target = addDays(anchor, (current?.days ?? 0) + step).slice(0, 7)
      if (target !== month) onMonthChange(target)
    } else if (event.key === 'Enter' && current) {
      event.preventDefault()
      review(row, saved
        ? createPlanCalendarShiftOperation(row, current.days)
        : anchor ? createPlanCalendarDropOperation(row, addDays(anchor, current.days)) : undefined)
    } else if (event.key === 'Escape' && draft) {
      event.preventDefault()
      cancelledRowKey.current = rowKey
      setDraft(undefined)
      if (startMonth.current !== month) onMonthChange(startMonth.current)
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && saved && !current) {
      event.preventDefault()
      startMonth.current = month
      review(row, createPlanCalendarUnscheduleOperation(row))
    }
  }

  /** Starts dragging a card. */
  const startDrag = (row: PlanRow, event: DragEvent<HTMLButtonElement>) => {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', createPlanRowKey(row))
    setDraft(undefined)
    setDragged(row)
    startMonth.current = month
  }

  /** Lets a dragged card be dropped on the target. */
  const allowDrop = (event: DragEvent<HTMLElement>) => {
    if (!dragged) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
  }

  /** Renders one card. */
  const renderCard = (row: PlanRow) => {
    const rowKey = createPlanRowKey(row)
    const moving = draft?.rowKey === rowKey
    const cardEditable = editable && isPlanRowEditable(row)
    return (
      <li key={rowKey}>
        <button
          aria-label={cardEditable
            ? t(row.planned ? 'plan.calendar.cardLabel' : 'plan.calendar.unscheduledCardLabel').replace('{title}', row.workItem.title)
            : undefined}
          className={`w-full truncate rounded-[5px] border px-2 py-1 text-left text-xs font-semibold max-[980px]:min-h-[44px] max-[980px]:text-sm ${
            moving
              ? 'border-dashed border-[var(--workbench-primary)] bg-[var(--workbench-primary-surface)]'
              : 'border-[var(--workbench-border)] bg-[var(--workbench-surface)] hover:bg-[var(--workbench-surface-muted)]'
          }`}
          data-plan-calendar-row={rowKey}
          data-plan-edit-target={rowKey}
          data-testid="plan-calendar-card"
          draggable={cardEditable}
          onBlur={(event) => {
            if (moving && !event.currentTarget.contains(event.relatedTarget)) setDraft(undefined)
          }}
          onClick={() => {
            if (!moving) onOpen(row)
          }}
          onDragEnd={() => setDragged(undefined)}
          onDragStart={(event) => startDrag(row, event)}
          onKeyDown={(event) => handleCardKey(row, event)}
          title={row.workItem.title}
          type="button"
        >
          {row.workItem.title}
        </button>
      </li>
    )
  }

  return (
    <section className="grid gap-3" data-testid="plan-calendar" ref={sectionRef}>
      <div className="flex flex-wrap items-center gap-2">
        <button
          aria-label={t('plan.calendar.previousMonth')}
          className="workbench-button-secondary min-h-[44px] min-w-[44px] px-3 font-semibold"
          data-testid="plan-calendar-previous"
          onClick={() => onMonthChange(shiftPlanMonth(month, -1))}
          type="button"
        >
          ‹
        </button>
        <h2 className="min-w-[7rem] text-center text-sm font-semibold" data-testid="plan-calendar-month">
          {t('plan.calendar.month').replace('{year}', String(Number(month.slice(0, 4)))).replace('{month}', String(Number(month.slice(5, 7))))}
        </h2>
        <button
          aria-label={t('plan.calendar.nextMonth')}
          className="workbench-button-secondary min-h-[44px] min-w-[44px] px-3 font-semibold"
          data-testid="plan-calendar-next"
          onClick={() => onMonthChange(shiftPlanMonth(month, 1))}
          type="button"
        >
          ›
        </button>
        <button
          className="workbench-button-secondary min-h-[44px] px-3 text-sm font-semibold"
          data-testid="plan-calendar-today"
          disabled={month === today.slice(0, 7)}
          onClick={() => onMonthChange(today.slice(0, 7))}
          type="button"
        >
          {t('plan.calendar.thisMonth')}
        </button>
        {onCreateRange ? (
          <button
            aria-pressed={rangePick.kind !== 'off'}
            className="workbench-button-secondary min-h-[44px] px-3 text-sm font-semibold"
            data-testid="plan-calendar-range-create"
            onClick={() => setRangePick(rangePick.kind === 'off' ? { kind: 'start' } : { kind: 'off' })}
            type="button"
          >
            {rangePick.kind === 'off' ? t('plan.calendar.rangeCreate') : t('plan.calendar.rangeCancel')}
          </button>
        ) : null}
        {editable && rangePick.kind === 'off' ? <p className="text-app-meta text-[var(--workbench-muted)] max-[980px]:hidden" data-testid="plan-calendar-hint">{t('plan.calendar.hint')}</p> : null}
        {rangePick.kind !== 'off' ? (
          <p className="text-app-meta font-semibold text-[var(--workbench-text)]" data-testid="plan-calendar-range-status" role="status">
            {rangePick.kind === 'start'
              ? t('plan.calendar.rangePickStart')
              : t('plan.calendar.rangePickEnd').replace('{date}', `${Number(rangePick.startDate.slice(5, 7))}/${Number(rangePick.startDate.slice(8, 10))}`)}
          </p>
        ) : null}
      </div>
      <div className="workbench-panel overflow-hidden">
        <div aria-hidden="true" className="grid grid-cols-7 border-b border-[var(--workbench-border)] text-center text-xs font-semibold text-[var(--workbench-muted)] max-[980px]:hidden">
          {weekdays.map((key) => <span className="py-1" key={key}>{t(key)}</span>)}
        </div>
        <ol className="grid grid-cols-7 max-[980px]:grid-cols-1" data-testid="plan-calendar-days">
          {layout.cells.map((date, index) => {
            if (!date) return <li aria-hidden="true" className="min-h-[6rem] border-b border-r border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] max-[980px]:hidden" key={`blank-${index}`} />
            const lines = layout.linesByDate.get(date) ?? []
            const weekday = planWeekdayKeys[new Date(`${date}T00:00:00.000Z`).getUTCDay()] ?? 'plan.calendar.day.sun'
            return (
              <li
                aria-label={t('plan.calendar.dayLabel').replace('{date}', `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`).replace('{weekday}', t(weekday))}
                className={`grid min-h-[6rem] content-start gap-1 border-b border-r border-[var(--workbench-border)] p-1 max-[980px]:min-h-0 max-[980px]:border-r-0 max-[980px]:px-3 max-[980px]:py-2 ${
                  lines.length === 0 && rangePick.kind === 'off' ? 'max-[980px]:hidden' : ''
                } ${dragged ? 'hover:bg-[var(--workbench-primary-surface)]' : ''} ${
                  rangePick.kind === 'end' && rangePick.startDate === date ? 'bg-[var(--workbench-primary-surface)]' : ''
                }`}
                data-date={date}
                data-testid="plan-calendar-day"
                key={date}
                onDragOver={allowDrop}
                onDrop={(event) => {
                  event.preventDefault()
                  const row = currentDragged()
                  if (row) review(row, createPlanCalendarDropOperation(row, date))
                  else setDragged(undefined)
                }}
              >
                <span
                  data-testid="plan-calendar-day-label"
                  className={`text-xs ${
                    date === today
                      ? 'inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--workbench-primary)] font-semibold text-[var(--workbench-on-primary)] max-[980px]:w-auto max-[980px]:px-2'
                      : 'text-[var(--workbench-muted)]'
                  }`}
                >
                  <span className="max-[980px]:hidden">{Number(date.slice(8, 10))}</span>
                  <span className="hidden max-[980px]:inline">{`${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))} ${t(weekday)}`}</span>
                </span>
                {onCreateRange && rangePick.kind !== 'off' ? (
                  <button
                    aria-label={t(rangePick.kind === 'start' ? 'plan.calendar.rangeFromLabel' : 'plan.calendar.rangeToLabel')
                      .replace('{date}', `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`)
                      .replace('{weekday}', t(weekday))}
                    aria-pressed={rangePick.kind === 'end' && rangePick.startDate === date}
                    className="workbench-button-secondary min-h-[44px] px-2 text-xs font-semibold"
                    data-testid="plan-calendar-range-day"
                    onClick={() => {
                      if (rangePick.kind === 'start') {
                        setRangePick({ kind: 'end', startDate: date })
                        return
                      }
                      if (rangePick.kind !== 'end') return
                      const [startDate, endDate] = rangePick.startDate <= date ? [rangePick.startDate, date] : [date, rangePick.startDate]
                      setRangePick({ kind: 'off' })
                      onCreateRange(startDate, endDate)
                    }}
                    type="button"
                  >
                    {rangePick.kind === 'start' ? t('plan.calendar.rangeFrom') : t('plan.calendar.rangeTo')}
                  </button>
                ) : null}
                {lines.length > 0 ? <ul className="grid gap-1">{lines.map(renderCard)}</ul> : null}
              </li>
            )
          })}
        </ol>
        {layout.linesByDate.size === 0 ? (
          <p className="hidden px-3 py-4 text-sm text-[var(--workbench-muted)] max-[980px]:block" data-testid="plan-calendar-month-empty">{t('plan.calendar.monthEmpty')}</p>
        ) : null}
      </div>
      <section
        aria-label={t('plan.calendar.unscheduled')}
        className={`grid gap-2 rounded-lg border border-dashed border-[var(--workbench-border-strong)] p-3 ${dragged ? 'bg-[var(--workbench-surface-muted)]' : ''}`}
        data-testid="plan-calendar-unscheduled"
        onDragOver={allowDrop}
        onDrop={(event) => {
          event.preventDefault()
          const row = currentDragged()
          if (row) review(row, createPlanCalendarUnscheduleOperation(row))
          else setDragged(undefined)
        }}
      >
        <h3 className="text-xs font-semibold text-[var(--workbench-muted)]">
          {t('plan.calendar.unscheduled')} ({layout.unscheduled.length})
        </h3>
        {layout.unscheduled.length > 0 ? (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-1">{layout.unscheduled.map(renderCard)}</ul>
        ) : (
          <p className="text-app-meta text-[var(--workbench-muted)]">{t('plan.calendar.unscheduledEmpty')}</p>
        )}
      </section>
    </section>
  )
}
