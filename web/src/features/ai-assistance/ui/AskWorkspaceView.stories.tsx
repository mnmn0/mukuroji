import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { fn } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  workspaceAskCandidatesFixture,
  workspaceAskEmptyCandidatesFixture,
  workspaceAskGenerationFixture,
  workspaceAskNotFoundGenerationFixture,
} from '../workspaceAskFixtures'
import { AskWorkspaceView } from './AskWorkspaceView'

/** Storybook metadata for the question screen, with Japanese copy and no-op callbacks. */
const meta = {
  title: 'Workspace/AskWorkspaceView',
  component: AskWorkspaceView,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
  args: {
    question: 'MK-12 はいつリリースされる？',
    locale: 'ja',
    t: createTranslator('ja'),
    onQuestionChange: fn(),
    onSearch: fn(),
    onAnswer: fn(),
    onCancelAnswer: fn(),
    onDecide: fn(),
    onFeedback: fn(),
  },
} satisfies Meta<typeof AskWorkspaceView>

export default meta

/** Story type for the question screen. */
type Story = StoryObj<typeof meta>

/** Before the first lookup. */
export const Empty: Story = { args: { question: '' } }

/** Sources found and ready to be answered. */
export const Candidates: Story = { args: { candidates: workspaceAskCandidatesFixture } }

/** Sources found while the Workspace AI gate for questions is off: no answer button. */
export const AnswerUnavailable: Story = { args: { candidates: workspaceAskCandidatesFixture, canAnswer: false } }

/** Nothing the member can read matched. */
export const NoCandidates: Story = { args: { candidates: workspaceAskEmptyCandidatesFixture } }

/** The search stopped at its read or result limit before it looked at everything. */
export const SearchStoppedEarly: Story = {
  args: { candidates: { ...workspaceAskEmptyCandidatesFixture, incomplete: true } },
}

/** An answer cited to a Work Item and a Slack message. */
export const Answered: Story = {
  args: { candidates: workspaceAskCandidatesFixture, generation: workspaceAskGenerationFixture },
}

/** The AI found no answer in the sources. */
export const NotFound: Story = {
  args: { candidates: workspaceAskCandidatesFixture, generation: workspaceAskNotFoundGenerationFixture },
}

/** The source lookup failed. */
export const SearchError: Story = { args: { hasSearchError: true } }
