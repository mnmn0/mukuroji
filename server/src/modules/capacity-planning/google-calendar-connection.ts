import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { CalendarReadWindow, CalendarTimeOffMember, CalendarTimeOffSourceReader } from './calendar-time-off-reading'
import { mapGoogleCalendarEvent } from './calendar-time-off-reading'
import { CapacityPlanningError } from './capacity-planning'
import type { CalendarTimeOffReadResult, MemberTimeOffService, StoredCalendarTimeOffEntry } from './member-time-off'

/** API path Google returns to after consent; the OAuth client must register it as a redirect URI. */
export const GOOGLE_CALENDAR_CALLBACK_PATH = '/api/public/calendar-time-off/google/callback'

/** Read-only scope over the member's events (ADR 0135). */
export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly'

/** Milliseconds a started connection stays open for its callback. */
const PENDING_TTL_MS = 10 * 60_000
/** Times a write retries after losing a revision race. */
const MAX_WRITE_ATTEMPTS = 3

/** OAuth client of the deployment that members connect their Google Calendar through. */
export type GoogleCalendarClientConfig = {
  /** OAuth client ID. */
  clientId: string
  /** OAuth client secret. */
  clientSecret: string
  /** Registered redirect URI; its path is {@link GOOGLE_CALENDAR_CALLBACK_PATH}. */
  redirectUri: string
  /** Workspace whose members may connect. */
  workspaceId: string
}

/** Source of the OAuth client; `undefined` means members cannot connect Google Calendar. */
export interface GoogleCalendarConfigSource {
  /**
   * Reads the OAuth client.
   *
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   */
  read(deadline?: number): Promise<GoogleCalendarClientConfig | undefined>
}

/** Encrypts a member's calendar credential, bound to the Workspace and member. */
export interface CalendarCredentialCipher {
  /**
   * Encrypts one value.
   *
   * @param plaintext - Value to protect.
   * @param workspaceId - Workspace bound into the ciphertext.
   * @param memberId - Member bound into the ciphertext.
   * @returns Opaque ciphertext safe to store.
   */
  encrypt(plaintext: string, workspaceId: string, memberId: string): Promise<string>
  /**
   * Decrypts a value encrypted for the same Workspace and member.
   *
   * @param ciphertext - Stored ciphertext.
   * @param workspaceId - Workspace the value was bound to.
   * @param memberId - Member the value was bound to.
   * @returns The plaintext.
   */
  decrypt(ciphertext: string, workspaceId: string, memberId: string): Promise<string>
}

/** A connection a member started and has not completed yet. */
export type PendingGoogleCalendarConnection = {
  /** SHA-256 of the state sent to Google, in hex; the state itself is not stored. */
  stateDigest: string
  /** Encrypted PKCE verifier. */
  codeVerifier: string
  /** When the connection can no longer be completed, in ISO 8601. */
  expiresAt: string
}

/** A member's connected Google account. */
export type GoogleCalendarCredential = {
  /** Encrypted refresh token. */
  refreshToken: string
  /** Address of the primary calendar, shown to the member. */
  accountName: string
  /** When the member connected, in ISO 8601. */
  connectedAt: string
}

/** One member's Google Calendar connection, stored once per Workspace member. */
export type GoogleCalendarCredentialRecord = {
  /** Owning Workspace. */
  workspaceId: string
  /** Workspace member. */
  memberId: string
  /** Connection being started, if any. */
  pending?: PendingGoogleCalendarConnection
  /** Connected account, if any. */
  credential?: GoogleCalendarCredential
  /** Optimistic concurrency revision; zero means never saved. */
  revision: number
}

/** Durable store of members' Google Calendar connections. */
export interface GoogleCalendarCredentialRepository {
  /** Reads one member's record, or an empty record. */
  get(workspaceId: string, memberId: string): Promise<GoogleCalendarCredentialRecord>
  /** Saves a record when its stored revision still equals `expectedRevision`. */
  save(record: GoogleCalendarCredentialRecord, expectedRevision: number): Promise<void>
}

/** Tokens Google returned for an authorization code. */
export type GoogleCalendarTokens = {
  /** Long-lived token to read later. */
  refreshToken: string
  /** Short-lived token for the reads right after connecting. */
  accessToken: string
}

