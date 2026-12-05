import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { createTranslator } from '../src/shared/i18n/i18n'
import { HelpWorkspaceView } from '../src/workspace/ui/HelpWorkspaceView'

const guideBaseUrl = 'https://github.com/mnmn0/mukuroji/blob/main/docs/guide/'

/**
 * Builds the heading anchor GitHub generates for a Markdown heading.
 *
 * @param heading - Heading text without the leading `#` marks.
 * @returns The lowercase anchor with punctuation removed and spaces turned into hyphens.
 */
function githubHeadingAnchor(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

/**
 * Lists the heading anchors of one guide page.
 *
 * @param fileName - Guide file name inside `docs/guide/`.
 * @returns Anchors of every Markdown heading in the page.
 */
function readGuideAnchors(fileName: string): Set<string> {
  const markdown = readFileSync(new URL(`../../docs/guide/${fileName}`, import.meta.url), 'utf8')
  const anchors = new Set<string>()
  for (const line of markdown.split('\n')) {
    const match = /^#{1,6} (.+)$/.exec(line)
    if (match?.[1] !== undefined) anchors.add(githubHeadingAnchor(match[1]))
  }
  return anchors
}

/**
 * Renders the Help view to static HTML for one locale.
 *
 * @param locale - UI language to render.
 * @param teamId - Team whose screens the Team links open.
 * @returns The rendered markup.
 */
function renderHelp(locale: 'en' | 'ja', teamId?: string): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <HelpWorkspaceView t={createTranslator(locale)} teamId={teamId} webBuild={{ commitSha: undefined }} />
    </MemoryRouter>,
  )
}

describe('Help by role', () => {
  test.each(['en', 'ja'] as const)('lists each role with its screens and a one-line summary in %s', (locale) => {
    const t = createTranslator(locale)
    const html = renderHelp(locale, 'core team')
    for (const role of ['member', 'pm', 'admin', 'agent']) {
      expect(html).toContain(`id="help-role-${role}"`)
    }
    for (const route of [
      '/home', '/time', '/teams/core%20team/tasks', '/teams/core%20team/timesheet', '/projects',
      '/teams/core%20team/analytics',
      '/teams/core%20team/triage', '/settings#settings-members', '/settings/security',
      '/teams/core%20team/factory', '/teams/core%20team/factory/history',
    ]) {
      expect(html).toContain(`href="${route}"`)
    }
    expect(html).toContain(t('workspace.help.screen.home.description'))
  })

  test('leaves out Team screens when there is no Team', () => {
    const html = renderHelp('ja')
    expect(html).not.toContain('href="/teams/')
    expect(html).toContain('href="/home"')
    expect(html).toContain('href="/time"')
  })

  test('links six troubleshooting topics and every role guide to existing headings', () => {
    const html = renderHelp('ja', 'core')
    const links = [...html.matchAll(/href="https:\/\/github\.com\/mnmn0\/mukuroji\/blob\/main\/docs\/guide\/([^"#]+)#([^"]+)"/g)]
    expect(links.length).toBe(6)
    for (const [, fileName, anchor] of links) {
      if (fileName === undefined || anchor === undefined) throw new Error('Unexpected guide link shape')
      expect(readGuideAnchors(fileName)).toContain(anchor)
    }
    for (const fileName of ['member.md', 'pm.md', 'admin.md', 'coding-agent.md']) {
      expect(html).toContain(`href="${guideBaseUrl}${fileName}"`)
    }
  })
})
