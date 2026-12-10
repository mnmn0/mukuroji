import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ProjectDecisionEntry } from '@mukuroji/contracts'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import { documentSummaryFixtures } from '../../documents/fixtures'
import type { ProjectActionItem } from '../../documents/model/projectActionItems'
import { createTranslator } from '../../shared/i18n/i18n'
import { createWorkItemSearchPath } from '../../shared/routing/paths'
import { ProjectDocumentsView } from './ProjectDocumentsView'

/** Open action items read from the Project's pages. */
const actionItems: ProjectActionItem[] = [
  {
    documentId: 'doc-weekly',
    documentTitle: 'Refero 定例 12/1',
    blockId: 'block-1',
    itemId: 'item-1',
    text: '見積もりを顧客に送る',
    assigneeMemberKey: 'sato@example.com',
    dueDate: '2026-11-30',
    canEditDocument: true,
  },
  {
    documentId: 'doc-weekly',
    documentTitle: 'Refero 定例 12/1',
    blockId: 'block-1',
    itemId: 'item-2',
    text: 'QA 環境の空きを確認する',
    dueDate: '2026-12-10',
    workItemId: 'wi-42',
    canEditDocument: true,
  },
  {
    documentId: 'doc-review',
    documentTitle: '設計レビュー',
    blockId: 'block-2',
    itemId: 'item-3',
    text: 'レビュー指摘をまとめる',
    canEditDocument: false,
  },
]

/** Decisions recorded from the Project's Documents. */
const decisions: ProjectDecisionEntry[] = [
  {
    id: 'decision-1',
    title: 'リリースは 12 月 15 日にする',
    content: '定例で QA の空きを確認して決めた。',
    decidedAt: '2026-12-01T05:00:00.000Z',
    sources: [{ url: '/documents/doc-weekly', label: 'Refero 定例 12/1' }],
    status: 'active',
    origin: 'document',
    recordedByMemberId: 'sato@example.com',
    revision: 1,
    createdAt: '2026-12-01T05:10:00.000Z',
    updatedAt: '2026-12-01T05:10:00.000Z',
  },
]

const [firstDocument, secondDocument] = documentSummaryFixtures

/** Documents of the Project. */
const documents = firstDocument && secondDocument
  ? [
      { ...firstDocument, id: 'doc-weekly', title: 'Refero 定例 12/1', updatedAt: '2026-12-01T00:00:00.000Z' },
      { ...secondDocument, id: 'doc-review', title: '設計レビュー', updatedAt: '2026-11-20T00:00:00.000Z' },
    ]
  : []

const memberNames = new Map([['sato@example.com', '佐藤 花子']])

const meta = {
  title: 'Projects/ProjectDocumentsView',
  component: ProjectDocumentsView,
  decorators: [
    (Story) => (
      <MemoryRouter>
        <div className="max-w-3xl bg-[var(--workbench-bg)] p-6 max-[680px]:p-3">
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
  args: {
    actionItems,
    actionItemsState: 'ready',
    missingActionItemPages: 0,
    failedActionItemPages: 0,
    decisions,
    decisionsFailed: false,
    decisionsLoading: false,
    documents,
    documentsState: 'ready',
    hasMoreDocuments: false,
    isLoadingMoreDocuments: false,
    today: '2026-12-03',
    memberLabel: (memberKey) => memberNames.get(memberKey) ?? memberKey,
    formatDate: (value) => value.slice(0, 10),
    workItemPath: createWorkItemSearchPath,
    onCreatePage: () => undefined,
    isCreatingPage: false,
    onMakeWorkItem: () => undefined,
    onLoadMoreDocuments: () => undefined,
    onRetry: () => undefined,
    onRetryActionItems: () => undefined,
    onRetryDecisions: () => undefined,
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof ProjectDocumentsView>

/** Project documents tab Storybook metadata. */
export default meta

/** Story type for Project documents tab examples. */
type Story = StoryObj<typeof meta>

/** Open action items and decisions sit above the Document list. */
export const Populated: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('project-documents-pending')).toBeVisible()
    await expect(canvas.getAllByTestId('project-documents-make-work-item')).toHaveLength(1)
  },
}

/** A viewer who cannot create pages or edit the Documents. */
export const ReadOnly: Story = {
  args: {
    actionItems: actionItems.map((item) => ({ ...item, canEditDocument: false })),
    onCreatePage: undefined,
  },
}

/** A Project with no Documents yet. */
export const Empty: Story = {
  args: { actionItems: [], decisions: [], documents: [] },
}

/** Some pages could not be read, with a retry. */
export const PartialActionItems: Story = {
  args: { missingActionItemPages: 3, failedActionItemPages: 2 },
}

/** The decisions are still being read after the Documents and action items. */
export const DecisionsLoading: Story = {
  args: { decisions: [], decisionsLoading: true },
}

/** Reading the Documents and the decisions failed. */
export const LoadError: Story = {
  args: {
    actionItems: [],
    actionItemsState: 'error',
    decisions: [],
    decisionsFailed: true,
    documents: [],
    documentsState: 'error',
  },
}

/** English labels. */
export const English: Story = {
  args: { t: createTranslator('en') },
}
