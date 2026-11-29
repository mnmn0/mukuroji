import { describe, expect, it } from 'bun:test'
import {
  extractWorkspaceAskTerms,
  findWorkspaceAskWorkItemKey,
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