/** Google OAuth and Calendar calls, replaced in tests. */
export interface GoogleCalendarApi {
  /**
   * Builds the consent page URL.
   *
   * @param config - OAuth client.
   * @param input - Signed state and PKCE challenge.
   * @returns The URL to open.
   */
  authorizationUrl(config: GoogleCalendarClientConfig, input: { state: string, codeChallenge: string }): string
  /**
   * Exchanges an authorization code.
   *
   * @throws GoogleCalendarApiError when Google refuses or cannot be reached.
   */
  exchangeCode(config: GoogleCalendarClientConfig, input: { code: string, codeVerifier: string, deadline: number }): Promise<GoogleCalendarTokens>
  /**
   * Gets an access token for a refresh token.
   *
   * @throws GoogleCalendarApiError `needs-reauth` when the grant was revoked.
   */
  refreshAccessToken(config: GoogleCalendarClientConfig, refreshToken: string, deadline: number | undefined): Promise<{ accessToken: string, expiresInSeconds: number }>
  /**
   * Reads the address of the primary calendar.
   *
   * @throws GoogleCalendarApiError when it cannot be read.
   */
  readAccountName(accessToken: string, deadline: number): Promise<string>
  /**
   * Reads every event of the primary calendar in the window.
   *
   * @throws GoogleCalendarApiError when a page cannot be read or pages are left.
   */
  listEvents(accessToken: string, window: CalendarReadWindow): Promise<unknown[]>
  /** Revokes a token, best effort within the deadline. */
  revoke(token: string, deadline: number): Promise<void>
}

/** Failure of a Google call, mapped to a calendar status. */
export class GoogleCalendarApiError extends Error {
  /** Calendar status the failure maps to. */
  readonly status: 'needs-reauth' | 'failed'

  /**
   * Creates the error.
   *
   * @param status - Calendar status the failure maps to.
   * @param message - Description without provider payload or tokens.
   */
  constructor(status: 'needs-reauth' | 'failed', message: string) {
    super(message)
    this.name = 'GoogleCalendarApiError'
    this.status = status
  }
}

/** Ports and options of {@link GoogleCalendarConnectionService}. */
export type GoogleCalendarConnectionPorts = {
  /** OAuth client source. */
  config: GoogleCalendarConfigSource
  /** Connection store. */
  repository: GoogleCalendarCredentialRepository
  /** Credential cipher. */
  cipher: CalendarCredentialCipher
  /** Google calls. */
  api: GoogleCalendarApi
  /** Time-off store, cleared of Google events on disconnect. */
  timeOff: Pick<MemberTimeOffService, 'forgetSource'>
  /** Clock. */
  now?: () => Date
  /** Random bytes, replaced in tests. */
  randomBytes?: (size: number) => Buffer
}

/**
 * Connects and disconnects members' own Google Calendars with OAuth (authorization code and PKCE).
 *
 * A started connection is kept on the member's record with the digest of its state, so only the
 * signed-in member who started it can complete it, once, within ten minutes.
 */
export class GoogleCalendarConnectionService {
  /** Ports. */
  private readonly ports: GoogleCalendarConnectionPorts
  /** Clock. */
  private readonly now: () => Date
  /** Random bytes. */
  private readonly random: (size: number) => Buffer

  /**
   * Creates the service.
   *
   * @param ports - Config, store, cipher, Google calls, and time-off store.
   */
  constructor(ports: GoogleCalendarConnectionPorts) {
    this.ports = ports
    this.now = ports.now ?? (() => new Date())
    this.random = ports.randomBytes ?? randomBytes
  }

  /**
   * Reports whether members of the Workspace can connect Google Calendar.
   *
   * @param workspaceId - Workspace identifier.
   * @returns Whether an OAuth client is registered for it; false when it cannot be read now.
   */
  async isConnectable(workspaceId: string): Promise<boolean> {
    try {
      return (await this.ports.config.read())?.workspaceId === workspaceId
    } catch {
      return false
    }
  }

  /**
   * Starts a connection, replacing one the member started earlier.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @returns The consent page to open.
   * @throws CapacityPlanningError 409 when the Workspace has no OAuth client.
   */
  async begin(workspaceId: string, memberId: string): Promise<{ authorizationUrl: string }> {
    const config = await this.requireConfig(workspaceId)
    const state = this.random(32).toString('base64url')
    const codeVerifier = this.random(48).toString('base64url')
    const pending: PendingGoogleCalendarConnection = {
      stateDigest: digest(state),
      codeVerifier: await this.ports.cipher.encrypt(codeVerifier, workspaceId, memberId),
      expiresAt: new Date(this.now().getTime() + PENDING_TTL_MS).toISOString(),
    }
    await this.update(workspaceId, memberId, (record) => ({ ...record, pending }))
    return {
      authorizationUrl: this.ports.api.authorizationUrl(config, {
        state,
        codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      }),
    }
  }

