import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../../shared/i18n/i18n'
import { precedentSearchEmptyFixture, precedentSearchFixture } from '../precedentFixtures'
import { PrecedentSearchView } from './PrecedentSearchView'

/** Storybook metadata for the precedent search results view. */
const meta = {
  title: 'Search/PrecedentSearchView',
  component: PrecedentSearchView,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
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
