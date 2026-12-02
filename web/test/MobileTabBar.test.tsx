import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { MobileTabBar, type MobileTabBarLabels } from '../src/shared/ui/sidebar/MobileTabBar'

const labels: MobileTabBarLabels = {
  ariaLabel: '下のタブ',
  tabs: {
    home: 'ホーム',
    tasks: 'タスク',
    projects: 'プロジェクト',
    search: '検索',
    menu: 'メニュー',
  },
}

/**
 * Renders markup inside a router, since link tabs need one.
 *
 * @param node - Element to render.
 * @returns Static HTML.
 */
function render(node: ReactNode): string {
  return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>)
}

describe('MobileTabBar', () => {
  test('shows the five tabs in order and marks only the current one', () => {
    const html = render(
      <MobileTabBar activeTab="tasks" labels={labels} onSelect={() => undefined} />,
    )

    expect(html).toContain('aria-label="下のタブ"')
    const order = ['ホーム', 'タスク', 'プロジェクト', '検索', 'メニュー'].map((label) =>
      html.indexOf(`>${label}</span>`),
    )
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(html.match(/aria-current="page"/g)?.length).toBe(1)
    expect(html).toMatch(/aria-current="page"[^>]*>(?:(?!<\/button>).)*タスク/)
    expect(html).toContain('min-[981px]:hidden')
  })

  test('announces the Home count to screen readers and hides it when zero', () => {
    const withBadge = render(
      <MobileTabBar homeBadge={3} labels={labels} onSelect={() => undefined} />,
    )
    expect(withBadge).toContain('<span class="sr-only">3</span>')
    expect(withBadge).not.toContain('aria-current')

    const withoutBadge = render(
      <MobileTabBar homeBadge={0} labels={labels} onSelect={() => undefined} />,
    )
    expect(withoutBadge).not.toContain('sr-only')
  })

  test('renders page tabs as links and dialog tabs as buttons', () => {
    const html = render(
      <MobileTabBar
        activeTab="home"
        labels={labels}
        links={{ home: '/home', tasks: '/teams/t1/issues', projects: '/projects' }}
        onSelect={() => undefined}
      />,
    )

    expect(html).toMatch(/<a [^>]*href="\/home"[^>]*>(?:(?!<\/a>).)*ホーム/)
    expect(html).toMatch(/<a [^>]*href="\/teams\/t1\/issues"[^>]*>(?:(?!<\/a>).)*タスク/)
    expect(html).toMatch(/<a [^>]*href="\/projects"[^>]*>(?:(?!<\/a>).)*プロジェクト/)
    expect(html).toMatch(/<button [^>]*>(?:(?!<\/button>).)*検索/)
    expect(html).toMatch(/<button [^>]*>(?:(?!<\/button>).)*メニュー/)
    expect(html.match(/aria-current="page"/g)?.length).toBe(1)
  })
})