  /**
   * Completes the member's started connection. The started connection is used up first, so a
   * replayed callback fails.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @param input - State and code from Google; no code when the member cancelled.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @returns Whether an account was connected.
   * @throws CapacityPlanningError 400 when the state is unknown, used, expired, or another member's;
   * 502 when Google refuses the code.
   */
  async complete(
    workspaceId: string,
    memberId: string,
    input: { state: string, code?: string },
    deadline: number,
  ): Promise<{ connected: boolean }> {
    const config = await this.requireConfig(workspaceId)
    const record = await this.ports.repository.get(workspaceId, memberId)
    const pending = record.pending
    if (!pending || !sameDigest(pending.stateDigest, digest(input.state)) || Date.parse(pending.expiresAt) <= this.now().getTime()) {
      throw new CapacityPlanningError(400, 'GoogleCalendarConnectionExpired', 'The Google Calendar connection was not started here or has expired.')
    }
    // Using the state up before calling Google makes the callback single-use, even if the save of
    // the account below fails.
    const consumedRevision = record.revision + 1
    await this.ports.repository.save({
      workspaceId,
      memberId,
      ...(record.credential ? { credential: record.credential } : {}),
      revision: consumedRevision,
    }, record.revision)
    if (input.code === undefined) return { connected: false }
    const codeVerifier = await this.ports.cipher.decrypt(pending.codeVerifier, workspaceId, memberId)
    let tokens: GoogleCalendarTokens
    let accountName: string
    try {
      tokens = await this.ports.api.exchangeCode(config, { code: input.code, codeVerifier, deadline })
      accountName = await this.ports.api.readAccountName(tokens.accessToken, deadline)
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError)) throw error
      throw new CapacityPlanningError(502, 'GoogleCalendarConnectionFailed', 'Google did not accept the connection. Try again.')
    }
    const credential: GoogleCalendarCredential = {
      refreshToken: await this.ports.cipher.encrypt(tokens.refreshToken, workspaceId, memberId),
      accountName,
      connectedAt: this.now().toISOString(),
    }
    // The account is saved only over the record this attempt used up. A disconnect or a new
    // attempt while Google answered changed it, and this attempt must not connect the member again.
    try {
      await this.ports.repository.save({ workspaceId, memberId, credential, revision: consumedRevision + 1 }, consumedRevision)
    } catch (error) {
      if (!(error instanceof CapacityPlanningError && error.status === 409)) throw error
      // Google revokes the whole grant, not only this token, so the token is revoked only when
      // nothing else may hold the same grant: the one write since this attempt was a disconnect.
      // Another attempt shows as a second write even while it exchanges its code without a pending
      // connection left in the record.
      const current = await this.ports.repository.get(workspaceId, memberId)
      if (current.revision === consumedRevision + 1 && !current.credential && !current.pending) {
        await this.revokeQuietly(tokens.refreshToken, deadline)
      }
      throw new CapacityPlanningError(409, 'GoogleCalendarConnectionSuperseded', 'The Google Calendar connection changed while it was being completed. Try again.')
    }
    // Only an attempt that did replace the account drops the old account's events and fences its
    // reads still in flight, so a superseded attempt never touches the current account's events.
    // The fence is the new account's connection time rather than now: a read of the new account
    // may already have finished if this write's answer was slow, and must be kept. A read of the
    // old account that started after that time finds the account changed when it finishes and
    // writes nothing (see GoogleCalendarTimeOffReader).
    if (record.credential) await this.ports.timeOff.forgetSource(workspaceId, memberId, 'google-calendar', { disconnectedAt: credential.connectedAt })
    return { connected: true }
  }

  /**
   * Disconnects the member's Google Calendar: removes the stored token, drops the events read from
   * it, and revokes the token at Google (best effort).
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @param deadline - Epoch milliseconds by which the revocation must finish.
   */
  async disconnect(workspaceId: string, memberId: string, deadline: number): Promise<void> {
    // The record is emptied first, with a new revision rather than deleted, so the revision never
    // starts over and a connection completing meanwhile cannot save over it. The token revoked is
    // the one actually removed, even if a connection completed just before.
    const removed: { credential?: GoogleCalendarCredentialRecord['credential'] } = {}
    const emptied = await this.update(workspaceId, memberId, (current) => {
      removed.credential = current.credential
      return { workspaceId, memberId, revision: current.revision }
    })
    // Normally every read that started by now used the removed token. If the member connected
    // another account since, such as while the write's answer was slow, reads of that account may
    // have started already. Such a connection was saved after this write, and no read can use it
    // before it is saved, so its connection time separates the two: only reads that started before
    // it are dropped. A connection that is only being started holds no token yet, so every read so
    // far is dropped.
    const current = await this.ports.repository.get(workspaceId, memberId)
    const replacement = current.revision !== emptied ? current.credential : undefined
    await this.ports.timeOff.forgetSource(workspaceId, memberId, 'google-calendar', replacement ? { disconnectedAt: replacement.connectedAt } : {})
    if (!removed.credential) return
    let token: string | undefined
    try {
      token = await this.ports.cipher.decrypt(removed.credential.refreshToken, workspaceId, memberId)
    } catch (error) {
      console.warn(JSON.stringify({ message: 'The Google Calendar token could not be decrypted to revoke it.', error: error instanceof Error ? error.name : 'Unknown' }))
    }
    if (token === undefined) return
    // Google revokes the whole grant, which a connection the member started since, in another tab,
    // shares with the removed token. Any such start changes the record, so the token is revoked
    // only when the record is still the one this disconnect left; a connection started after this
    // check cannot reach Google's consent and back before the revocation is sent.
    if ((await this.ports.repository.get(workspaceId, memberId)).revision !== emptied) return
    await this.revokeQuietly(token, deadline)
  }

  /**
   * Revokes a refresh token at Google, logging instead of failing when Google refuses.
   *
   * @param refreshToken - Plain refresh token.
   * @param deadline - Epoch milliseconds by which Google must answer.
   */
  private async revokeQuietly(refreshToken: string, deadline: number): Promise<void> {
    try {
      await this.ports.api.revoke(refreshToken, deadline)
    } catch (error) {
      // The member can still remove access in their Google account.
      console.warn(JSON.stringify({ message: 'The Google Calendar token could not be revoked.', error: error instanceof Error ? error.name : 'Unknown' }))
    }
  }

  /**
   * Reads the OAuth client of the Workspace.
   *
   * @param workspaceId - Workspace identifier.
   * @returns The OAuth client.
   * @throws CapacityPlanningError 409 when there is none for the Workspace.
   */
  private async requireConfig(workspaceId: string): Promise<GoogleCalendarClientConfig> {
    const config = await this.ports.config.read()
    if (!config || config.workspaceId !== workspaceId) {
      throw new CapacityPlanningError(409, 'GoogleCalendarNotConfigured', 'Google Calendar cannot be connected in this Workspace.')
    }
    return config
  }

  /**
   * Applies a change to the member's record, retrying lost revision races.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   * @param change - Builds the next record from the current one.
   */
  private async update(
    workspaceId: string,
    memberId: string,
    change: (record: GoogleCalendarCredentialRecord) => GoogleCalendarCredentialRecord,
  ): Promise<number> {
    for (let attempt = 1; ; attempt += 1) {
      const record = await this.ports.repository.get(workspaceId, memberId)
      try {
        await this.ports.repository.save({ ...change(record), revision: record.revision + 1 }, record.revision)
        return record.revision + 1
      } catch (error) {
        if (!(error instanceof CapacityPlanningError && error.status === 409) || attempt >= MAX_WRITE_ATTEMPTS) throw error
      }
    }
  }
}

