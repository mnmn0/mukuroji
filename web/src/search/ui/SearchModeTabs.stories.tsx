import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../../shared/i18n/i18n'
import { SearchModeTabs } from './SearchModeTabs'

/** Storybook metadata for the tabs that switch between the current-state and precedent searches. */
const meta = {
  title: 'Search/SearchModeTabs',
  component: SearchModeTabs,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
  args: {
    active: 'status',
    question: '請求画面を新しいデザインに移行する',
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof SearchModeTabs>

export default meta
/** Story type for the search mode tabs. */
type Story = StoryObj<typeof meta>

/** The current-state search is shown; the other tab carries the question. */
export const Status: Story = {}

/** The precedent search is shown. */
export const Precedents: Story = { args: { active: 'precedents' } }

/** No question yet, so the tabs open each search empty. */
export const NoQuestion: Story = { args: { question: undefined } }

/** English labels, which are longer than the Japanese ones. */
export const English: Story = { args: { active: 'precedents', t: createTranslator('en') } }

/** English labels at phone width. */
export const PhoneEnglish: Story = {
  args: { active: 'precedents', t: createTranslator('en') },
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}
