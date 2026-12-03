import type { MessageKey } from '../../shared/i18n/i18n'
import type { ProjectTabSlug } from '../../shared/routing/paths'

/** One tab of a Project, in the order the tab bar shows it. */
export type ProjectTab = {
  /** URL segment after `/projects/:projectId/`. */
  slug: ProjectTabSlug
  /** Message key of the tab label. */
  labelKey: MessageKey
}

/** The eight Project tabs, in display order. */
export const PROJECT_TABS: readonly ProjectTab[] = [
  { slug: 'overview', labelKey: 'projects.tabs.overview' },
  { slug: 'plan', labelKey: 'projects.tabs.plan' },
  { slug: 'records', labelKey: 'projects.tabs.records' },
  { slug: 'documents', labelKey: 'projects.tabs.documents' },
  { slug: 'weekly-report', labelKey: 'projects.tabs.weeklyReport' },
  { slug: 'budget', labelKey: 'projects.tabs.budget' },
  { slug: 'deliverables', labelKey: 'projects.tabs.deliverables' },
  { slug: 'members', labelKey: 'projects.tabs.members' },
]

/**
 * Reads the Project tab named by a URL segment.
 *
 * @param segment - Path segment after the Project ID.
 * @returns The tab, or `undefined` when the segment names none.
 */
export function findProjectTab(segment: string | undefined): ProjectTab | undefined {
  return PROJECT_TABS.find((tab) => tab.slug === segment)
}
