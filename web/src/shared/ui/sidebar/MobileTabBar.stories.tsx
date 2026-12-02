import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../i18n/i18n'
import { MobileTabBar, type MobileTabBarLabels } from './MobileTabBar'

const t = createTranslator('ja')

/** Japanese labels used by every story. */
const labels: MobileTabBarLabels = {
  ariaLabel: t('sidebar.mobileTabs'),
  tabs: {
    home: t('sidebar.nav.home'),
    tasks: t('sidebar.issues'),
    projects: t('sidebar.projectGroup'),
    search: t('sidebar.search'),
    menu: t('sidebar.mobileMenu'),
  },
}

/** Storybook metadata for the mobile bottom tab bar. */
const meta = {
  title: 'Application/Navigation/MobileTabBar',
  component: MobileTabBar,
  parameters: {
    layout: 'fullscreen',
  },
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  args: {
    activeTab: 'home',
    homeBadge: 3,
    labels,
    links: { home: '/home', tasks: '/teams/design-team/issues', projects: '/projects' },
    onSelect: fn(),
  },
  decorators: [(Story) => (
    <MemoryRouter>
      <div className="flex min-h-[320px] flex-col justify-end bg-[var(--workbench-canvas)]">
        <Story />
      </div>
    </MemoryRouter>
  )],
} satisfies Meta<typeof MobileTabBar>

export default meta

/** Story type for the mobile bottom tab bar stories. */
type Story = StoryObj<typeof meta>

/** Home is current and shows the count of items waiting for the member. */
export const HomeWithBadge: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('link', { name: /ホーム/ })).toHaveAttribute('aria-current', 'page')
    await expect(canvas.getByRole('link', { name: /ホーム/ })).toHaveTextContent('3')
    await expect(canvas.getByRole('link', { name: /タスク/ })).toHaveAttribute('href', '/teams/design-team/issues')
  },
}

/** Tasks is current and Home has nothing waiting. */
export const TasksActive: Story = {
  args: {
    activeTab: 'tasks',
    homeBadge: 0,
  },
}

/** Search and Menu are buttons that open a dialog and can be reached with the keyboard. */
export const DialogTabs: Story = {
  args: {
    activeTab: undefined,
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    await expect(canvas.getByRole('button', { name: '検索' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    await expect(args.onSelect).toHaveBeenCalledWith('search')
    await userEvent.click(canvas.getByRole('button', { name: 'メニュー' }))
    await expect(args.onSelect).toHaveBeenCalledWith('menu')
  },
}

/** Without a Team, Tasks has no page to open and stays a button. */
export const WithoutTeam: Story = {
  args: {
    links: { home: '/home', projects: '/projects' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('button', { name: 'タスク' })).toBeInTheDocument()
  },
}
