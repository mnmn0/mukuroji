import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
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

describe('MobileTabBar', () => {
  test('shows the five tabs in order and marks only the current one', () => {
    const html = renderToStaticMarkup(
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
    const withBadge = renderToStaticMarkup(
      <MobileTabBar homeBadge={3} labels={labels} onSelect={() => undefined} />,
    )
    expect(withBadge).toContain('<span class="sr-only">3</span>')
    expect(withBadge).not.toContain('aria-current')

    const withoutBadge = renderToStaticMarkup(
      <MobileTabBar homeBadge={0} labels={labels} onSelect={() => undefined} />,
    )
    expect(withoutBadge).not.toContain('sr-only')
  })
})
