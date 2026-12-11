import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../../shared/i18n/i18n'
import { projectPrecedentFixture } from '../precedentFixtures'
import { ProjectPrecedentCopyForm } from './ProjectPrecedentCopyForm'
import { ProjectPrecedentView } from './ProjectPrecedentView'

/** Storybook metadata for the past Project's procedure screen. */
const meta = {
  title: 'Search/ProjectPrecedentView',
  component: ProjectPrecedentView,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
  args: {
    backHref: '/precedents',
    locale: 'ja',
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof ProjectPrecedentView>

export default meta
/** Story type for the past Project's procedure screen. */
type Story = StoryObj<typeof meta>

/** Two steps with decisions, an issue, links, and members still here and gone. */
export const Rebuilt: Story = { args: { procedure: projectPrecedentFixture } }

/** As a Workspace administrator sees it: with the form that starts a Project with the same steps. */
export const WithCopyForm: Story = {
  args: {
    procedure: projectPrecedentFixture,
    copyForm: (
      <ProjectPrecedentCopyForm
        defaultStartDate="2027-01-04"
        hasError={false}
        isSubmitting={false}
        onSubmit={() => undefined}
        procedure={projectPrecedentFixture}
        t={createTranslator('ja')}
      />
    ),
  },
}

/** A closed Project without a confirmed retrospective and with nothing left to make steps from. */
export const Sparse: Story = {
  args: {
    procedure: {
      ...projectPrecedentFixture,
      retrospective: 'unconfirmed',
      lessons: [],
      steps: [],
      unplaced: { stumbles: [], decisions: [], updates: [], deliverables: [] },
      members: [],
      incomplete: true,
    },
  },
}

/** The procedure is being read. */
export const Loading: Story = { args: { state: 'loading' } }

/** The Project is hidden or gone. */
export const NotFound: Story = { args: { state: 'not-found' } }
