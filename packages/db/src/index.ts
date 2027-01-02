// Public API of @weir/db. Deliberately exports no pool, client or Drizzle database handle:
// all application queries go through withTenant() (CLAUDE.md golden rule 1, SEC-02).

export {
  type AgentSpendQuery,
  type AgentSpendToday,
  agentSpendToday,
} from './agent-spend';
export { type AgentTurnTenant, agentTurnTenant } from './agent-turn-tenant';
export { type AircallWebhookTenant, aircallWebhookTenant } from './aircall-webhook-tenant';
export { type ApiKeyCredential, findApiKeyByPrefix } from './api-key-lookup';
export { type ApprovalTenant, approvalTenant } from './approval-tenant';
export type { DatabaseConfig, Tx } from './client';
export { closeDatabase, configureDatabase, DatabaseConfigError } from './client';
export { type HubspotAppConnection, hubspotAppConnections } from './hubspot-app-connections';
export {
  type HubspotConnectionRef,
  type HubspotCredentialStore,
  type HubspotRenewal,
  type HubspotStoredAuth,
  hubspotCredentialStore,
  type SealingVault,
} from './hubspot-credentials';
export { type HubspotPollTarget, hubspotPollTargets } from './hubspot-poll-targets';
export { type HubspotWebhookTenant, hubspotWebhookTenant } from './hubspot-webhook-tenant';
export type {
  AgentId,
  AgentPreviewId,
  AgentTestCaseId,
  AgentTestRunId,
  AgentTurnId,
  AircallConnectionId,
  AlertPreferenceId,
  ApiKeyId,
  ApprovalId,
  ChunkId,
  ConnectionId,
  ContractId,
  CorrelationId,
  DataKeyId,
  EventId,
  FlowId,
  HandoffId,
  HubspotConnectionId,
  IdOf,
  IdPrefix,
  InvitationId,
  KnowledgeDocumentId,
  KnowledgeSourceId,
  McpConnectionId,
  MemberCoverId,
  MemberId,
  MessageId,
  NotificationId,
  NotificationTargetId,
  OAuthClientId,
  OAuthGrantId,
  OAuthTokenId,
  OrgId,
  PolicyId,
  PricedModelId,
  ProviderCredentialId,
  PushSubscriptionId,
  RunId,
  ScimGroupId,
  ScimTokenId,
  ShadowBatchId,
  ShadowRunId,
  SpendAlertRuleId,
  StepId,
  StripeConnectionId,
  UserId,
  VoiceId,
  WebhookDeliveryId,
  WebhookId,
  WorkspaceId,
} from './ids';
export {
  ID_PREFIXES,
  InvalidIdError,
  idFromUuid,
  idToUuid,
  isId,
  newId,
  parseId,
  typeIdPattern,
} from './ids';
export { claimInstall, installHasOrganisation } from './install';
export { findInvitationByTokenHash, type InvitationRef } from './invitation-lookup';
export {
  clearQueue,
  ensureQueues,
  type JobQueue,
  JobScheduleError,
  type JobSendOptions,
  jobQueue,
  pgBossQueueOptions,
  startJobQueue,
} from './job-queue';
export { type KnowledgeSyncTarget, knowledgeSyncTargets } from './knowledge-sync-targets';
export { type KnowledgeSourceTenant, knowledgeSourceTenant } from './knowledge-tenant';
export {
  backoffDelay,
  createNotificationListener,
  InvalidChannelError,
  type NotificationListener,
  type NotificationListenerOptions,
} from './listener';
export {
  findOAuthClient,
  findOAuthCodeByPrefix,
  findOAuthTokenByPrefix,
  insertOAuthClient,
  type NewOAuthClient,
  type OAuthClientCredential,
  type OAuthCodeCredential,
  type OAuthTokenCredential,
} from './mcp-oauth-lookup';
export { type McpSyncTarget, mcpSyncTargets } from './mcp-sync-targets';
export { migrationsFolder, runMigrations } from './migrate';
export {
  activeCoversOf,
  alertsChannel,
  createNotifier,
  defaultNotifier,
  inAppChannel,
  type NoticeContext,
  type NotificationChannel,
  type Notifier,
  type NotifyInput,
  notificationWake,
  type RaisedNotification,
  teamsChannel,
  wakeNotificationStreams,
} from './notifications';
export {
  type DataKeyKekProvider,
  DataKeyStoreError,
  type OrgDataKey,
  type OrgDataKeyStore,
  orgDataKeyStore,
  orgsWithDataKeysNotWrappedBy,
  type WrappedDataKey,
} from './org-data-keys';
export { listPricedModels, type PricedModelRow } from './priced-models';
export { type RetentionWorkspace, retentionWorkspaces } from './retention-workspaces';
export { type RunTenant, runTenant } from './run-tenant';
export { type ScheduleTarget, scheduleTargets } from './schedule-targets';
export * as schema from './schema';
export {
  agentContracts,
  agentDrafts,
  agentKnowledge,
  agentPreviews,
  agentSubscriptions,
  agents,
  agentTestCases,
  agentTestResults,
  agentTestRuns,
  agentTestSuites,
  agentTurns,
  agentVersions,
  agentVoices,
  aircallActions,
  aircallConnections,
  alertPreferences,
  apiKeys,
  approvals,
  connections,
  contracts,
  contractVersions,
  conversationClaims,
  conversationHandoffs,
  conversationMessages,
  decisionEngines,
  flows,
  flowTriggers,
  flowVersions,
  handoffSettings,
  hubspotActions,
  hubspotConnections,
  invitations,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSharepoint,
  knowledgeSources,
  mcpConnections,
  mcpTools,
  memberCovers,
  members,
  notifications,
  notificationTargets,
  oauthClients,
  oauthGrants,
  oauthTokens,
  organisations,
  orgDataKeys,
  orgSettings,
  pricedModels,
  providerCredentials,
  pushSubscriptions,
  redactionKeys,
  retentionState,
  routeSkips,
  runs,
  type SharepointCursorJson,
  scimGroupMembers,
  scimGroups,
  scimIdentities,
  scimTokens,
  shadowBatches,
  shadowRuns,
  spendAlertRules,
  spendDaily,
  steps,
  stripeActions,
  stripeConnections,
  webhookDeliveries,
  webhooks,
  workspaces,
} from './schema';
export { findScimTokenByPrefix, type ScimTokenCredential } from './scim-lookup';
export { spendAlertOrgs } from './spend-alert-orgs';
export { discoverSsoDomain, emailDomain, type SsoDiscovery } from './sso-lookup';
export { type StripeWebhookTenant, stripeWebhookTenant } from './stripe-webhook-tenant';
export type { Actor, TenantCtx, UserCtx } from './tenant';
export { beforeCommit, withTenant, withUser } from './tenant';
export { findWebhookBySlug, type WebhookCredential } from './webhook-lookup';