/**
 * Reads members' own Google Calendars with the refresh token they connected.
 */
export class GoogleCalendarTimeOffReader implements CalendarTimeOffSourceReader {
  /** Calendar this reader reads. */
  readonly source = 'google-calendar' as const
  /** OAuth client source. */
  private readonly config: GoogleCalendarConfigSource
  /** Connection store. */
  private readonly repository: GoogleCalendarCredentialRepository
  /** Credential cipher. */
  private readonly cipher: CalendarCredentialCipher
  /** Google calls. */
  private readonly api: GoogleCalendarApi

  /**
   * Creates the reader.
   *
   * @param ports - OAuth client source, connection store, cipher, and Google calls.
   */
  constructor(ports: { config: GoogleCalendarConfigSource, repository: GoogleCalendarCredentialRepository, cipher: CalendarCredentialCipher, api: GoogleCalendarApi }) {
    this.config = ports.config
    this.repository = ports.repository
    this.cipher = ports.cipher
    this.api = ports.api
  }

  /**
   * Reads a member's Google Calendar time off.
   *
   * @param workspaceId - Workspace of the member.
   * @param member - Member to read.
   * @param window - Range of instants to read.
   * @returns The read result; `'not-connected'` when the member has not connected Google Calendar;
   * `undefined` when the OAuth client cannot be read now, or when the member disconnected or
   * connected another account during the read.
   */
  async read(workspaceId: string, member: CalendarTimeOffMember, window: CalendarReadWindow): Promise<CalendarTimeOffReadResult | 'not-connected' | undefined> {
    const credential = (await this.repository.get(workspaceId, member.memberId)).credential
    if (!credential) return 'not-connected'
    let config: GoogleCalendarClientConfig | undefined
    try {
      config = await this.config.read(window.deadline)
    } catch (error) {
      console.warn(JSON.stringify({ message: 'The Google Calendar secret cannot be read now.', error: error instanceof Error ? error.name : 'Unknown' }))
      return undefined
    }
    // A removed or re-pointed OAuth client cannot use the member's token any more.
    if (!config || config.workspaceId !== workspaceId) return { status: 'needs-reauth', accountName: credential.accountName, entries: [] }
    let result: CalendarTimeOffReadResult
    try {
      const refreshToken = await this.cipher.decrypt(credential.refreshToken, workspaceId, member.memberId)
      const { accessToken } = await this.api.refreshAccessToken(config, refreshToken, window.deadline)
      const entries: StoredCalendarTimeOffEntry[] = []
      for (const event of await this.api.listEvents(accessToken, window)) {
        const entry = mapGoogleCalendarEvent(event)
        if (entry) entries.push(entry)
      }
      result = { status: 'connected', accountName: credential.accountName, entries }
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError)) throw error
      result = { status: error.status, accountName: credential.accountName, entries: [] }
    }
    // The member may have disconnected or connected another account while Google answered. The
    // result then belongs to an account that is no longer connected and is not written; whatever
    // changed the account also dropped its events or reads the new account itself.
    if ((await this.repository.get(workspaceId, member.memberId)).credential?.connectedAt !== credential.connectedAt) return undefined
    return result
  }
}

