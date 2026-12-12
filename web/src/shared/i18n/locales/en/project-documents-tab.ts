import type { MessageKey } from '../ja'

/**
 * English messages of a Project's documents tab.
 */
export const projectDocumentsTabMessages = {
  'projects.documentsTab.pending': 'Waiting in documents',
  'projects.documentsTab.actionItems': 'Open action items',
  'projects.documentsTab.actionItemsLoading': 'Reading action items from the documents',
  'projects.documentsTab.decisions': 'Decisions recorded from documents',
  'projects.documentsTab.decisionsError': 'Decisions recorded from documents could not be loaded.',
  'projects.documentsTab.decisionsLoading': 'Loading decisions recorded from documents',
  'projects.documentsTab.membersError': 'Project members could not be loaded, so action item owners are shown by ID.',
  'projects.documentsTab.noOwner': 'No owner',
  'projects.documentsTab.overdue': 'Overdue',
  'projects.documentsTab.makeWorkItem': 'Make Work Item',
  'projects.documentsTab.openWorkItem': 'Open Work Item',
  'projects.documentsTab.actionItemsPartial': '{count} pages could not be read or were left out, so their action items are not shown.',
  'projects.documentsTab.actionItemsUnscanned': 'Some Documents are not read yet, so there may be more action items. Use "Load more" below to read them.',
  'projects.documentsTab.itemGone': 'This action item is no longer in the Document. The list was read again.',
  'projects.documentsTab.readOnly': 'You can no longer edit this Document, so this action item can’t be made into a Work Item.',
  'projects.documentsTab.list': 'Documents',
  'projects.documentsTab.createPage': 'Create page',
  'projects.documentsTab.createError': 'The page could not be created.',
  'projects.documentsTab.loading': 'Loading documents',
  'projects.documentsTab.empty': 'This project has no documents yet.',
  'projects.documentsTab.noneReadYet': 'None of the Documents read so far belong to this project. Load more to keep looking.',
  'projects.documentsTab.more': 'Load more',
  'projects.documentsTab.error': 'Documents could not be loaded.',
} as const satisfies Record<Extract<MessageKey, `projects.documentsTab.${string}`>, string>
