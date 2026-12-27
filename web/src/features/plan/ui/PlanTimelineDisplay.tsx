import { useLayoutEffect, useState } from 'react'
import { isTaskGanttScale, taskGanttScales } from '../../../tasks/model/taskGanttTimeline'
import type { MessageKey } from '../../../shared/i18n/i18n'
import {
  countPlanProgressStandings,
  type PlanDisplay,
  type PlanProgressStanding,
  type PlanTimelineScale,
} from '../model/planDisplay'
import { placePlanBar } from '../model/planRows'

/** Translation function of the plan. */
type PlanDisplayTranslator = (key: MessageKey) => string

/** Look of a display switch, marked while it is on. */
const toggleClassName = 'min-h-[44px] rounded-md border border-[var(--workbench-border)] px-3 font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] disabled:opacity-60 aria-pressed:border-[var(--workbench-primary-border)] aria-pressed:bg-[var(--workbench-primary-surface)] aria-pressed:text-[var(--workbench-primary-text)]'

/** Props of {@link PlanDisplayControls}. */
export type PlanDisplayControlsProps = {
  /** Display shown. */
  display: PlanDisplay
  /** Keeps a changed display; without it the controls are disabled. */
  onChange?: (display: PlanDisplay) => void
  /** Translation function. */
  t: PlanDisplayTranslator
}

/**
 * Renders the timeline's scale, one-line, and progress line switches.
 *
 * @param props - Display and the callback that keeps a change.
 * @returns The controls, hidden when printing.
 */
export function PlanDisplayControls({ display, onChange, t }: PlanDisplayControlsProps) {
  const disabled = !onChange
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-print-hidden="" data-testid="plan-display">
      <label className="flex min-h-[44px] items-center gap-2">
        {t('tasks.gantt.scale')}
        <select
          className="workbench-input min-h-[36px] px-2"
          data-testid="plan-display-scale"
          disabled={disabled}
          onChange={(event) => {
            const { value } = event.target
            if (isTaskGanttScale(value)) onChange?.({ ...display, scale: value })
          }}
          value={display.scale}
        >
          {taskGanttScales.map((scale) => (
            <option key={scale} value={scale}>{t(`tasks.gantt.scale.${scale}`)}</option>
          ))}
        </select>
      </label>
      <button
        aria-pressed={display.isCompact}
        className={toggleClassName}
        disabled={disabled}
        onClick={() => onChange?.({ ...display, isCompact: !display.isCompact })}
        type="button"
      >
        {t('tasks.gantt.compact')}
      </button>
      <button
        aria-pressed={display.showsProgressLine}
        className={toggleClassName}
        disabled={disabled}
        onClick={() => onChange?.({ ...display, showsProgressLine: !display.showsProgressLine })}
        type="button"
      >
        {t('tasks.gantt.progressLine')}
      </button>
    </div>
  )
}

/** Props of {@link PlanTimelineColumns}. */
export type PlanTimelineColumnsProps = {
  /** Timeline on a calendar scale. */
  scaled: PlanTimelineScale
  /** Today as `YYYY-MM-DD`, whose column is marked. */
  today: string
}

/**
 * Labels each column of a timeline on a calendar scale, marking the one today falls in.
 *
 * @param props - Columns and today.
 * @returns The timeline heading cell.
 */
export function PlanTimelineColumns({ scaled, today }: PlanTimelineColumnsProps) {
  return (
    <span className="relative block h-4">
      {scaled.columns.map((column) => {
        const current = column.startDate <= today && today <= column.endDate
        const { left, width } = placePlanBar(column, scaled.range)
        return (
          <span
            className={`absolute overflow-hidden whitespace-nowrap border-l border-[var(--workbench-border)] pl-0.5 ${current ? 'font-bold text-[var(--workbench-text)]' : ''}`}
            data-current={current ? 'date' : undefined}
            data-testid={current ? 'plan-today-column' : 'plan-timeline-column'}
            key={column.startDate}
            style={{ left: `${left}%`, width: `${width}%` }}
            title={column.startDate === column.endDate ? column.startDate : `${column.startDate} – ${column.endDate}`}
          >
            {column.label}
          </span>
        )
      })}
    </span>
  )
}

/** Props of {@link PlanProgressLine}. */
export type PlanProgressLineProps = {
  /**
   * Element holding the plan lines, once it is attached; the line is drawn over it. It is given as
   * an element, not a ref, so the line is measured again once the element is attached.
   */
  container: HTMLElement | null
  /** Where today is, in percent of the timeline. */
  todayPercent: number
}

/** The measured line, as SVG points, with the size of the plan lines. */
type ProgressDrawing = {
  /** Width of the plan lines. */
  width: number
  /** Height of the plan lines. */
  height: number
  /** Polyline points. */
  points: string
}

/** A drawing with nothing in it. */
const emptyProgressDrawing: ProgressDrawing = { width: 0, height: 0, points: '' }

