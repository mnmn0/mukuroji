import { useLayoutEffect, type ReactNode } from 'react'
import { Link } from 'react-router'
import { notifyBottomBarChange } from '../../lib/pwa/connectivity'

/** Destinations of the bottom tab bar shown at phone width. */
export type MobileTabId = 'home' | 'tasks' | 'projects' | 'search' | 'menu'

/** Visible and accessible text of the bottom tab bar. */
export type MobileTabBarLabels = {
  /** Accessible name of the tab bar navigation. */
  ariaLabel: string
  /** Label of each tab. */
  tabs: Record<MobileTabId, string>
}

/** Props accepted by {@link MobileTabBar}. */
export type MobileTabBarProps = {
  /** Tab that represents the current page, if any. */
  activeTab?: MobileTabId
  /** Count shown on the Home tab for items waiting for the member. */
  homeBadge?: number
  /** Visible and accessible text. */
  labels: MobileTabBarLabels
  /**
   * Page each navigation tab links to. A tab with a path renders as a link, so it can be opened in
   * a new tab or copied; a tab without one renders as a button that runs {@link MobileTabBarProps.onSelect}.
   */
  links?: Partial<Record<MobileTabId, string>>
  /** Runs when a tab is chosen; for a link tab it runs before the link navigates. */
  onSelect: (tab: MobileTabId) => void
}

/** Order of the tabs from left to right. */
const tabOrder: MobileTabId[] = ['home', 'tasks', 'projects', 'search', 'menu']

/**
 * Bottom tab bar that replaces the sidebar at phone and tablet width. The Menu tab opens the
 * full sidebar as a drawer, so every sidebar destination stays reachable.
 *
 * @param props - Current tab, Home badge, labels, link targets, and selection callback.
 * @returns The tab bar, hidden above 980px.
 */
export function MobileTabBar({ activeTab, homeBadge, labels, links, onSelect }: MobileTabBarProps) {
  // The bar reserves bottom space through CSS; tell the offline notice to measure its offset again.
  useLayoutEffect(() => {
    notifyBottomBarChange()
    return () => notifyBottomBarChange()
  }, [])
  return (
    <nav
      aria-label={labels.ariaLabel}
      className="grid flex-none grid-cols-5 border-t border-[var(--workbench-border)] bg-[var(--workbench-sidebar)] pb-[env(safe-area-inset-bottom)] min-[981px]:hidden"
      data-testid="mobile-tab-bar"
    >
      {tabOrder.map((tab) => {
        const active = tab === activeTab
        const className = `flex h-[60px] min-w-0 flex-col items-center justify-center gap-[3px] text-[11px] leading-tight no-underline ${active ? 'font-semibold text-[var(--workbench-primary-text)]' : 'text-[var(--workbench-muted-soft)]'}`
        const content = (
          <>
            <span className="relative flex">
              {tabIcons[tab]}
              {tab === 'home' && homeBadge ? (
                <span
                  aria-hidden="true"
                  className="absolute left-[15px] top-[-5px] h-4 min-w-4 rounded-full bg-[var(--workbench-warning-surface)] px-1 text-center text-[10px] font-semibold leading-4 text-[var(--workbench-warning)] ring-1 ring-[var(--workbench-warning-border)]"
                >
                  {homeBadge}
                </span>
              ) : null}
            </span>
            <span className="max-w-full truncate">{labels.tabs[tab]}</span>
            {tab === 'home' && homeBadge ? <span className="sr-only">{homeBadge}</span> : null}
          </>
        )
        const href = links?.[tab]
        return href ? (
          <Link
            aria-current={active ? 'page' : undefined}
            className={className}
            key={tab}
            onClick={() => onSelect(tab)}
            to={href}
          >
            {content}
          </Link>
        ) : (
          <button
            aria-current={active ? 'page' : undefined}
            className={className}
            key={tab}
            onClick={() => onSelect(tab)}
            type="button"
          >
            {content}
          </button>
        )
      })}
    </nav>
  )
}

/**
 * Renders a 22px stroke icon on the shared 16-unit grid.
 *
 * @param children - Path elements of the icon.
 * @returns The decorative SVG.
 */
function TabIcon({ children }: { /** Path elements of the icon. */ children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="22"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
      width="22"
    >
      {children}
    </svg>
  )
}

/** Icon of each tab. */
const tabIcons: Record<MobileTabId, ReactNode> = {
  home: <TabIcon><path d="M2.5 7.5 8 3l5.5 4.5V13h-11z" /><path d="M6.5 13V9.5h3V13" /></TabIcon>,
  tasks: <TabIcon><path d="M6 4h7.5M6 8h7.5M6 12h7.5M2.5 4h.5M2.5 8h.5M2.5 12h.5" /></TabIcon>,
  projects: <TabIcon><rect height="11" rx="1" width="4.5" x="2.5" y="2.5" /><rect height="7" rx="1" width="4.5" x="9" y="2.5" /></TabIcon>,
  search: <TabIcon><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></TabIcon>,
  menu: <TabIcon><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></TabIcon>,
}
