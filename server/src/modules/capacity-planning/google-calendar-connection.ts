import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { CalendarNotConnected, CalendarReadWindow, CalendarTimeOffMember, CalendarTimeOffSourceReader } from './calendar-time-off-reading'
import { mapGoogleCalendarEvent } from './calendar-time-off-reading'
import { CapacityPlanningError } from './capacity-planning'
import { calendarTimeOffRevisionConflict, type CalendarTimeOffReadResult, type InMemoryMemberTimeOffRepository, type MemberTimeOffService, type MemberTimeOffWrite, type StoredCalendarTimeOffEntry } from './member-time-off'

/**
 * Condition that the member is still an active Workspace member, checked in the same write as their
 * account. The composition builds it from the Workspace member it read; the application only hands
 * it to the store, whose adapter knows and checks its shape.
 */
export type GoogleCalendarMemberCondition = {
  /** Store-specific check, opaque to the application. */
  readonly check: unknown
}

/** Writes saved in the same transaction as a member's Google Calendar connection record. */
export type GoogleCalendarCredentialSaveOptions = {
  /** Condition that the member is still active. */
  memberCondition?: GoogleCalendarMemberCondition
  /** The member's time-off record with the older accounts forgotten, saved only over its revision. */
  timeOff?: MemberTimeOffWrite
}

/** API path Google returns to after consent; the OAuth client must register it as a redirect URI. */
export const GOOGLE_CALENDAR_CALLBACK_PATH = '/api/public/calendar-time-off/google/callback'

/** Read-only scope over the member's events (ADR 0135). */
export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly'

/** Milliseconds a started connection stays open for its callback. */
const PENDING_TTL_MS = 10 * 60_000
/**
 * Milliseconds a connection that could not be saved keeps to revoke its token, even when Google used
 * up the connection's own deadline: the token cannot be reached again once the attempt ends. A
 * disconnect gives the revocation of the token it removed the same time, within its own deadline.
 */
const UNSAVED_REVOKE_MS = 3_000
/** Times a write retries after losing a revision race. */
const MAX_WRITE_ATTEMPTS = 3

/** What a warning carries to match it to the request that logged it. */
type LogContext = {
  /** Correlation ID of the request, if it sent one. */
  readonly correlationId?: string
}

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
   * @returns The OAuth client, or `undefined` when none is configured, so members cannot connect.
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
  /** Name of the primary calendar (its title, which the member can rename), shown to the member. */
  accountName: string
  /** When the member connected, in ISO 8601. */
  connectedAt: string
  /**
   * Revision of the record this account was saved at. It only grows, so each account the member
   * connects gets a newer generation, and reads carry it to tell an older account's reads apart.
   */
  generation: number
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
  /**
   * Set when the record was last written by a disconnect. Every connection attempt that used up its
   * started connection before then can no longer be saved, so no account may share the grant of a
   * removed token while this is set.
   */
  disconnected?: true
  /** Optimistic concurrency revision; zero means never saved. */
  revision: number
}

