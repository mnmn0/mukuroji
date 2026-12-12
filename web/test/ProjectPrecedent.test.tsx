import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import {
  createProjectFromPrecedent,
  getProjectPrecedent,
  parseProjectPrecedentResponse,
  ProjectPrecedentApiError,
} from '../src/features/precedents/api/projectPrecedent'
import { projectPrecedentFixture } from '../src/features/precedents/precedentFixtures'
import { createPrecedentCopyDescription } from '../src/features/precedents/model/precedentCopyDescription'
import { ProjectPrecedentCopyForm } from '../src/features/precedents/ui/ProjectPrecedentCopyForm'
import { ProjectPrecedentView } from '../src/features/precedents/ui/ProjectPrecedentView'
import { createMutationRequestContext } from '../src/shared/api/mutationHeaders'
import { createTranslator } from '../src/shared/i18n/i18n'

const t = createTranslator('ja')

/**
 * Renders the view.
 *
 * @param props - Props to change.
 * @returns The markup.
 */
function render(props: Partial<Parameters<typeof ProjectPrecedentView>[0]> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ProjectPrecedentView backHref="/precedents" locale="ja" t={t} {...props} />
    </MemoryRouter>,
  )
}

describe('parseProjectPrecedentResponse', () => {
  test('keeps a valid procedure', () => {
    expect(parseProjectPrecedentResponse(projectPrecedentFixture)).toEqual(projectPrecedentFixture)
  })

  test('refuses links that leave Mukuroji or could run script', () => {
    const [first] = projectPrecedentFixture.steps
    expect(() => parseProjectPrecedentResponse({
      ...projectPrecedentFixture,
      steps: [{ ...first, href: 'https://attacker.example/' }],
    })).toThrow(ProjectPrecedentApiError)
    expect(() => parseProjectPrecedentResponse({
      ...projectPrecedentFixture,
      steps: [{ ...first, deliverables: [{ url: 'javascript:alert(1)', workItemId: 'wi-101' }] }],
    })).toThrow(ProjectPrecedentApiError)
  })
})

describe('ProjectPrecedentView', () => {
  test('shows the steps in order with what each ran into, decided, and left', () => {
    const html = render({ procedure: projectPrecedentFixture })
    expect(html.indexOf('画面の棚卸し')).toBeLessThan(html.indexOf('画面を移す'))
    expect(html).toContain('手順 1')
    expect(html).toContain('古いブラウザは対象外にする')
    expect(html).toContain('デザイントークンの変更が続いた')
    expect(html).toContain('href="https://github.com/acme/billing/pull/42"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('手順の外の記録')
  })

  test('shows who is still here to ask', () => {
    const html = render({ procedure: projectPrecedentFixture })
    expect(html).toContain('佐藤')
    expect(html).toContain('在籍なし')
  })

  test('says when nothing was reviewed at the time or no steps are left', () => {
    const html = render({
      procedure: { ...projectPrecedentFixture, retrospective: 'unconfirmed', steps: [], lessons: [] },
    })
    expect(html).toContain('当時の確認なし')
    expect(html).toContain('手順にできるタスクが残っていません。')
  })

  test('shows the state instead of a procedure', () => {
    expect(render({ state: 'not-found' })).toContain('読む権限がありません')
  })

  test('offers to read again only after a failed read', () => {
    expect(render({ state: 'error', onRetry: () => undefined })).toContain('もう一度読む')
    expect(render({ state: 'not-found', onRetry: () => undefined })).not.toContain('もう一度読む')
  })
})

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('getProjectPrecedent', () => {
  test('keeps the session-policy code of a refusal for the session guard', async () => {
    /** Answers every request with a session-policy refusal. */
    const fakeFetch: typeof fetch = async () => Response.json({ code: 'EnterpriseSessionIpDenied' }, { status: 403 })
    globalThis.fetch = fakeFetch
    const error = await getProjectPrecedent('token', 'core', 'billing').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ProjectPrecedentApiError)
    expect(error).toMatchObject({ status: 403, code: 'EnterpriseSessionIpDenied' })
  })

  test('keeps the session-policy code of a refused copy for the session guard', async () => {
    const fakeFetch: typeof fetch = async () => Response.json({ code: 'EnterpriseSessionIpDenied' }, { status: 403 })
    globalThis.fetch = fakeFetch
    const error = await createProjectFromPrecedent(
      'token',
      'core',
      'billing',
      { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: ['wi-1'] },
      createMutationRequestContext(),
    ).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 403, code: 'EnterpriseSessionIpDenied' })
  })

  test('keeps the created status when the copy response cannot be read', async () => {
    for (const body of ['null', JSON.stringify({ workItemCount: 1, teamId: 'core' })]) {
      /** Answers with a created response whose body is not a new Project. */
      const fakeFetch: typeof fetch = async () => new Response(body, { status: 201 })
      globalThis.fetch = fakeFetch
      const error = await createProjectFromPrecedent(
        'token',
        'core',
        'billing',
        { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: ['wi-1'] },
        createMutationRequestContext(),
      ).catch((caught: unknown) => caught)
      expect(error).toMatchObject({ status: 201, message: 'The new Project response was malformed.' })
    }
  })
})


describe('ProjectPrecedentCopyForm', () => {
  test('tells the member to change the request when the server refused its input', () => {
    /** Renders the form after a failed copy. */
    const renderFailed = (refusal?: 'invalid' | 'incomplete') => renderToStaticMarkup(
      <ProjectPrecedentCopyForm
        defaultStartDate="2027-01-04"
        hasError
        {...(refusal ? { refusal } : {})}
        isSubmitting={false}
        onSubmit={() => undefined}
        procedure={projectPrecedentFixture}
        t={t}
      />,
    )
    expect(renderFailed('invalid')).toContain(t('precedent.copy.invalid'))
    expect(renderFailed('invalid')).not.toContain(t('precedent.copy.error'))
    expect(renderFailed('incomplete')).toContain(t('precedent.copy.incomplete'))
    expect(renderFailed()).toContain(t('precedent.copy.error'))
  })

  test('marks the name and the start date as required', () => {
    const html = renderToStaticMarkup(
      <ProjectPrecedentCopyForm defaultStartDate="2027-01-04" hasError={false} isSubmitting={false} onSubmit={() => undefined} procedure={projectPrecedentFixture} t={t} />,
    )
    expect(html.match(/<input[^>]*required=""[^>]*>/gu)?.filter((input) => !input.includes('type="checkbox"'))).toHaveLength(2)
  })

  test('starts with every step chosen and the lessons first in the description', () => {
    const html = renderToStaticMarkup(
      <ProjectPrecedentCopyForm
        defaultStartDate="2027-01-04"
        hasError={false}
        isSubmitting={false}
        onSubmit={() => undefined}
        procedure={projectPrecedentFixture}
        t={t}
      />,
    )
    expect(html.match(/type="checkbox" checked=""/g)).toHaveLength(projectPrecedentFixture.steps.length)
    expect(createPrecedentCopyDescription(projectPrecedentFixture, t)).toBe(
      '前例「請求画面のデザイン移行」の教訓\n- 変える: 画面を移す前にデザイントークンを固める\n- 続ける: 毎週金曜に小さく出す',
    )
    expect(html).toContain('同じ手順で新規作成')
  })

  test('marks Work Items an agent can take next time', () => {
    const [first] = projectPrecedentFixture.steps
    const html = render({
      procedure: {
        ...projectPrecedentFixture,
        steps: [{ ...first, done: first.done.map((workItem) => ({ ...workItem, agentReady: true as const })) }],
      },
    })
    expect(html).toContain('任せられる')
  })
})
