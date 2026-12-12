import { describe, expect, test } from 'bun:test'
import {
  createPrecedentsBackState,
  readPrecedentsBackHref,
} from '../src/features/precedents/model/precedentsPath'

describe('readPrecedentsBackHref', () => {
  test('goes back to the precedent search with the question it was opened from', () => {
    const state = createPrecedentsBackState('/precedents', '?q=%E8%AB%8B%E6%B1%82')
    expect(readPrecedentsBackHref(state)).toBe('/precedents?q=%E8%AB%8B%E6%B1%82')
  })

  test('falls back to the empty search on a direct visit or any other path', () => {
    expect(readPrecedentsBackHref(undefined)).toBe('/precedents')
    expect(readPrecedentsBackHref({ precedentsBackHref: 42 })).toBe('/precedents')
    expect(readPrecedentsBackHref(createPrecedentsBackState('/settings', ''))).toBe('/precedents')
    expect(readPrecedentsBackHref({ precedentsBackHref: '/precedentsevil' })).toBe('/precedents')
  })
})
