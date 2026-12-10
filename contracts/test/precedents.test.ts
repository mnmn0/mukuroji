import { describe, expect, test } from 'bun:test'
import { AI_ASK_MAX_QUESTION_LENGTH, parsePrecedentSearchRequest } from '../src/index'

describe('parsePrecedentSearchRequest', () => {
  test('trims the question', () => {
    expect(parsePrecedentSearchRequest({ question: '  請求画面の移行 ' })).toEqual({ question: '請求画面の移行' })
  })

  test('rejects a missing, blank, or too long question and a non-object body', () => {
    expect(() => parsePrecedentSearchRequest(null)).toThrow(TypeError)
    expect(() => parsePrecedentSearchRequest([])).toThrow(TypeError)
    expect(() => parsePrecedentSearchRequest({})).toThrow(TypeError)
    expect(() => parsePrecedentSearchRequest({ question: '   ' })).toThrow(TypeError)
    expect(() => parsePrecedentSearchRequest({ question: 'a'.repeat(AI_ASK_MAX_QUESTION_LENGTH + 1) })).toThrow(TypeError)
  })
})
