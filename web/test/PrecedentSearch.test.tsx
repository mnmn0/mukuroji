import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { resolveEnterpriseSessionErrorAction } from '../src/auth/enterpriseSessionErrors'
import { PrecedentSearchApiError, parsePrecedentSearchResponse, searchPrecedents } from '../src/features/precedents/api/precedents'
import { createPrecedentsPath } from '../src/features/precedents/model/precedentsPath'
import { precedentSearchEmptyFixture, precedentSearchFixture } from '../src/features/precedents/precedentFixtures'
import { PrecedentSearchView } from '../src/features/precedents/ui/PrecedentSearchView'
import { SearchModeTabs } from '../src/search/ui/SearchModeTabs'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('ja')

/** Renders the view with no-op handlers. */
function render(props: Partial<Parameters<typeof PrecedentSearchView>[0]> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <PrecedentSearchView
        locale="ja"
        onQuestionChange={() => undefined}
        onSearch={() => undefined}
        question="デザインの移行"
        t={t}
        {...props}
      />
    </MemoryRouter>,
  )
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('searchPrecedents', () => {
  test('keeps the session-policy code of a refusal, so the session guard can send the member to sign in', async () => {
    const fakeFetch: typeof fetch = async () => Response.json({ code: 'EnterpriseSessionExpired', message: 'Expired' }, { status: 403 })
    globalThis.fetch = fakeFetch
    const error = await searchPrecedents('token', '請求').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PrecedentSearchApiError)
    expect(error).toMatchObject({ status: 403, code: 'EnterpriseSessionExpired' })
    expect(resolveEnterpriseSessionErrorAction(error, '/precedents')).toMatchObject({ kind: 'reauthenticate' })
  })
})

describe('parsePrecedentSearchResponse', () => {
  test('keeps a valid response', () => {
    expect(parsePrecedentSearchResponse(precedentSearchFixture)).toEqual(precedentSearchFixture)
  })

  test('rejects a link that leaves the app and an unknown match field', () => {
    const [first] = precedentSearchFixture.precedents
    expect(() => parsePrecedentSearchResponse({
      ...precedentSearchFixture,
      precedents: [{ ...first, href: 'https://attacker.example/' }],
    })).toThrow(PrecedentSearchApiError)
    expect(() => parsePrecedentSearchResponse({
      ...precedentSearchFixture,
      precedents: [{ ...first, matches: [{ field: 'owner', term: 'x', text: 'x' }] }],
    })).toThrow(PrecedentSearchApiError)
  })

  test('rejects counts that are not whole numbers', () => {
    const [first] = precedentSearchFixture.precedents
    expect(() => parsePrecedentSearchResponse({
      ...precedentSearchFixture,
      precedents: [{ ...first, records: { ...first.records, workItemCount: -1 } }],
    })).toThrow(PrecedentSearchApiError)
  })
})

describe('PrecedentSearchView', () => {
  test('shows why each precedent is close and what it kept, including a Project closed without a review', () => {
    const html = render({ result: precedentSearchFixture })
    expect(html).toContain('請求画面のデザイン刷新')
    expect(html).toContain('似ている理由')
    expect(html).toContain('画面の移行より先にデザイントークンを固める')
    expect(html).toContain('請求一覧を新しいデザインへ移行')
    expect(html).toContain('ふりかえり確認済み（教訓 4 件）')
    expect(html).toContain('タスク 38 件（完了 35 件）')
    expect(html).toContain('当時の確認なし')
    expect(html).toContain('実績の日付なし')
  })

  test('says when nothing close was found', () => {
    expect(render({ result: precedentSearchEmptyFixture })).toContain('近い前例は見つかりませんでした')
  })
})

describe('search mode', () => {
  test('carries the question to the other search', () => {
    expect(createPrecedentsPath(' 決済 ')).toBe(`/precedents?q=${encodeURIComponent('決済')}`)
    const html = renderToStaticMarkup(
      <MemoryRouter><SearchModeTabs active="precedents" question="決済" t={t} /></MemoryRouter>,
    )
    expect(html).toContain(`href="/ask?q=${encodeURIComponent('決済')}"`)
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('前例を探す')
  })
})