/** In-memory connection store for tests and local runs. */
export class InMemoryGoogleCalendarCredentialRepository implements GoogleCalendarCredentialRepository {
  /** Records by Workspace and member. */
  private readonly records = new Map<string, GoogleCalendarCredentialRecord>()

  /** Reads one member's record, or an empty record. */
  async get(workspaceId: string, memberId: string): Promise<GoogleCalendarCredentialRecord> {
    const record = this.records.get(`${workspaceId}\u0000${memberId}`)
    return record ? structuredClone(record) : { workspaceId, memberId, revision: 0 }
  }

  /** Saves a record with a revision condition. */
  async save(record: GoogleCalendarCredentialRecord, expectedRevision: number): Promise<void> {
    const key = `${record.workspaceId}\u0000${record.memberId}`
    if ((this.records.get(key)?.revision ?? 0) !== expectedRevision) throw googleCalendarRevisionConflict()
    this.records.set(key, structuredClone(record))
  }
}

/**
 * Returns the error of a lost revision race on a connection record.
 *
 * @returns A 409 capacity-planning error.
 */
export function googleCalendarRevisionConflict(): CapacityPlanningError {
  return new CapacityPlanningError(409, 'GoogleCalendarConnectionConflict', 'The Google Calendar connection was changed by another request.')
}

/**
 * Hashes a state for storage.
 *
 * @param state - State sent to Google.
 * @returns SHA-256 in hex.
 */
function digest(state: string): string {
  return createHash('sha256').update(state).digest('hex')
}

/**
 * Compares two hex digests in constant time.
 *
 * @param left - Stored digest.
 * @param right - Digest of the returned state.
 * @returns Whether they are equal.
 */
function sameDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}
