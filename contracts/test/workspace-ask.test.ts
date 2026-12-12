import { describe, expect, it } from 'bun:test'
import {
  extractWorkspaceAskTerms,
  findWorkspaceAskWorkItemKey,
  isWorkspaceAskExternalUrl,
  WORKSPACE_ASK_MAX_TERM_LENGTH,
  WORKSPACE_ASK_MAX_TERMS,
} from '../src/workspace-ask'

describe('extractWorkspaceAskTerms', () => {
  it('splits Japanese at hiragana and punctuation, longest terms first', () => {
    expect(extractWorkspaceAskTerms('ログイン画面の不具合はいつ直る？')).toEqual(['ログイン画面', '不具合'])
  })

  it('keeps katakana words with a long vowel mark whole', () => {
    expect(extractWorkspaceAskTerms('サーバーの移行は決まった?')).toEqual(['サーバー', '移行'])
  })

  it('lower-cases words and drops Work Item keys, duplicates, and one-letter pieces', () => {
    expect(extractWorkspaceAskTerms('What blocks MK-12? mk-12 a Deploy deploy')).toEqual(['blocks', 'deploy', 'what'])
  })

  it('keeps words shaped like Work Item keys when asked to', () => {
    expect(extractWorkspaceAskTerms('ISO-27001 の監査', { keepKeyShapedWords: true })).toEqual(['27001', 'iso', '監査'])
    expect(extractWorkspaceAskTerms('ISO-27001 の監査')).toEqual(['監査'])
  })

  it('caps the number of terms', () => {
    const terms = extractWorkspaceAskTerms('alpha bravo charlie delta echo foxtrot golf hotel')
    expect(terms).toHaveLength(WORKSPACE_ASK_MAX_TERMS)
  })
})

describe('findWorkspaceAskWorkItemKey', () => {
  it('finds the first key in either case', () => {
    expect(findWorkspaceAskWorkItemKey('mk-12 と MK-13 の状況は?')).toBe('MK-12')
  })

  it('ignores keys inside longer words and questions without a key', () => {
    expect(findWorkspaceAskWorkItemKey('foo_MK-12 と MK-12x の件')).toBeUndefined()
    expect(findWorkspaceAskWorkItemKey('先週の決定は?')).toBeUndefined()
  })
})

describe('extractWorkspaceAskTerms length', () => {
  it('cuts a very long run to the term length limit', () => {
    const [term] = extractWorkspaceAskTerms('x'.repeat(900))
    expect(term).toHaveLength(WORKSPACE_ASK_MAX_TERM_LENGTH)
  })
})

describe('isWorkspaceAskExternalUrl', () => {
  it('accepts an https Slack permalink', () => {
    expect(isWorkspaceAskExternalUrl('https://example.slack.com/archives/C0123456789/p1764374400000100')).toBe(true)
    expect(isWorkspaceAskExternalUrl('https://Example.Slack.com/archives/C1/p1')).toBe(true)
  })

  it('accepts an https GitHub link', () => {
    expect(isWorkspaceAskExternalUrl('https://github.com/acme/app/pull/12')).toBe(true)
    expect(isWorkspaceAskExternalUrl('https://GitHub.com/acme/app/issues/3#issuecomment-1')).toBe(true)
  })

  it('rejects other hosts, schemes, credentials, ports, and non-strings', () => {
    for (const value of [
      'https://slack.com.attacker.example/x',
      'https://attackerslack.com/x',
      'http://example.slack.com/x',
      'https://user@example.slack.com/x',
      'https://example.slack.com:8443/x',
      'https://gist.github.com/x',
      'https://github.com.attacker.example/x',
      'http://github.com/acme/app',
      'https://user@github.com/acme/app',
      'javascript:alert(1)',
      `https://example.slack.com/${'x'.repeat(2_000)}`,
      42,
    ]) {
      expect(isWorkspaceAskExternalUrl(value)).toBe(false)
    }
  })
})
