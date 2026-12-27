import { useLayoutEffect, useState } from 'react'
import {
  createPlanDependencyPath,
  type PlanBarEdge,
  type PlanDependencyArrow,
} from '../model/planDependencies'

/** Props of {@link PlanDependencyArrows}. */
export type PlanDependencyArrowsProps = {
  /**
   * Element holding the plan lines, once it is attached; the arrows are drawn over it. It is given
   * as an element, not a ref, so the arrows are measured again once the element is attached: a
   * ref of an element around this one is attached only after this one's layout effects ran.
   */
  container: HTMLElement | null
  /** Dependencies to draw. */
  arrows: readonly PlanDependencyArrow[]
  /** Accessible name of the drawing, which repeats what the dependency list says. */
  label: string
}

/** One drawn arrow. */
type DrawnArrow = {
  /** Canonical dependency ID. */
  dependencyId: string
  /** SVG path. */
  path: string
  /** Whether the dependency is on the critical path. */
  critical: boolean
  /** Whether the dependency's rule is broken. */
  conflict: boolean
}

/** Size of the drawing and the arrows in it. */
type Drawing = {
  /** Width of the plan lines. */
  width: number
  /** Height of the plan lines. */
  height: number
  /** Arrows in the graph's order. */
  arrows: DrawnArrow[]
}

/** A drawing with nothing in it. */
const emptyDrawing: Drawing = { width: 0, height: 0, arrows: [] }

/**
 * Draws each dependency between two scheduled plan lines as an arrow from one bar to the other,
 * measured from where the bars are on screen, so the arrows follow the lines' heights, a bar
 * being dragged, and the narrow layout alike.
 *
 * @param props - Plan lines' element, arrows, and label.
 * @returns An SVG over the plan lines, or nothing when there is no arrow.
 */
export function PlanDependencyArrows({ container, arrows, label }: PlanDependencyArrowsProps) {
  const [drawing, setDrawing] = useState<Drawing>(emptyDrawing)

  // Where the bars are is known only once they are laid out, so the arrows are measured after each
  // render and whenever the lines change size, and kept only when they moved.
  useLayoutEffect(() => {
    if (!container) return
    /** Measures the bars and redraws the arrows when they moved. */
    const measure = () => {
      const next = measureDrawing(container, arrows)
      setDrawing((current) => sameDrawing(current, next) ? current : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  })

  if (drawing.arrows.length === 0) return null
  return (
    <svg
      aria-label={label}
      className="pointer-events-none absolute left-0 top-0 overflow-visible"
      data-testid="plan-dependency-arrows"
      height={drawing.height}
      role="img"
      width={drawing.width}
    >
      <defs>
        {(['normal', 'critical', 'conflict'] as const).map((tone) => (
          <marker
            id={`plan-dependency-arrowhead-${tone}`}
            key={tone}
            markerHeight="6"
            markerWidth="6"
            orient="auto"
            refX="5"
            refY="3"
          >
            <path d="M0,0 L6,3 L0,6 z" fill={arrowColor(tone)} />
          </marker>
        ))}
      </defs>
      {drawing.arrows.map((arrow) => {
        const tone = arrow.conflict ? 'conflict' : arrow.critical ? 'critical' : 'normal'
        return (
          <path
            d={arrow.path}
            data-conflict={arrow.conflict ? 'true' : 'false'}
            data-critical={arrow.critical ? 'true' : 'false'}
            data-testid={`plan-dependency-arrow-${arrow.dependencyId}`}
            fill="none"
            key={arrow.dependencyId}
            markerEnd={`url(#plan-dependency-arrowhead-${tone})`}
            stroke={arrowColor(tone)}
            strokeDasharray={arrow.conflict ? '4 3' : undefined}
            strokeWidth={arrow.critical || arrow.conflict ? 2 : 1.5}
          />
        )
      })}
    </svg>
  )
}

/**
 * Picks the color of an arrow from the theme.
 *
 * @param tone - Whether the arrow is plain, on the critical path, or broken.
 * @returns A CSS color.
 */
function arrowColor(tone: 'normal' | 'critical' | 'conflict'): string {
  // The Gantt chart's link colors keep contrast in the light and the dark theme.
  if (tone === 'conflict') return 'var(--workbench-gantt-link-conflict)'
  if (tone === 'critical') return 'var(--workbench-gantt-link-critical)'
  return 'var(--workbench-gantt-link)'
}

/**
 * Measures the planned bars of both lines of each arrow and draws the arrows between them.
 *
 * @param container - Element holding the plan lines.
 * @param arrows - Dependencies to draw.
 * @returns The drawing; an arrow whose bar is not on screen is left out.
 */
function measureDrawing(container: HTMLElement, arrows: readonly PlanDependencyArrow[]): Drawing {
  const box = container.getBoundingClientRect()
  // The lines are looked up once per measure, so an arrow's ends do not each walk every line.
  const lines = new Map<string, HTMLElement>()
  for (const element of container.querySelectorAll<HTMLElement>('[data-plan-dependency-key]')) {
    const key = element.dataset.planDependencyKey
    if (key !== undefined && !lines.has(key)) lines.set(key, element)
  }
  /** Finds where an edge of a line's planned bar is, relative to the plan lines. */
  const locate = (key: string, edge: PlanBarEdge) => {
    const line = lines.get(key)
    const bar = line?.querySelector('[data-testid="plan-bar-planned"]')
    if (!bar) return undefined
    const rect = bar.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return undefined
    return {
      x: (edge === 'start' ? rect.left : rect.right) - box.left,
      y: rect.top + rect.height / 2 - box.top,
    }
  }
  const drawn = arrows.flatMap((arrow) => {
    const from = locate(arrow.predecessorKey, arrow.from)
    const to = locate(arrow.successorKey, arrow.to)
    if (!from || !to) return []
    return [{
      dependencyId: arrow.dependencyId,
      path: createPlanDependencyPath(from, arrow.from, to, arrow.to),
      critical: arrow.critical,
      conflict: arrow.conflict,
    }]
  })
  return { width: Math.round(box.width), height: Math.round(box.height), arrows: drawn }
}

/**
 * Tells whether two drawings draw the same thing, so an unchanged measurement keeps the state.
 *
 * @param left - One drawing.
 * @param right - The other drawing.
 * @returns Whether they are the same.
 */
function sameDrawing(left: Drawing, right: Drawing): boolean {
  return left.width === right.width && left.height === right.height &&
    left.arrows.length === right.arrows.length &&
    left.arrows.every((arrow, index) => {
      const other = right.arrows[index]
      return other !== undefined && arrow.dependencyId === other.dependencyId && arrow.path === other.path &&
        arrow.critical === other.critical && arrow.conflict === other.conflict
    })
}
