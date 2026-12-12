import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { createAskPath } from '../../features/ai-assistance/model/askPath'
import { createPrecedentsPath } from '../../features/precedents/model/precedentsPath'
import type { MessageKey } from '../../shared/i18n/i18n'

/** The two searches of the search screen (#865). */
export type SearchMode = 'status' | 'precedents'

/** Props of the search mode tabs. */
export type SearchModeTabsProps = {
  /** Search shown now. */
  active: SearchMode
  /** Question in the question box, sent or not, carried to the other search so switching does not lose it. */
  question?: string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/** Tabs in display order with their labels and paths. */
const modes: readonly { mode: SearchMode, labelKey: MessageKey, path: (question?: string) => string }[] = [
  { mode: 'status', labelKey: 'workspaceAsk.title', path: createAskPath },
  { mode: 'precedents', labelKey: 'precedents.title', path: createPrecedentsPath },
]

/**
 * Switches between the current-state search and the precedent search, keeping the question.
 *
 * @param props - Active search, question, and copy.
 * @returns The tab links.
 */
export function SearchModeTabs({ active, question, t }: SearchModeTabsProps) {
  return (
    <nav aria-label={t('search.mode.label')} className="flex gap-1 border-b border-[var(--workbench-border)]">
      {modes.map(({ labelKey, mode, path }) => (
        <Link
          aria-current={mode === active ? 'page' : undefined}
          className={`-mb-px inline-flex min-h-[44px] items-center border-b-2 px-3 text-app-body font-semibold ${
            mode === active
              ? 'border-[var(--workbench-primary)] text-[var(--workbench-primary-text)]'
              : 'border-transparent text-[var(--workbench-muted)] hover:text-[var(--workbench-text)]'
          }`}
          key={mode}
          to={path(question)}
        >
          {t(labelKey)}
        </Link>
      ))}
    </nav>
  )
}

/** Props of a search screen with its mode tabs. */
export type SearchModeScreenProps = {
  /** Search shown now. */
  active: SearchMode
  /** Question in the address. */
  question: string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Renders the search with the question box's text and the handler for its edits. */
  children: (draft: SearchDraft) => ReactNode
}

/** Text of the question box, sent or not, which the search screen owns for the search and the tabs. */
export type SearchDraft = {
  /** What the question box shows now. */
  draft: string
  /** Replaces what the question box shows. */
  onDraftChange: (draft: string) => void
}

/**
 * Lays out a search under its mode tabs and owns what is in the question box, sent or not,
 * so the search shows it and the tabs carry it.
 *
 * Key it by the navigation, so that each navigation, back through the history included, starts
 * over from the question in the address and the tabs never carry a question the box no longer shows.
 *
 * @param props - Active search, address question, copy, and the search.
 * @returns The tabs and the search.
 */
export function SearchModeScreen({ active, children, question, t }: SearchModeScreenProps) {
  const [draft, setDraft] = useState(question)
  const tabQuestion = draft.trim()
  return (
    <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
      <SearchModeTabs active={active} t={t} {...(tabQuestion ? { question: tabQuestion } : {})} />
      {children({ draft, onDraftChange: setDraft })}
    </div>
  )
}
