/**
 * GitHub App integration: webhook receipt, pull request snapshots, and the review inbox (ADR 0079),
 * and the read-only copies of GitHub activity linked to Work Items (ADR 0112).
 */
export { GitHubIntegrationError, type GitHubIntegrationErrorCategory } from './domain/github-integration-error'
export {
  createGitHubPullRequestRecordKey,
  createGitHubRepositoryLinkRecordKey,
  GITHUB_PULL_REQUEST_NOTIFICATION_EVENT_TYPE_PREFIX,
  GITHUB_REPOSITORY_LINK_ENTRY_TYPE,
  readGitHubNotificationPullRequest,
} from './domain/notification-scope'
export type { GitHubActivityRecord } from './domain/activity'
export type { GitHubPullRequestSnapshot } from './domain/pull-request-snapshot'
export type {
  GitHubActionsTokenClaims,
  GitHubActionsTokenVerifier,
  GitHubActivityGateway,
  GitHubActivityStore,
  GitHubAppCredentialSource,
  GitHubAppGateway,
  GitHubIntegrationStore,
  GitHubPullRequestNotificationSink,
  GitHubRepositoryDispatcher,
  GitHubRepositoryLinkRecord,
  GitHubSyncQueue,
} from './application/ports'
export {
  receiveGitHubWebhook,
  type GitHubWebhookReceipt,
} from './application/pull-request-sync'
export {
  deleteGitHubLogin,
  deleteGitHubLoginHolder,
  deleteGitHubRepositoryLink,
  listGitHubRepositoryLinks,
  readGitHubLogin,
  readGitHubPullRequestInbox,
  saveGitHubLogin,
  saveGitHubRepositoryLink,
} from './application/pull-request-inbox'
export {
  listProjectGitHubDocuments,
  listReadableWorkItemGitHubActivity,
  listWorkItemGitHubActivity,
  readGitHubActivitySource,
  type ReadableGitHubActivity,
} from './application/activity-read'
export { readGitHubWebhookBody } from './adapter-in/http/webhook-body'
export {
  createGitHubReconcileHandler,
  createGitHubSyncQueueHandler,
  type GitHubSyncSqsEvent,
} from './adapter-in/events/github-sync-worker'
export {
  createGitHubRepositoryLinkRevisionConditionCheck,
  DynamoDbGitHubIntegrationStore,
  InMemoryGitHubIntegrationStore,
} from './adapter-out/dynamodb/github-integration-store'
export { DynamoDbGitHubNotificationReader } from './adapter-out/dynamodb/github-notification-reader'
export {
  DynamoDbGitHubActivityStore,
  GITHUB_ACTIVITY_ENTRY_TYPE,
  githubActivityRecordKey,
  InMemoryGitHubActivityStore,
} from './adapter-out/dynamodb/github-activity-store'
export {
  DynamoDbGitHubNotificationSink,
  InMemoryGitHubNotificationSink,
} from './adapter-out/dynamodb/github-notification-sink'
export { GitHubAppHttpGateway } from './adapter-out/github/github-app-gateway'
export {
  GITHUB_ACTIONS_OIDC_ISSUER,
  GitHubActionsOidcTokenVerifier,
  type GitHubActionsJwksFetcher,
} from './adapter-out/github/github-actions-token-verifier'
export { CachedGitHubAppCredentialSource } from './adapter-out/secrets-manager/github-app-credential-source'
export { InMemoryGitHubSyncQueue, SqsGitHubSyncQueue } from './adapter-out/sqs/github-sync-queue'
