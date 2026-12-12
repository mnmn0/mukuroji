/** Capacity planning module public application and persistence surface. */
export {
  buildWorkloadSnapshot,
  buildWorkspaceWorkloadSnapshot,
  CapacityPlanningError,
  CapacityPlanningService,
  createDefaultWorkingSchedule,
  DynamoDbCapacityPlanningRepository,
  InMemoryCapacityPlanningRepository,
  WORKLOAD_ESTIMATES_LIMIT_EXCEEDED,
  type CapacityPlanningDataSource,
  type CapacityPlanningRepository,
  type CapacityPlanningState,
  type TeamCapacityPlanningState,
  type WorkspaceWorkloadSnapshotInput,
  type WorkspaceWorkloadTeamVisibility,
  type WorkloadEstimate,
  type WorkloadSnapshotInput,
  type WorkloadTimeEntry,
  type WorkloadWhatIfInput,
  type MemberTimeOffReader,
} from './capacity-planning'
export {
  detectCalendarTimeOff,
  DynamoDbMemberTimeOffRepository,
  InMemoryMemberTimeOffRepository,
  MemberTimeOffService,
  type CalendarTimeOffReadResult,
  type MemberTimeOffRecord,
  type MemberTimeOffRepository,
  type StoredCalendarTimeOffEntry,
} from './member-time-off'
export {
  calendarReadWindow,
  CalendarTimeOffRefresher,
  type CalendarTimeOffMember,
  type CalendarTimeOffRefreshResult,
  type CalendarTimeOffSourceReader,
} from './calendar-time-off-reading'
export {
  MicrosoftGraphOutlookCalendarReader,
  SecretsManagerOutlookCalendarConfigSource,
  type OutlookCalendarConfigSource,
} from './adapter-out/microsoft-graph/outlook-calendar-reader'
export {
  GoogleCalendarConnectionService,
  GoogleCalendarTimeOffReader,
  InMemoryGoogleCalendarCredentialRepository,
  type CalendarCredentialCipher,
  type GoogleCalendarConfigSource,
  type GoogleCalendarMemberCondition,
} from './google-calendar-connection'
export { HttpGoogleCalendarApi, SecretsManagerGoogleCalendarConfigSource } from './adapter-out/google/google-calendar-api'
export { DynamoDbGoogleCalendarCredentialRepository } from './adapter-out/dynamodb/google-calendar-credential-repository'
export { createKmsCalendarCredentialCipher, createLocalCalendarCredentialCipher } from './adapter-out/kms/calendar-credential-cipher'
