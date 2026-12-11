import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { projectDeliverablesControllerFixture } from '../fixtures'
import { ProjectDeliverablesPanel } from './ProjectDeliverablesPanel'

const meta = {
  title: 'Application/Files/Project Deliverables Panel',
  component: ProjectDeliverablesPanel,
  parameters: { layout: 'padded' },
  decorators: [
    (Story) => (
      <MemoryRouter>
        <div className="workbench-shell max-w-[1080px]">
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
  args: {
    controller: projectDeliverablesControllerFixture,
    exportFileName: 'refero-deliverables',
    locale: 'ja',
    onDownloadCsv: () => undefined,
  },
} satisfies Meta<typeof ProjectDeliverablesPanel>

/**
 * ProjectDeliverablesPanel の Storybook metadata です。
 */
export default meta

/**
 * ProjectDeliverablesPanel Story の型です。
 */
type Story = StoryObj<typeof meta>

/**
 * ファイル・固定した版・プルリクエストが混在する一覧です。
 */
export const Default: Story = {}

/**
 * 未承認だけに絞り込んだ一覧です。
 */
export const Unapproved: Story = {
  args: {
    controller: {
      ...projectDeliverablesControllerFixture,
      deliverables: projectDeliverablesControllerFixture.deliverables
        .filter((deliverable) => deliverable.kind === 'pull-request' || deliverable.approvalState !== 'approved'),
      filters: { approval: 'unapproved', kind: 'all', unresolvedOnly: false },
      hasMore: false,
    },
  },
}

/**
 * 固定した版だけに絞り込んだ一覧です。
 */
export const PinnedDocumentVersions: Story = {
  args: {
    controller: {
      ...projectDeliverablesControllerFixture,
      deliverables: projectDeliverablesControllerFixture.deliverables
        .filter((deliverable) => deliverable.kind === 'document-version'),
      filters: { approval: 'all', kind: 'document-version', unresolvedOnly: false },
      hasMore: false,
    },
  },
}

/**
 * 条件に合う成果物がない一覧です。
 */
export const Empty: Story = {
  args: {
    controller: {
      ...projectDeliverablesControllerFixture,
      deliverables: [],
      hasMore: false,
    },
  },
}

/**
 * 取得に失敗した一覧です。
 */
export const LoadError: Story = {
  args: {
    controller: {
      ...projectDeliverablesControllerFixture,
      deliverables: [],
      hasError: true,
      hasMore: false,
    },
  },
}
