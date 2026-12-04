import { useSWRConfig } from 'swr'
import { isWorkItemConfigurationSettingsKey } from '../../work-items/queries/useWorkItemConfigurations'
import { isAutomationManagementKey } from '../queries/useAutomationManagement'

/**
 * Returns a function that revalidates every loaded Automation management view.
 *
 * The settings page shows the Team and Workspace views together, and they share rules and
 * templates, so a change made in one view must refresh the other too.
 *
 * @returns Function that revalidates every Automation management and settings Work Item
 *   configuration cache entry.
 */
export function useRevalidateAutomationManagement(): () => Promise<unknown> {
  const { mutate } = useSWRConfig()
  // Applying a workflow template saves a Work Item configuration, whose editor is on the same page.
  return () => Promise.all([mutate(isAutomationManagementKey), mutate(isWorkItemConfigurationSettingsKey)])
}
