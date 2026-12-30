import { useId, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { printTaskView, taskViewPrintPapers, type TaskViewPrintPaper } from '../../../shared/ui/viewPrint'
import { TaskViewExportButtons } from '../../../tasks/ui/TaskViewExportButtons'
import {
  downloadTaskGanttImage,
  TaskGanttImageTooLargeError,
  type TaskGanttImageFormat,
} from '../../../tasks/ui/taskGanttImageExport'
import { createPlanExportTable, createPlanGanttImage, fillPlanText } from '../model/planExport'
import type { PlanDateRange, PlanRow } from '../model/planRows'

/** Props of {@link PlanOutputButtons}. */
export type PlanOutputButtonsProps = {
  /** Plan lines in display order, as they are printed and exported. */
  rows: readonly PlanRow[]
  /** Dates the timeline covers, when some line has a date. */
  timeline?: PlanDateRange
  /** Today as `YYYY-MM-DD`, for the image title and the file names. */
  today: string
  /** Root of the plan, which carries `data-print-root="plan"`. */
  printRootRef: RefObject<HTMLElement | null>
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
  /**
   * Whether a schedule change is being made on the timeline. Printing then waits, so the paper
   * never mixes the proposed dates with the saved plan.
   */
  changing?: boolean
  /**
   * Whether some WBS numbers, baselines, or pending changes could not be read. A file would show
   * them as blank, the same as none, so the file exports wait for a reload; the printed plan keeps
   * the warning and can still be printed.
   */
  incomplete?: boolean
  /**
   * Why the built-in view stands in for a saved view that could not be opened, when it does. The
   * lines may include ones the saved view hides, so files and printing both wait for it.
   */
  viewUnsettled?: PlanViewUnsettled
  /** Name of the view the lines come from, for the image title and the table's view column. */
  viewName: string
  /**
   * Called with `true` just before the plan is printed and with `false` once the print dialog
   * closes, so the plan can lay its timeline out for the paper meanwhile.
   */
  onPrintingChange?: (printing: boolean) => void
}

/**
 * Why the plan's view is not settled: `view` when the saved view is being read, could not be read,
 * or the linked view was not found, so choosing the built-in view settles it; `configuration` when
 * the Team settings the saved views need could not be read, so only reading them again does.
 */
export type PlanViewUnsettled = 'view' | 'configuration'

const imageFormats: readonly TaskGanttImageFormat[] = ['png', 'svg']

/**
 * Renders the plan's output buttons: the table as CSV or Excel, the plan printed on landscape A3
 * or A4, and the timeline as a PNG or SVG image. None of them show on paper.
 *
 * @param props - Plan lines, timeline, and the print root.
 * @returns The output buttons.
 */
export function PlanOutputButtons({ rows, timeline, today, printRootRef, t, changing = false, incomplete = false, viewUnsettled, viewName, onPrintingChange }: PlanOutputButtonsProps) {
  const filesHeld = incomplete || viewUnsettled !== undefined
  const [exportingImage, setExportingImage] = useState(false)
  const [imageError, setImageError] = useState<MessageKey>()
  const printWaitId = useId()
  const buttonClass = 'min-h-[36px] rounded-md border border-[var(--workbench-border)] bg-surface px-2.5 text-xs font-semibold text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] disabled:opacity-60'

  /**
   * Prints only the plan, zoomed down only when the lines need more than the paper width. The
   * width the lines need is their minimum width, not the width of the screen, as the plan spreads
   * out to the paper when printed. The plan is laid out for the paper first, so the width is
   * measured from that layout.
   */
  const print = (paper: TaskViewPrintPaper) => {
    const root = printRootRef.current
    if (!root || changing || viewUnsettled !== undefined) return
    flushSync(() => onPrintingChange?.(true))
    printTaskView({
      contentWidth: measurePlanPrintWidth(root),
      ...(onPrintingChange ? { onAfterPrint: () => onPrintingChange(false) } : {}),
      paper,
      root,
      target: 'plan',
    })
  }

  /** Draws the timeline and starts the image download. */
  const exportImage = async (format: TaskGanttImageFormat) => {
    if (!timeline) return
    setExportingImage(true)
    setImageError(undefined)
    try {
      const image = createPlanGanttImage(rows, timeline, today, {
        title: fillPlanText(t('plan.export.imageTitle'), { view: viewName, start: timeline.startDate, end: timeline.endDate, date: today }),
        labelHeader: t('plan.column.title'),
      })
      await downloadTaskGanttImage(image, format, `plan-${today}`)
    } catch (error) {
      setImageError(error instanceof TaskGanttImageTooLargeError ? 'plan.export.imageTooLarge' : 'tasks.gantt.exportImageFailed')
    } finally {
      setExportingImage(false)
    }
  }

  return (
    <div className="grid gap-1" data-print-hidden="" data-testid="plan-output">
      <div aria-label={t('plan.export.label')} className="flex flex-wrap items-center gap-2" role="group">
        {filesHeld ? null : <TaskViewExportButtons
          createTable={() => createPlanExportTable(rows, {
            wbs: t('plan.column.wbs'),
            key: t('plan.export.key'),
            title: t('plan.column.title'),
            assignee: t('plan.column.assignee'),
            start: t('plan.export.start'),
            end: t('plan.export.end'),
            baselineStart: t('plan.export.baselineStart'),
            baselineEnd: t('plan.export.baselineEnd'),
            baselineDelay: t('plan.export.baselineDelay'),
            actualStart: t('plan.export.actualStart'),
            actualEnd: t('plan.export.actualEnd'),
            completionDelay: t('plan.export.completionDelay'),
            pending: t('plan.legend.pending'),
            pendingMove: t('plan.pending.move'),
            pendingResize: t('plan.pending.resize'),
            view: t('plan.export.view'),
          }, viewName)}
          fileBaseName="plan"
          t={t}
          testId="plan-export-table"
        />}
        {taskViewPrintPapers.map((paper) => (
          <button
            aria-describedby={changing || viewUnsettled !== undefined ? printWaitId : undefined}
            className={buttonClass}
            data-testid={`plan-print-${paper}`}
            disabled={changing || viewUnsettled !== undefined}
            key={paper}
            onClick={() => print(paper)}
            type="button"
          >
            {t(paper === 'a3' ? 'tasks.gantt.printA3' : 'tasks.gantt.printA4')}
          </button>
        ))}
        {timeline && !filesHeld ? imageFormats.map((format) => (
          <button
            className={buttonClass}
            data-testid={`plan-export-${format}`}
            disabled={exportingImage}
            key={format}
            onClick={() => void exportImage(format)}
            type="button"
          >
            {t(format === 'png' ? 'tasks.gantt.exportPng' : 'tasks.gantt.exportSvg')}
          </button>
        )) : null}
      </div>
      {viewUnsettled !== undefined ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-export-view-unsettled" id={printWaitId}>{t(viewUnsettled === 'configuration' ? 'plan.export.configurationUnsettled' : 'plan.export.viewUnsettled')}</p>
      ) : incomplete ? <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-export-incomplete">{t('plan.export.incomplete')}</p> : null}
      {changing && viewUnsettled === undefined ? <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-print-waiting" id={printWaitId}>{t('plan.export.printWaiting')}</p> : null}
      {imageError ? <p className="text-app-meta text-[var(--workbench-danger)]" data-testid="plan-export-image-error" role="alert">{t(imageError)}</p> : null}
    </div>
  )
}

/**
 * Measures the width the plan needs on paper: the widest minimum width of the contents of its
 * scrolling panels, plus the panel's own padding and border.
 *
 * @param root - Plan section being printed.
 * @returns Width in CSS pixels, or 0 when nothing has a minimum width.
 */
function measurePlanPrintWidth(root: HTMLElement): number {
  const widths = [...root.querySelectorAll<HTMLElement>('[data-print-overflow]')].map((panel) => {
    const style = getComputedStyle(panel)
    const frameWidth = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
      .reduce((total, value) => total + (Number.parseFloat(value) || 0), 0)
    const contentWidth = Math.max(0, ...[...panel.children].map((child) => Number.parseFloat(getComputedStyle(child).minWidth) || 0))
    return contentWidth > 0 ? contentWidth + frameWidth : 0
  })
  return Math.max(0, ...widths)
}
