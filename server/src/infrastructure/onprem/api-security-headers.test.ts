import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { withApiSecurityHeaders } from './api-security-headers'

test('adds the headers and keeps the status, body, and cookies', async () => {
  const headers = new Headers({ 'Content-Type': 'application/json', 'X-Frame-Options': 'SAMEORIGIN' })
  headers.append('Set-Cookie', 'a=1')
  headers.append('Set-Cookie', 'b=2')
  const response = withApiSecurityHeaders(new Response('{"ok":true}', { status: 201, headers }))
  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({ ok: true })
  expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(withApiSecurityHeaders(new Response(null, { status: 204 })).status).toBe(204)
})

test('uses the API policy that CloudFront sends on AWS', () => {
  const source = readFileSync(new URL('../../../../cdk/lib/subsystems/web-response-headers.ts', import.meta.url), 'utf8')
  const block = /API_CONTENT_SECURITY_POLICY = \[([^\]]*)\]/.exec(source)?.[1] ?? ''
  const expected = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]).join('; ')
  expect(withApiSecurityHeaders(new Response('')).headers.get('content-security-policy')).toBe(expected)
})
