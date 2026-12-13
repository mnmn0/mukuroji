import { describe, expect, test } from 'bun:test'
import {
  buildLoginRedirectPath,
  resolveSafeLoginReturnPath,
} from '../src/auth/model/loginReturnPath'

describe('resolveSafeLoginReturnPath', () => {
  test('accepts a same-origin public request path with URL state', () => {
    expect(resolveSafeLoginReturnPath('/request/opaque-token?locale=en#form')).toBe(
      '/request/opaque-token?locale=en#form',
    )
  })

  test('accepts the dedicated authenticated recovery path', () => {
    expect(resolveSafeLoginReturnPath('/security/recovery')).toBe(
      '/security/recovery',
    )
  })

  test('accepts the exact security settings return path with tab state', () => {
    expect(
      resolveSafeLoginReturnPath(
        '/settings/security?securityTab=privileged',
      ),
    ).toBe('/settings/security?securityTab=privileged')
  })

  test('preserves authenticated workspace context after fresh authentication', () => {
    expect(
      resolveSafeLoginReturnPath(
        '/home?teamId=core-team&workItemId=issue-34',
      ),
    ).toBe('/home?teamId=core-team&workItemId=issue-34')
    expect(
      resolveSafeLoginReturnPath(
        '/teams/core-team/issues?issueId=issue-34#activity',
      ),
    ).toBe('/teams/core-team/issues?issueId=issue-34#activity')
    expect(
      resolveSafeLoginReturnPath(
        '/projects/project-1/plan?teamId=core-team&issueId=34',
      ),
    ).toBe(
      '/projects/project-1/plan?teamId=core-team&issueId=34',
    )
  })

  test('rejects external, protocol-relative, and unrelated paths', () => {
    expect(resolveSafeLoginReturnPath('https://attacker.example/request/token')).toBe('/home')
    expect(resolveSafeLoginReturnPath('//attacker.example/request/token')).toBe('/home')
    expect(resolveSafeLoginReturnPath('/auth/sso/callback?code=secret')).toBe('/home')
    expect(resolveSafeLoginReturnPath('/request\\attacker.example/token')).toBe('/home')
  })

  test('uses home when no return path was provided', () => {
    expect(resolveSafeLoginReturnPath(null)).toBe('/home')
  })
})

describe('buildLoginRedirectPath', () => {
  test('carries allowed workspace locations to the login page', () => {
    expect(buildLoginRedirectPath('/home')).toBe('/?returnTo=%2Fhome')
    expect(buildLoginRedirectPath('/browse/PT-12')).toBe('/?returnTo=%2Fbrowse%2FPT-12')
    expect(buildLoginRedirectPath('/updates?feed=saved-1')).toBe('/?returnTo=%2Fupdates%3Ffeed%3Dsaved-1')
    expect(buildLoginRedirectPath('/documents/product-principles?context=comments')).toBe(
      '/?returnTo=%2Fdocuments%2Fproduct-principles%3Fcontext%3Dcomments',
    )
    expect(buildLoginRedirectPath('/teams/core-team/issues?issueId=issue-34#activity')).toBe(
      '/?returnTo=%2Fteams%2Fcore-team%2Fissues%3FissueId%3Dissue-34%23activity',
    )
  })

  test('round-trips through the login return path resolver', () => {
    for (const path of ['/home', '/home?teamId=core-team', '/help', '/share?title=Bug&text=Steps&url=https%3A%2F%2Fexample.com']) {
      const returnTo = new URL(buildLoginRedirectPath(path), 'https://mukuroji.invalid')
        .searchParams.get('returnTo')

      expect(resolveSafeLoginReturnPath(returnTo)).toBe(path)
    }
  })

  test('uses the plain login URL for paths the login page would not return to', () => {
    expect(buildLoginRedirectPath('/customers/customer-1')).toBe('/')
    expect(buildLoginRedirectPath('//evil.example/dashboard')).toBe('/')
    expect(buildLoginRedirectPath('/')).toBe('/')
  })
})

describe('connector OAuth callback secrets', () => {
  const callbackPath =
    '/settings/connectors/oauth-callback#state=v1.signed-state&code=provider-code'

  test('never carry the callback fragment into a login return path', () => {
    for (const path of [
      callbackPath,
      '/settings/connectors/oauth-callback/?x=1#state=v1.signed-state&cancelled=true',
      '/settings/connectors/oauth-callback',
      // The router matches paths case-insensitively, so letter case must not bypass this.
      '/Settings/Connectors/OAUTH-CALLBACK#state=v1.signed-state&code=provider-code',
    ]) {
      expect(resolveSafeLoginReturnPath(path)).toBe('/settings?developerSection=connectors')
    }
  })

  test('send a signed-out member to connector settings without the authorization code', () => {
    const redirect = buildLoginRedirectPath(callbackPath)

    expect(redirect).toBe(`/?returnTo=${encodeURIComponent('/settings?developerSection=connectors')}`)
    expect(redirect).not.toContain('provider-code')
    expect(redirect).not.toContain('signed-state')
  })
})

describe('Google Calendar callback secrets', () => {
  const callbackPath = '/settings/calendar-time-off/google-callback#state=pending-state&code=google-code'
  const restartPath = '/settings#settings-calendar-integration'

  test('never carry the callback fragment into a login return path', () => {
    for (const path of [
      callbackPath,
      '/settings/calendar-time-off/google-callback/#state=pending-state&cancelled=true',
      '/Settings/Calendar-Time-Off/GOOGLE-CALLBACK#state=pending-state&code=google-code',
      '/settings/calendar-time-off/%67oogle-callback#state=pending-state&code=google-code',
      '/settings/calendar-time-off%2Fgoogle-callback#state=pending-state&code=google-code',
    ]) {
      expect(resolveSafeLoginReturnPath(path)).toBe(restartPath)
    }
  })

  test('keep a path with malformed percent-encoding without throwing', () => {
    expect(() => resolveSafeLoginReturnPath('/settings/calendar-time-off/%E0%A4%A')).not.toThrow()
    expect(resolveSafeLoginReturnPath('/settings/calendar-time-off/%E0%A4%A')).not.toBe(restartPath)
  })

  test('send a signed-out member to the calendar settings without the authorization code', () => {
    const redirect = buildLoginRedirectPath(callbackPath)

    expect(redirect).toBe(`/?returnTo=${encodeURIComponent(restartPath)}`)
    expect(redirect).not.toContain('google-code')
    expect(redirect).not.toContain('pending-state')
  })
})
