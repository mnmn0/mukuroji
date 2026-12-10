import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../../shared/i18n/i18n'
import { precedentSearchEmptyFixture, precedentSearchFixture } from '../precedentFixtures'
import { PrecedentSearchView, type PrecedentSearchViewProps } from './PrecedentSearchView'

/**
 * Renders the view with the question held in story state, so typing in the box shows up.
 *
 * @param props - View props; `question` is the starting text.
 * @returns The view with an editable question.
 */
function EditablePrecedentSearchView(props: PrecedentSearchViewProps) {
  const [question, setQuestion] = useState(props.question)
  return (
    <PrecedentSearchView
      {...props}
      question={question}
      onQuestionChange={(next) => {
        setQuestion(next)
        props.onQuestionChange(next)
      }}
    />
  )
}

/** Storybook metadata for the precedent search results view. */
const meta = {
  title: 'Search/PrecedentSearchView',
  component: PrecedentSearchView,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
  render: (args) => <EditablePrecedentSearchView {...args} />,
  args: {
    locale: 'ja',
    onQuestionChange: () => undefined,
    onSearch: () => undefined,
    question: '請求画面を新しいデザインに移行する',
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof PrecedentSearchView>

export default meta
/** Story type for the precedent search view. */
type Story = StoryObj<typeof meta>

/** Two precedents: one with a confirmed retrospective, one closed without a review. */
export const Found: Story = { args: { result: precedentSearchFixture } }

/** Nothing close among what the member can read. */
export const Empty: Story = { args: { result: precedentSearchEmptyFixture } }

/** The search failed. */
export const Failed: Story = { args: { hasSearchError: true } }

/** No question yet, so the search button waits for one. */
export const NoQuestion: Story = { args: { question: '' } }