/**
 * Draws the progress line (イナズマ線): it runs down today's line and, on each plan line, bends to
 * that line's point, so a bend to the left marks a line that is behind. It is measured from where
 * the timelines are on screen, so it follows the lines' heights and the scale alike.
 *
 * @param props - Plan lines' element and today's position.
 * @returns An SVG over the plan lines, or nothing before the lines are laid out.
 */
export function PlanProgressLine({ container, todayPercent }: PlanProgressLineProps) {
  const [drawing, setDrawing] = useState<ProgressDrawing>(emptyProgressDrawing)

  // Where the timelines are is known only once they are laid out, so the line is measured after
  // each render and whenever the lines change size, and kept only when it moved.
  useLayoutEffect(() => {
    if (!container) return
    /** Measures the timelines and redraws the line when it moved. */
    const measure = () => {
      const next = measureProgressDrawing(container, todayPercent)
      setDrawing((current) => current.width === next.width && current.height === next.height && current.points === next.points ? current : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  })

  if (drawing.points === '') return null
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute left-0 top-0 overflow-visible"
      data-testid="plan-progress-line"
      height={drawing.height}
      width={drawing.width}
    >
      <polyline fill="none" points={drawing.points} stroke="var(--workbench-danger)" strokeLinejoin="round" strokeWidth={2} />
    </svg>
  )
}

/**
 * Measures each line's timeline and lays the progress line through them, from the top of the
 * first line to the bottom of the last.
 *
 * @param container - Element holding the plan lines.
 * @param todayPercent - Where today is, in percent of the timeline.
 * @returns The drawing; empty when no timeline is on screen.
 */
function measureProgressDrawing(container: HTMLElement, todayPercent: number): ProgressDrawing {
  const box = container.getBoundingClientRect()
  const points: string[] = []
  for (const track of container.querySelectorAll<HTMLElement>('[data-plan-progress]')) {
    const rect = track.getBoundingClientRect()
    const line = track.closest('li')?.getBoundingClientRect()
    const point = Number(track.dataset.planProgress)
    if (!line || rect.width === 0 || !Number.isFinite(point)) continue
    const todayX = round(rect.left - box.left + (rect.width * todayPercent) / 100)
    const pointX = round(rect.left - box.left + (rect.width * point) / 100)
    points.push(
      `${todayX},${round(line.top - box.top)}`,
      `${pointX},${round(rect.top - box.top + rect.height / 2)}`,
      `${todayX},${round(line.bottom - box.top)}`,
    )
  }
  return { width: Math.round(box.width), height: Math.round(box.height), points: points.join(' ') }
}

/**
 * Rounds a coordinate to a tenth of a pixel, so the same layout draws the same points.
 *
 * @param value - Coordinate in pixels.
 * @returns The rounded coordinate.
 */
function round(value: number): number {
  return Math.round(value * 10) / 10
}

/** Props of {@link PlanProgressSummary}. */
export type PlanProgressSummaryProps = {
  /** Standing of each plan line, in the plan's order. */
  standings: readonly PlanProgressStanding[]
  /** Translation function. */
  t: PlanDisplayTranslator
}

/**
 * Tells the progress line in words for screen readers, which skip the drawn line: how many lines
 * are behind, ahead, and on schedule, then each line's distance from today.
 *
 * @param props - Standings and the translation function.
 * @returns A visually hidden region under the plan.
 */
export function PlanProgressSummary({ standings, t }: PlanProgressSummaryProps) {
  const counts = countPlanProgressStandings(standings)
  return (
    <section aria-label={t('tasks.gantt.progressSummary')} className="sr-only" data-testid="plan-progress-summary">
      <p>
        {t('tasks.gantt.progressSummary.counts')
          .replace('{behind}', String(counts.behind))
          .replace('{ahead}', String(counts.ahead))
          .replace('{onSchedule}', String(counts.onSchedule))}
      </p>
      <ul>
        {standings.map((standing, index) => (
          // Two lines can share a title, so the order keeps the items apart.
          <li key={`${index}:${standing.title}`}>{describeStanding(standing, t)}</li>
        ))}
      </ul>
    </section>
  )
}

/**
 * Words one line's standing on the progress line.
 *
 * @param standing - The line's title and distance from today.
 * @param t - Translation function.
 * @returns A sentence such as "Design: 2 days behind".
 */
function describeStanding(standing: PlanProgressStanding, t: PlanDisplayTranslator): string {
  const { varianceDays } = standing
  const status = varianceDays === undefined
    ? t('tasks.gantt.progressSummary.noProgress')
    : varianceDays < 0
      ? t('tasks.gantt.progressSummary.behind').replace('{days}', String(-varianceDays))
      : varianceDays > 0
        ? t('tasks.gantt.progressSummary.ahead').replace('{days}', String(varianceDays))
        : t('tasks.gantt.progressSummary.onSchedule')
  return t('tasks.gantt.progressSummary.entry').replace('{title}', standing.title).replace('{status}', status)
}
