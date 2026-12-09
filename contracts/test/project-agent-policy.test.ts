import { describe, expect, test } from 'bun:test'
import { isAgentRunRuntime } from '../src/agent-runs'
import {
  isProjectAgentRuntimeAllowed,
  parseUpdateProjectAgentPolicyRequest,
  readProjectAgentPolicyRuntimes,
} from '../src/project-agent-policy'

describe('readProjectAgentPolicyRuntimes', () => {
  test('puts the runtimes in contract order and accepts an empty allowlist', () => {
    expect(readProjectAgentPolicyRuntimes(['other', 'codex', 'claude-code'])).toEqual(['claude-code', 'codex', 'other'])
    expect(readProjectAgentPolicyRuntimes([])).toEqual([])
  })

  test('rejects unknown runtimes, repeats, over-long lists, and non-lists', () => {
    for (const invalid of [
      ['cursor'],
      ['codex', 'codex'],
      ['claude-code', 'codex', 'kiro', 'other', 'other'],
      'codex',
      null,
      undefined,
      { 0: 'codex' },
    ]) {
      expect(() => readProjectAgentPolicyRuntimes(invalid)).toThrow(TypeError)
    }
  })
})

describe('parseUpdateProjectAgentPolicyRequest', () => {
  test('reads a save of the first policy', () => {
    expect(parseUpdateProjectAgentPolicyRequest({ expectedRevision: 0, allowedRuntimes: ['kiro', 'codex'] }))
      .toEqual({ expectedRevision: 0, allowedRuntimes: ['codex', 'kiro'] })
  })

  test('rejects unknown fields and an invalid revision', () => {
    for (const invalid of [
      { expectedRevision: 0, allowedRuntimes: [], canEdit: true },
      { expectedRevision: -1, allowedRuntimes: [] },
      { expectedRevision: 1.5, allowedRuntimes: [] },
      { expectedRevision: '1', allowedRuntimes: [] },
      { allowedRuntimes: [] },
      { expectedRevision: 0 },
      [],
      null,
    ]) {
      expect(() => parseUpdateProjectAgentPolicyRequest(invalid)).toThrow(TypeError)
    }
  })
})

describe('isProjectAgentRuntimeAllowed', () => {
  test('treats an empty allowlist as every runtime', () => {
    expect(isProjectAgentRuntimeAllowed({ allowedRuntimes: [] }, 'codex')).toBe(true)
    expect(isProjectAgentRuntimeAllowed({ allowedRuntimes: ['codex'] }, 'codex')).toBe(true)
    expect(isProjectAgentRuntimeAllowed({ allowedRuntimes: ['codex'] }, 'claude-code')).toBe(false)
  })
})

describe('isAgentRunRuntime', () => {
  test('accepts only the contract runtimes', () => {
    expect(isAgentRunRuntime('claude-code')).toBe(true)
    expect(isAgentRunRuntime('cursor')).toBe(false)
    expect(isAgentRunRuntime(1)).toBe(false)
  })
})