/** Durable store of members' Google Calendar connections. */
export interface GoogleCalendarCredentialRepository {
  /**
   * Reads one member's record with a strongly consistent read.
   *
   * @param workspaceId - Owning Workspace.
   * @param memberId - Workspace member.
   * @returns The stored record, or an empty record at revision zero.
   */
  get(workspaceId: string, memberId: string): Promise<GoogleCalendarCredentialRecord>
  /**
   * Saves a record when the stored one is still at `expectedRevision`.
   *
   * @param record - Next record; its `revision` is the one stored with it.
   * @param expectedRevision - Revision of the stored record this write is based on; zero means none.
   * @param options - Member condition checked, and time-off record saved, in the same transaction.
   * @throws CapacityPlanningError 409 `GoogleCalendarConnectionConflict` when the stored revision
   * differs; 409 `CalendarTimeOffRevisionConflict` when the time-off record changed; 403
   * `GoogleCalendarConnectionForbidden` when the member condition no longer holds.
   */
  save(record: GoogleCalendarCredentialRecord, expectedRevision: number, options?: GoogleCalendarCredentialSaveOptions): Promise<void>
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
   * @param config - OAuth client.
   * @param input - Code, the PKCE verifier it was started with, and the epoch milliseconds by which
   *   Google must answer.
   * @returns The refresh and access tokens.
   * @throws GoogleCalendarApiError when Google refuses or cannot be reached.
   */
  exchangeCode(config: GoogleCalendarClientConfig, input: { code: string, codeVerifier: string, deadline: number }): Promise<GoogleCalendarTokens>
  /**
   * Gets an access token for a refresh token.
   *
   * @param config - OAuth client.
   * @param refreshToken - Plain refresh token.
   * @param deadline - Epoch milliseconds by which Google must answer, if any.
   * @returns The access token and how many seconds it stays valid.
   * @throws GoogleCalendarApiError `needs-reauth` when the grant was revoked.
   */
  refreshAccessToken(config: GoogleCalendarClientConfig, refreshToken: string, deadline: number | undefined): Promise<{ accessToken: string, expiresInSeconds: number }>
  /**
   * Reads the name of the primary calendar.
   *
   * @param accessToken - Access token of the account.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @returns The calendar's name.
   * @throws GoogleCalendarApiError when it cannot be read.
   */
  readAccountName(accessToken: string, deadline: number): Promise<string>
  /**
   * Reads every event of the primary calendar in the window.
   *
   * @param accessToken - Access token of the account.
   * @param window - Range of instants to read and the deadline of the whole read.
   * @returns The raw events that overlap the window, from every page.
   * @throws GoogleCalendarApiError when a page cannot be read or pages are left.
   */
  listEvents(accessToken: string, window: CalendarReadWindow): Promise<unknown[]>
  /**
   * Revokes a token, best effort within the deadline.
   *
   * @param token - Plain refresh token.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @throws GoogleCalendarApiError when Google refuses or cannot be reached.
   */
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
  /** Time-off store, cleared of an account's Google events when it is disconnected or replaced. */
  timeOff: Pick<MemberTimeOffService, 'planForgetGeneration'>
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
   * Reads the account the member has connected now.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @returns The account's calendar name, or `undefined` when none is connected.
   */
  async readConnectedAccount(workspaceId: string, memberId: string): Promise<{ accountName: string } | undefined> {
    const credential = (await this.ports.repository.get(workspaceId, memberId)).credential
    return credential ? { accountName: credential.accountName } : undefined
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
    await this.update(workspaceId, memberId, (record) => ({
      workspaceId,
      memberId,
      ...(record.credential ? { credential: record.credential } : {}),
      pending,
      revision: record.revision,
    }))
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
   * @param options - `activeMember` reads, once Google has answered, whether the member is still
   *   active, and the condition that keeps them so until the account is written: `undefined` when
   *   they are not, and no condition where the store cannot check one. `correlationId` is logged
   *   with every warning of the connection.
   * @returns Whether an account was connected, and its calendar name and generation when it was;
   *   also when the account was saved but the answer of its write was lost.
   * @throws CapacityPlanningError 400 when the state is unknown, used, expired, or another member's;
   * 403 when the member lost access while Google answered; 502 when Google refuses the code.
   */
  async complete(
    workspaceId: string,
    memberId: string,
    input: { state: string, code?: string },
    deadline: number,
    options: { activeMember?: () => Promise<{ condition?: GoogleCalendarMemberCondition } | undefined>, correlationId?: string } = {},
  ): Promise<{ connected: boolean, accountName?: string, generation?: number }> {
    const log = logContext(options.correlationId)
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
    try {
      tokens = await this.ports.api.exchangeCode(config, { code: input.code, codeVerifier, deadline })
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError)) throw error
      throw googleCalendarConnectionFailed()
    }
    // Google issued a token from here on; any failure before it is saved revokes it when nothing
    // else may share its grant, and keeps the original error.
    let prepared: { accountName: string, credential: GoogleCalendarCredential, memberCondition?: GoogleCalendarMemberCondition }
    try {
      prepared = await this.prepareCredential(workspaceId, memberId, tokens, consumedRevision + 1, deadline, options.activeMember)
    } catch (error) {
      await this.revokeUnsavedQuietly(workspaceId, memberId, consumedRevision, tokens.refreshToken, deadline, log)
      throw error
    }
    const { accountName, credential, memberCondition } = prepared
    const generation = credential.generation
    // The account is saved only over the record this attempt used up. A disconnect or a new
    // attempt while Google answered changed it, and this attempt must not connect the member again;
    // the account connected now, and the events read from it, then stay as they are. Every older
    // account's events are dropped and its reads fenced in the same transaction, whether the old
    // account is replaced now or was removed by an earlier disconnect, so no read of
    // an older account is written once the new one is connected; reads of the new account carry a
    // newer generation and are kept.
    for (let attempt = 1; ; attempt += 1) {
      try {
        const timeOff = await this.ports.timeOff.planForgetGeneration(workspaceId, memberId, 'google-calendar', consumedRevision)
        await this.ports.repository.save({ workspaceId, memberId, credential, revision: generation }, consumedRevision, {
          ...(memberCondition ? { memberCondition } : {}),
          ...(timeOff ? { timeOff } : {}),
        })
        return { connected: true, accountName, generation }
      } catch (error) {
        // A read stored meanwhile changed the time-off record, or another transaction was writing
        // the same items; nothing was written, and the fence is built again from the record.
        if ((isCalendarTimeOffConflict(error) || isTransactionConflict(error)) && attempt < MAX_WRITE_ATTEMPTS) continue
        if (!(error instanceof CapacityPlanningError && error.code === 'GoogleCalendarConnectionConflict')) {
          // A refused member condition, a time-off record that kept changing, or a write whose outcome
          // is unknown: the token is revoked when the record shows that nothing was saved and no
          // other account may share the grant. A write whose answer was lost but which the record
          // shows saved connected the member, and is answered as connected.
          const saved = await this.revokeUnsavedQuietly(workspaceId, memberId, consumedRevision, tokens.refreshToken, deadline, log, generation)
          if (saved) return { connected: true, accountName, generation }
          throw error
        }
        // Google revokes the whole grant, not only this token, so the token is revoked only when
        // nothing else may hold the same grant: the last write was a disconnect, which no attempt
        // started before it can save over, and nothing was connected or started since.
        // The conflict is settled either way, so a failed check only skips the revocation.
        let revocable = false
        try {
          revocable = await this.onlyDisconnectedSince(workspaceId, memberId)
        } catch (checkError) {
          console.warn(JSON.stringify({ message: 'The Google Calendar connection could not be read to revoke a superseded token.', ...log, error: checkError instanceof Error ? checkError.name : 'Unknown' }))
        }
        if (revocable) await this.revokeQuietly(tokens.refreshToken, this.revokeDeadline(deadline), log)
        throw new CapacityPlanningError(409, 'GoogleCalendarConnectionSuperseded', 'The Google Calendar connection changed while it was being completed. Try again.')
      }
    }
  }

  /**
   * Builds the account to save from the tokens Google issued, and checks that the member may still
   * keep it.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @param tokens - Tokens Google issued for the code.
   * @param generation - Generation of the account: one more than the revision the attempt left.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @param activeMember - Reads whether the member is still active, and the condition of the write.
   * @returns The account's calendar name, the encrypted account, and the member condition of the write.
   * @throws CapacityPlanningError 502 when Google refuses to name the account; 403 when the member
   * lost access while Google answered.
   */
  private async prepareCredential(
    workspaceId: string,
    memberId: string,
    tokens: GoogleCalendarTokens,
    generation: number,
    deadline: number,
    activeMember: (() => Promise<{ condition?: GoogleCalendarMemberCondition } | undefined>) | undefined,
  ): Promise<{ accountName: string, credential: GoogleCalendarCredential, memberCondition?: GoogleCalendarMemberCondition }> {
    let accountName: string
    try {
      accountName = await this.ports.api.readAccountName(tokens.accessToken, deadline)
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError)) throw error
      throw googleCalendarConnectionFailed()
    }
    const credential: GoogleCalendarCredential = {
      refreshToken: await this.ports.cipher.encrypt(tokens.refreshToken, workspaceId, memberId),
      accountName,
      connectedAt: this.now().toISOString(),
      generation,
    }
    // Access was checked before Google was called and is checked again, in the same write as the
    // account, so a member who lost it while Google answered or while the account is written keeps
    // nothing.
    if (!activeMember) return { accountName, credential }
    const active = await activeMember()
    if (!active) throw googleCalendarConnectionForbidden()
    return { accountName, credential, ...(active.condition ? { memberCondition: active.condition } : {}) }
  }

  /**
   * Gives the revocation of a token that could not be saved its own short time, so it can still be
   * sent when Google used up the connection's deadline.
   *
   * @param deadline - Deadline of the connection.
   * @returns The later of that deadline and a short time from now.
   */
  private revokeDeadline(deadline: number): number {
    return Math.max(deadline, this.now().getTime() + UNSAVED_REVOKE_MS)
  }

  /**
   * Reports whether the member's record was last written by a disconnect and holds nothing since:
   * every attempt that used up its started connection before then can no longer be saved, so no
   * account may share the grant of a token those attempts or the disconnect hold.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   * @returns Whether a token those writes left behind may be revoked.
   */
  private async onlyDisconnectedSince(workspaceId: string, memberId: string): Promise<boolean> {
    return isOnlyDisconnected(await this.ports.repository.get(workspaceId, memberId))
  }

  /**
   * Revokes the token of an attempt that saved nothing, only when no other connection may share its
   * grant: Google revokes the whole grant, which a connected account shares when the member chose the
   * same Google account again, and which another attempt or a connection completed since may share
   * too. The stored name is a calendar title the member can rename, so it cannot tell accounts
   * apart; the token is revoked only when the record is still the one this attempt left and holds
   * no account at all, or when the last write was a disconnect and nothing was started or connected
   * since.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   * @param consumedRevision - Revision this attempt left when it used up the started connection.
   * @param refreshToken - Plain refresh token.
   * @param deadline - Deadline of the connection; the revocation gets a short time of its own past it
   *   (see {@link revokeDeadline}), counted from after the record read.
   * @param log - What the warnings carry to match them to the request.
   * @param generation - Generation of the account this attempt wrote, when it wrote one.
   * @returns True when the record shows the account of that generation saved, as after a write whose
   *   answer was lost; the token is then kept.
   */
  private async revokeUnsavedQuietly(
    workspaceId: string,
    memberId: string,
    consumedRevision: number,
    refreshToken: string,
    deadline: number,
    log: LogContext,
    generation?: number,
  ): Promise<boolean> {
    let current: GoogleCalendarCredentialRecord
    try {
      current = await this.ports.repository.get(workspaceId, memberId)
    } catch (error) {
      // Without the record it is unknown whether the token was saved, so it is kept.
      console.warn(JSON.stringify({ message: 'The Google Calendar connection could not be read to revoke an unsaved token.', ...log, error: error instanceof Error ? error.name : 'Unknown' }))
      return false
    }
    // Only this attempt writes its generation, over the revision it used up, so the record shows the
    // account saved while that write is still the last one.
    if (generation !== undefined && current.revision === generation && current.credential?.generation === generation) return true
    // Also revoked when the member disconnected meanwhile and nothing was started or connected since:
    // the disconnect could not revoke this token, which it never saw.
    if (!isOnlyDisconnected(current) && (current.revision !== consumedRevision || current.credential)) return false
    // The revocation's own time starts after the record read, so a slow read does not use it up.
    await this.revokeQuietly(refreshToken, this.revokeDeadline(deadline), log)
    return false
  }

  /**
   * Disconnects the member's Google Calendar: removes the stored token and drops the events read
   * from it in one transaction, then asks Google to revoke the token. The revocation is best effort
   * and only logged when Google refuses it or does not answer in time.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - The signed-in member.
   * @param deadline - Epoch milliseconds by which the whole disconnect must finish; the revocation
   *   gets a short time of its own once it is known to be revocable, up to this deadline.
   * @param options - `correlationId` is logged with every warning of the disconnect.
   */
  async disconnect(workspaceId: string, memberId: string, deadline: number, options: { correlationId?: string } = {}): Promise<void> {
    const log = logContext(options.correlationId)
    // The record is emptied with a new revision rather than deleted, so the revision never starts
    // over and a connection completing meanwhile cannot save over it. Every account saved before
    // this write has an older generation than its revision, and any account connected later a newer
    // one; so the reads of the removed account are dropped and fenced in the same transaction, and
    // those of a newer account kept. The token revoked is the one this write actually removed.
    let removedCredential: GoogleCalendarCredential | undefined
    for (let attempt = 1; ; attempt += 1) {
      const record = await this.ports.repository.get(workspaceId, memberId)
      const revision = record.revision + 1
      const timeOff = await this.ports.timeOff.planForgetGeneration(workspaceId, memberId, 'google-calendar', revision)
      try {
        await this.ports.repository.save({ workspaceId, memberId, disconnected: true, revision }, record.revision, timeOff ? { timeOff } : {})
        removedCredential = record.credential
        break
      } catch (error) {
        // A write whose answer was lost may have been saved: the record then shows this disconnect,
        // or a later one, and nothing connected or started since. Either way the account this write
        // read is no longer stored, and its token is still revoked, which no retried or later
        // disconnect could do: they read the emptied record.
        if (await this.showsDisconnect(workspaceId, memberId, revision)) {
          removedCredential = record.credential
          break
        }
        // A lost revision race, a time-off record changed meanwhile, or another transaction writing
        // the same items wrote nothing, and the disconnect is built again from the records.
        const retryable = isCalendarTimeOffConflict(error) || isTransactionConflict(error) || (error instanceof CapacityPlanningError && error.code === 'GoogleCalendarConnectionConflict')
        if (!retryable || attempt >= MAX_WRITE_ATTEMPTS) throw error
      }
    }
    await this.revokeRemoved(workspaceId, memberId, removedCredential, deadline, log)
  }

  /**
   * Reports whether the member's record now shows a disconnect saved at or after the given revision,
   * with nothing connected or started since, as after a disconnect whose answer was lost, even when
   * another disconnect followed it; a record that cannot be read shows none.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   * @param revision - Revision the disconnect wrote.
   * @returns True when the record is at that revision or later and holds only the disconnect mark.
   */
  private async showsDisconnect(workspaceId: string, memberId: string, revision: number): Promise<boolean> {
    try {
      const current = await this.ports.repository.get(workspaceId, memberId)
      return current.revision >= revision && isOnlyDisconnected(current)
    } catch {
      return false
    }
  }

  /**
   * Revokes the token a disconnect removed, unless a connection was started since.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberId - Member identifier.
   * @param removedCredential - Account the disconnect removed, if any.
   * @param deadline - Epoch milliseconds by which the disconnect must finish.
   * @param log - What the warnings carry to match them to the request.
   */
  private async revokeRemoved(
    workspaceId: string,
    memberId: string,
    removedCredential: GoogleCalendarCredential | undefined,
    deadline: number,
    log: LogContext,
  ): Promise<void> {
    if (!removedCredential) return
    let token: string | undefined
    try {
      token = await this.ports.cipher.decrypt(removedCredential.refreshToken, workspaceId, memberId)
    } catch (error) {
      console.warn(JSON.stringify({ message: 'The Google Calendar token could not be decrypted to revoke it.', ...log, error: error instanceof Error ? error.name : 'Unknown' }))
    }
    if (token === undefined) return
    // Google revokes the whole grant, which a connection the member started since, in another tab,
    // shares with the removed token. Any such start clears the disconnect's mark, so the token is
    // revoked only while the last write was a disconnect, this one or another one sent at the same
    // time; a connection started after this check cannot reach Google's consent and back before the
    // revocation is sent. The disconnect itself is done here, so a failed check only skips the
    // revocation.
    let revocable: boolean
    try {
      revocable = await this.onlyDisconnectedSince(workspaceId, memberId)
    } catch (error) {
      console.warn(JSON.stringify({ message: 'The Google Calendar connection could not be read to revoke a removed token.', ...log, error: error instanceof Error ? error.name : 'Unknown' }))
      return
    }
    // The revocation's own time starts once it is known to be revocable, so the save, the decryption
    // and the check before it do not use it up; it still ends with the request.
    if (revocable) await this.revokeQuietly(token, Math.min(deadline, this.now().getTime() + UNSAVED_REVOKE_MS), log)
  }

  /**
   * Revokes a refresh token at Google, logging instead of failing when Google refuses.
   *
   * @param refreshToken - Plain refresh token.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @param log - What the warning carries to match it to the request.
   */
  private async revokeQuietly(refreshToken: string, deadline: number, log: LogContext): Promise<void> {
    try {
      await this.ports.api.revoke(refreshToken, deadline)
    } catch (error) {
      // The member can still remove access in their Google account.
      console.warn(JSON.stringify({ message: 'The Google Calendar token could not be revoked.', ...log, error: error instanceof Error ? error.name : 'Unknown' }))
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
 * Reports whether a record was last written by a disconnect and holds nothing since.
 *
 * @param record - The member's stored record.
 * @returns True when the record carries the disconnect mark and no account or started connection.
 */
function isOnlyDisconnected(record: GoogleCalendarCredentialRecord): boolean {
  return record.disconnected === true && !record.credential && !record.pending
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
   * @returns The read result; not connected, with the revision of the empty record, when the member
   * has not connected Google Calendar; `undefined` when the connection or the OAuth client cannot be read now, or when the member disconnected or
   * connected another account during the read.
   */
  async read(workspaceId: string, member: CalendarTimeOffMember, window: CalendarReadWindow): Promise<CalendarTimeOffReadResult | CalendarNotConnected | undefined> {
    let record: GoogleCalendarCredentialRecord
    try {
      record = await this.repository.get(workspaceId, member.memberId)
    } catch (error) {
      // Whether the member connected is unknown, so nothing is stored: a failure saved here would
      // show a disconnected member as connected until the next read.
      console.warn(JSON.stringify({
        message: 'The Google Calendar connection could not be read.',
        ...(window.correlationId === undefined ? {} : { correlationId: window.correlationId }),
        error: error instanceof Error ? error.name : 'Unknown',
      }))
      return undefined
    }
    const credential = record.credential
    if (!credential) return { status: 'not-connected', generationThrough: record.revision }
    let config: GoogleCalendarClientConfig | undefined
    try {
      config = await this.config.read(window.deadline)
    } catch (error) {
      console.warn(JSON.stringify({
        message: 'The Google Calendar secret cannot be read now.',
        ...(window.correlationId === undefined ? {} : { correlationId: window.correlationId }),
        error: error instanceof Error ? error.name : 'Unknown',
      }))
      return undefined
    }
    // A removed or re-pointed OAuth client cannot use the member's token any more.
    if (!config || config.workspaceId !== workspaceId) return { status: 'needs-reauth', accountName: credential.accountName, entries: [], generation: credential.generation }
    let result: CalendarTimeOffReadResult
    try {
      const refreshToken = await decryptRefreshToken(this.cipher, workspaceId, member.memberId, credential.refreshToken, window.correlationId)
      const { accessToken } = await this.api.refreshAccessToken(config, refreshToken, window.deadline)
      const entries: StoredCalendarTimeOffEntry[] = []
      for (const event of await this.api.listEvents(accessToken, window)) {
        const entry = mapGoogleCalendarEvent(event)
        if (entry) entries.push(entry)
      }
      result = { status: 'connected', accountName: credential.accountName, entries, generation: credential.generation }
    } catch (error) {
      if (!(error instanceof GoogleCalendarApiError)) throw error
      result = { status: error.status, accountName: credential.accountName, entries: [], generation: credential.generation }
    }
    // The member may have disconnected or connected another account while Google answered. The
    // result then belongs to an account that is no longer connected and is not written; whatever
    // changed the account also dropped its events or reads the new account itself. A change that
    // lands after this check is caught by the generation the result carries.
    let current: GoogleCalendarCredentialRecord
    try {
      current = await this.repository.get(workspaceId, member.memberId)
    } catch (error) {
      // Whether the account is still connected is unknown: the read is reported as a failure of
      // this account, with its generation, so it shows as failed while the account stays connected
      // and is refused when it was removed.
      console.warn(JSON.stringify({
        message: 'The Google Calendar connection could not be read again after a read.',
        ...(window.correlationId === undefined ? {} : { correlationId: window.correlationId }),
        error: error instanceof Error ? error.name : 'Unknown',
      }))
      return { status: 'failed', accountName: credential.accountName, entries: [], generation: credential.generation }
    }
    if (current.credential?.generation !== credential.generation) return undefined
    return result
  }
}

/**
 * Decrypts a stored refresh token for a read.
 *
 * @param cipher - Credential cipher.
 * @param workspaceId - Workspace of the member.
 * @param memberId - Member whose token it is.
 * @param ciphertext - Stored refresh token.
 * @param correlationId - Correlation ID of the request that started the read, if any.
 * @returns The plain refresh token.
 * @throws GoogleCalendarApiError `failed` when it cannot be decrypted, so the read reports a failure
 * of this account, with its generation, rather than an unknown error.
 */
async function decryptRefreshToken(cipher: CalendarCredentialCipher, workspaceId: string, memberId: string, ciphertext: string, correlationId: string | undefined): Promise<string> {
  try {
    return await cipher.decrypt(ciphertext, workspaceId, memberId)
  } catch (error) {
    console.warn(JSON.stringify({
      message: 'The Google Calendar token could not be decrypted to read.',
      ...(correlationId === undefined ? {} : { correlationId }),
      error: error instanceof Error ? error.name : 'Unknown',
    }))
    throw new GoogleCalendarApiError('failed', 'The Google Calendar token could not be decrypted.')
  }
}

/** In-memory connection store for tests and local runs. */
export class InMemoryGoogleCalendarCredentialRepository implements GoogleCalendarCredentialRepository {
  /** Records by Workspace and member. */
  private readonly records = new Map<string, GoogleCalendarCredentialRecord>()
  /** Time-off store that a connection's time-off write is saved to, together with the connection. */
  private readonly timeOff: InMemoryMemberTimeOffRepository | undefined

  /**
   * Creates the store.
   *
   * @param timeOff - Time-off store of the same members, needed to save a time-off write.
   */
  constructor(timeOff?: InMemoryMemberTimeOffRepository) {
    this.timeOff = timeOff
  }

  /**
   * Reads one member's record.
   *
   * @param workspaceId - Owning Workspace.
   * @param memberId - Workspace member.
   * @returns A copy of the stored record, or an empty record at revision zero.
   */
  async get(workspaceId: string, memberId: string): Promise<GoogleCalendarCredentialRecord> {
    const record = this.records.get(`${workspaceId}\u0000${memberId}`)
    return record ? structuredClone(record) : { workspaceId, memberId, revision: 0 }
  }

  /**
   * Saves a record when the stored one is still at `expectedRevision`.
   *
   * The member condition is not checked: this store has no member table; the service still
   * checks that the member is active right before the write. A time-off write is saved together
   * with the record, or neither is.
   *
   * @param record - Next record; its `revision` is the one stored with it.
   * @param expectedRevision - Revision of the stored record this write is based on; zero means none.
   * @param options - Time-off write saved with the record.
   * @throws CapacityPlanningError 409 when either stored revision differs.
   * @throws Error when a time-off write is given but this store has no time-off store.
   */
  async save(record: GoogleCalendarCredentialRecord, expectedRevision: number, options: GoogleCalendarCredentialSaveOptions = {}): Promise<void> {
    const key = `${record.workspaceId}\u0000${record.memberId}`
    const next = structuredClone(record)
    const timeOff = options.timeOff
    if (timeOff && !this.timeOff) throw new Error('This store cannot save a time-off write.')
    // Both writes are checked and then applied with no await in between, so, as in one
    // transaction, no other write lands between them and either both are saved or neither is.
    if ((this.records.get(key)?.revision ?? 0) !== expectedRevision) throw googleCalendarRevisionConflict()
    if (timeOff) this.timeOff?.saveNow(timeOff.record, timeOff.expectedRevision)
    this.records.set(key, next)
  }
}

/**
 * Returns the error of a connection Google did not accept.
 *
 * @returns A 502 capacity-planning error.
 */
function googleCalendarConnectionFailed(): CapacityPlanningError {
  return new CapacityPlanningError(502, 'GoogleCalendarConnectionFailed', 'Google did not accept the connection. Try again.')
}

/**
 * Returns the error of a member who can no longer connect a calendar.
 *
 * @returns A 403 capacity-planning error.
 */
export function googleCalendarConnectionForbidden(): CapacityPlanningError {
  return new CapacityPlanningError(403, 'GoogleCalendarConnectionForbidden', 'You can no longer connect a calendar in this Workspace.')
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
 * Returns the error of a transaction cancelled because another transaction was writing the same
 * items; nothing was written, and the write can be built again and retried.
 *
 * @returns A 409 capacity-planning error.
 */
export function googleCalendarTransactionConflict(): CapacityPlanningError {
  return new CapacityPlanningError(409, 'GoogleCalendarTransactionConflict', 'The Google Calendar connection was being changed by another request.')
}

/**
 * Checks for a transaction cancelled by another transaction on the same items.
 *
 * @param error - Thrown value.
 * @returns Whether it is that conflict.
 */
function isTransactionConflict(error: unknown): boolean {
  return error instanceof CapacityPlanningError && error.code === googleCalendarTransactionConflict().code
}

/**
 * Builds what a warning carries to match it to its request.
 *
 * @param correlationId - Correlation ID of the request, if any.
 * @returns The correlation ID, left out when there is none.
 */
function logContext(correlationId: string | undefined): LogContext {
  return correlationId === undefined ? {} : { correlationId }
}

/**
 * Checks for a lost revision race on a member's time-off record.
 *
 * @param error - Thrown value.
 * @returns Whether it is that conflict.
 */
function isCalendarTimeOffConflict(error: unknown): boolean {
  return error instanceof CapacityPlanningError && error.code === calendarTimeOffRevisionConflict().code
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
