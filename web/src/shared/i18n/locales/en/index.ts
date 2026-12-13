import type { MessageKey } from '../ja'
import { coreMessages } from './core'
import { marketingMessages } from './marketing'
import { authMessages } from './auth'
import { workspaceMessages } from './workspace'
import { workItemsMessages } from './work-items'
import { issuesMessages } from './issues'
import { documentsMessages } from './documents'
import { searchMessages } from './search'
import { collaborationMessages } from './collaboration'
import { automationMessages } from './automation'
import { analyticsMessages } from './analytics'
import { planningMessages } from './planning'
import { requestsMessages } from './requests'
import { publicMessages } from './public'
import { securityMessages } from './security'
import { projectsMessages } from './projects'
import { decisionLogMessages } from './decision-log'
import { projectDocumentsTabMessages } from './project-documents-tab'
import { capacityPlanningMessages } from './capacity-planning'
import { triageMessages } from './triage'
import { aiAssistanceMessages } from './ai-assistance'
import { customersMessages } from './customers'
import { codingAgentMessages } from './coding-agent'
import { codingAgentGuideMessages } from './coding-agent-guide'
import { agentConnectionMessages } from './agent-connection'
import { calendarFeedsMessages } from './calendar-feeds'
import { calendarTimeOffMessages } from './calendar-time-off'
import { slackIngestMessages } from './slack-ingest'
import { githubReviewsMessages } from './github-reviews'
import { planMessages } from './plan'
import { workspaceAskMessages } from './workspace-ask'
import { precedentMessages } from './precedents'
import { connectorOAuthMessages } from './connector-oauth'
import { connectorCatalogMessages } from './connector-catalog'
import { developerPlatformMessages } from './developer-platform'
import { collectionsMessages } from './collections'
import { agentSettingsMessages } from './agent-settings'
import { projectAgentPolicyMessages } from './project-agent-policy'
import { factoryBoardMessages } from './factory-board'
import { timeTrackingMessages } from './time-tracking'
import { accountSecurityMessages } from './account-security'
import { auditLogMessages } from './audit-log'
import { weeklyReportFormsMessages } from './weekly-report-forms'

/**
 * Verifies that a locale dictionary contains exactly the canonical message keys.
 *
 * @param messages - Locale messages to validate at compile time.
 * @returns The validated locale messages without widening their keys.
 */
function defineMessages<const Messages extends Record<MessageKey, string>>(
  messages: Messages & Record<Exclude<keyof Messages, MessageKey>, never>,
): Messages {
  return messages
}

/**
 * Complete English message dictionary assembled from domain modules.
 */
export const enMessages = defineMessages({
  ...coreMessages,
  ...updatesMessages,
  ...marketingMessages,
  ...authMessages,
  ...workspaceMessages,
  ...workItemsMessages,
  ...issuesMessages,
  ...documentsMessages,
  ...searchMessages,
  ...collaborationMessages,
  ...automationMessages,
  ...analyticsMessages,
  ...planningMessages,
  ...requestsMessages,
  ...publicMessages,
  ...securityMessages,
  ...projectsMessages,
  ...decisionLogMessages,
  ...projectDocumentsTabMessages,
  ...capacityPlanningMessages,
  ...triageMessages,
  ...aiAssistanceMessages,
  ...customersMessages,
  ...codingAgentMessages,
  ...codingAgentGuideMessages,
  ...agentConnectionMessages,
  ...calendarFeedsMessages,
  ...calendarTimeOffMessages,
  ...slackIngestMessages,
  ...githubReviewsMessages,
  ...planMessages,
  ...workspaceAskMessages,
  ...precedentMessages,
  ...connectorOAuthMessages,
  ...connectorCatalogMessages,
  ...developerPlatformMessages,
  ...collectionsMessages,
  ...agentSettingsMessages,
  ...projectAgentPolicyMessages,
  ...factoryBoardMessages,
  ...timeTrackingMessages,
  ...accountSecurityMessages,
  ...auditLogMessages,
  ...weeklyReportFormsMessages,
})
import { updatesMessages } from './updates'
