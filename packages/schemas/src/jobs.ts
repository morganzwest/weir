// Engine job queues (SPEC §7.3): names, payloads and retry policies, shared by the producers (the
// gateway router in web and api, the engine) and the engine's workers. Plain data, so this package
// stays free of pg-boss; @weir/db turns a definition into a pg-boss queue (D-103).

import { z } from 'zod';
import { typeIdString } from './event';

/** Queues of SPEC §7.3. Only the ones with a producer are defined in QUEUE_DEFINITIONS. */
export const QUEUE_NAMES = {
  runStart: 'run.start',
  runAdvance: 'run.advance',
  runTimeout: 'run.timeout',
  waitTimeout: 'wait.timeout',
  agentTurn: 'agent.turn',
  scheduleTick: 'schedule.tick',
  knowledgeIngest: 'knowledge.ingest',
  retentionSweep: 'retention.sweep',
  retentionSweepWorkspace: 'retention.sweep_workspace',
  subjectKeysReindex: 'subject_keys.reindex',
  approvalSla: 'approval.sla',
  usageRollup: 'usage.rollup',
  usageRollupOrg: 'usage.rollup_org',
  // D-218: HubSpot help desk polling.
  hubspotPoll: 'hubspot.poll',
  hubspotPollConnection: 'hubspot.poll_connection',
  // D-238: one thread or ticket a HubSpot webhook named.
  hubspotSync: 'hubspot.sync',
  // D-219: Microsoft Teams notification cards.
  notificationTeams: 'notification.teams',
  // D-302: automatic re-sync of outbound MCP connections.
  mcpSync: 'mcp.sync',
  mcpSyncConnection: 'mcp.sync_connection',
  // D-290: agent test runs.
  agentTestRun: 'agent.test_run',
  // D-320: Shadow mode, one ticket replayed against an agent.
  agentShadowRun: 'agent.shadow_run',
  // D-323: a shadow batch, its tickets imported and their runs queued.
  agentShadowBatch: 'agent.shadow_batch',
  // D-281, D-282: approval alerts by email and to browsers (Web Push).
  notificationEmail: 'notification.email',
  notificationPush: 'notification.push',
  // D-250: plug-in knowledge sync (SharePoint).
  knowledgeSync: 'knowledge.sync',
  knowledgeSyncSource: 'knowledge.sync_source',
  // D-284: spend alert checks.
  spendAlertsCheck: 'spend_alerts.check',
  spendAlertsCheckOrg: 'spend_alerts.check_org',
  // D-276: the guest's line and HubSpot's assignment and comment of one hand-off.
  handoffDeliver: 'handoff.deliver',
  // ADR 0006: whether the backups of a self-hosted install work, and the emails about it.
  backupsCheck: 'backups.check',
  backupsEmail: 'backups.email',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** `run.start` payload: the queued run to start (FR-23, FR-76). */
export const runStartJobSchema = z.strictObject({ runId: typeIdString('run') });
export type RunStartJob = z.infer<typeof runStartJobSchema>;

/** `run.advance` payload: the run to move on by one step (SPEC §3.4, §7.3). */
export const runAdvanceJobSchema = z.strictObject({ runId: typeIdString('run') });
export type RunAdvanceJob = z.infer<typeof runAdvanceJobSchema>;

/** `schedule.tick` payload (SPEC §7.3): none; the job publishes every due schedule (ADR 0010). */
export const scheduleTickJobSchema = z.strictObject({});

/** Cron of `schedule.tick` (SPEC §7.3: every minute), in UTC. */
export const SCHEDULE_TICK_CRON = '* * * * *';

/** `retention.sweep` payload (SPEC §7.3): none; the job sweeps every workspace (D-151). */
export const retentionSweepJobSchema = z.strictObject({});
export type RetentionSweepJob = z.infer<typeof retentionSweepJobSchema>;

/** Payload of the per-workspace jobs (`retention.sweep_workspace`, `subject_keys.reindex`, D-156). */
export const workspaceJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
});
export type WorkspaceJob = z.infer<typeof workspaceJobSchema>;

/** Cron of `retention.sweep` (SPEC §7.3: 02:30 daily), in UTC. */
export const RETENTION_SWEEP_CRON = '30 2 * * *';

/** `usage.rollup` payload: none; the job counts every organisation (D-159). */
export const usageRollupJobSchema = z.strictObject({});

/** `usage.rollup_org` payload: the organisation to count (D-159). */
export const usageRollupOrgJobSchema = z.strictObject({ orgId: typeIdString('org') });
export type UsageRollupOrgJob = z.infer<typeof usageRollupOrgJobSchema>;

/** Cron of `usage.rollup` (D-159: 03:15 daily, after the retention sweep), in UTC. */
export const USAGE_ROLLUP_CRON = '15 3 * * *';

/** `spend_alerts.check` payload: none; the job lists organisations with active rules (D-284). */
export const spendAlertsCheckJobSchema = z.strictObject({});

/** `spend_alerts.check_org` payload: the organisation whose rules to check (D-284). */
export const spendAlertsCheckOrgJobSchema = z.strictObject({ orgId: typeIdString('org') });

/** Cron of `spend_alerts.check` (D-284: every 5 minutes), in UTC. */
export const SPEND_ALERTS_CHECK_CRON = '*/5 * * * *';

/** Cron of `hubspot.poll` (D-218): every minute it restarts any connection's stopped poll chain. */
export const HUBSPOT_POLL_CRON = '* * * * *';

/** Seconds between two polls of one HubSpot connection (D-218). */
export const HUBSPOT_POLL_INTERVAL_SECONDS = 20;

/** `hubspot.poll` payload: none; the job lists the active connections (D-218). */
export const hubspotPollJobSchema = z.strictObject({});

/** `hubspot.poll_connection` payload: one connection to poll (D-218). */
export const hubspotPollConnectionJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  connectionId: typeIdString('hsc'),
});
export type HubspotPollConnectionJob = z.infer<typeof hubspotPollConnectionJobSchema>;

/** Cron of `mcp.sync` (D-302): every 30 minutes it queues a re-sync of each connected server. */
export const MCP_SYNC_CRON = '*/30 * * * *';

/** `mcp.sync` payload: none; the job lists the connected MCP connections (D-302). */
export const mcpSyncJobSchema = z.strictObject({});

/**
 * `mcp.sync_connection` payload: one MCP connection to re-sync (D-302), and why: the schedule, or
 * a `notifications/tools/list_changed` the server sent while a tool was called.
 */
export const mcpSyncConnectionJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  connectionId: typeIdString('mcp'),
  trigger: z.enum(['schedule', 'tools_changed']),
});
export type McpSyncConnectionJob = z.infer<typeof mcpSyncConnectionJobSchema>;

/**
 * Seconds between two polls of a connection whose webhooks are on (D-238): polling stays as a
 * slower safety net for calls HubSpot could not deliver.
 */
export const HUBSPOT_WEBHOOK_POLL_INTERVAL_SECONDS = 300;

const hubspotObjectId = z.string().regex(/^\d{1,30}$/);

/** `hubspot.sync` payload: one thread or one ticket a webhook named (D-238). */
export const hubspotSyncJobSchema = z
  .strictObject({
    orgId: typeIdString('org'),
    workspaceId: typeIdString('ws'),
    connectionId: typeIdString('hsc'),
    threadId: hubspotObjectId.optional(),
    ticketId: hubspotObjectId.optional(),
  })
  .refine((job) => (job.threadId === undefined) !== (job.ticketId === undefined), {
    message: 'A sync job names one thread or one ticket.',
  });
export type HubspotSyncJob = z.infer<typeof hubspotSyncJobSchema>;

/** One queued `hubspot.sync` job per thread or ticket of a connection (D-238). */
export const hubspotSyncSingletonKey = (job: HubspotSyncJob): string =>
  job.threadId
    ? `${job.connectionId}:thread:${job.threadId}`
    : `${job.connectionId}:ticket:${job.ticketId}`;

/** `notification.teams` payload: one card for one Teams target (D-219). */
export const notificationTeamsJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  targetId: typeIdString('ntt'),
  notice: z.strictObject({
    kind: z.string().max(40),
    title: z.string().max(200),
    body: z.string().max(500),
    href: z.string().max(200),
  }),
});
export type NotificationTeamsJob = z.infer<typeof notificationTeamsJobSchema>;

/** `agent.test_run` payload: one queued test run of an agent (D-290). */
export const agentTestRunJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  agentId: typeIdString('ag'),
  testRunId: typeIdString('atr'),
});
export type AgentTestRunJob = z.infer<typeof agentTestRunJobSchema>;

/** `knowledge.sync` payload: none; the job lists the plug-in sources whose sync is due (D-250). */
export const knowledgeSyncJobSchema = z.strictObject({});

/** `knowledge.sync_source` payload: one plug-in source to sync (D-250). */
export const knowledgeSyncSourceJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  sourceId: typeIdString('ks'),
});
export type KnowledgeSyncSourceJob = z.infer<typeof knowledgeSyncSourceJobSchema>;

/** `run.timeout` payload: the run whose deadline may have passed (FR-77). */
export const runTimeoutJobSchema = z.strictObject({ runId: typeIdString('run') });
export type RunTimeoutJob = z.infer<typeof runTimeoutJobSchema>;

/** `wait.timeout` payload (SPEC §7.3): the wait step of a run whose timeout may have passed. */
export const waitTimeoutJobSchema = z.strictObject({
  runId: typeIdString('run'),
  stepId: typeIdString('stp'),
});
export type WaitTimeoutJob = z.infer<typeof waitTimeoutJobSchema>;

/**
 * pg-boss queue policies used here: `standard`, `short` (at most one queued job per
 * `singletonKey`, any number active), see D-104, or `stately` (at most one queued and one active
 * job per `singletonKey`), see D-156.
 */
export type QueuePolicyName = 'standard' | 'short' | 'stately';

/**
 * Retry policy of a queue, in pg-boss terms: `retryLimit` attempts after the first,
 * `retryDelaySeconds` before the first retry, doubled each time when `retryBackoff`, capped at
 * `retryDelayMaxSeconds`; `expireInSeconds` is how long one attempt may run.
 */
export interface QueueDefinition {
  readonly name: QueueName;
  readonly retryLimit: number;
  readonly retryDelaySeconds: number;
  readonly retryBackoff: boolean;
  readonly retryDelayMaxSeconds: number;
  readonly expireInSeconds: number;
  /** pg-boss queue policy; `standard` when omitted. Fixed when the queue is created. */
  readonly policy?: QueuePolicyName;
  /** Wake workers with NOTIFY when a runnable job is inserted (pg-boss `notify`). */
  readonly notify?: boolean;
  /** A worker that misses heartbeats this long is presumed dead and its job retried (>= 10). */
  readonly heartbeatSeconds?: number;
}

/** Queues created before the first job is sent. Later tasks add theirs here (T2.4, T3.x). */
export const QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  // §7.3: retry 5, backoff. Starting a run only moves it out of `queued`, so attempts are short.
  {
    name: QUEUE_NAMES.runStart,
    retryLimit: 5,
    retryDelaySeconds: 1,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 60,
    notify: true,
  },
  // §7.3: one queued job per run (singletonKey runId), retried with backoff for infrastructure
  // errors only: step failures are run outcomes, not job failures (D-104). An attempt executes one
  // step (code at most 10 s, HTTP and agent steps longer); a crashed worker is noticed through
  // missed heartbeats long before the attempt expires.
  {
    name: QUEUE_NAMES.runAdvance,
    retryLimit: 10,
    retryDelaySeconds: 1,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 900,
    policy: 'short',
    notify: true,
    heartbeatSeconds: 30,
  },
  // FR-77: sent with startAfter = the run's deadline; a short transaction when it fires.
  {
    name: QUEUE_NAMES.runTimeout,
    retryLimit: 5,
    retryDelaySeconds: 1,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 60,
  },
  // §7.3: retry 3. One job extracts, chunks and embeds one document (D-121): a 10 MB PDF and a
  // few hundred embedding calls fit well inside 15 minutes; heartbeats catch a dead worker.
  {
    name: QUEUE_NAMES.knowledgeIngest,
    retryLimit: 3,
    retryDelaySeconds: 5,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 900,
    notify: true,
    heartbeatSeconds: 30,
  },
  // §7.3: retry 3 (D-123). One job answers one subscribed event for one agent: retrieval, one
  // model call (60 s at most, then the fallback model on the last attempt, FR-48), a contract
  // publish and a reply; heartbeats catch a dead worker.
  {
    name: QUEUE_NAMES.agentTurn,
    retryLimit: 3,
    retryDelaySeconds: 2,
    retryBackoff: true,
    retryDelayMaxSeconds: 60,
    expireInSeconds: 300,
    notify: true,
    heartbeatSeconds: 30,
  },
  // §7.3: startAfter = the SLA due time (D-132). `short` keeps one queued job per approval, so
  // `schedule()` moves it rather than adding another (D-114). One short transaction per job.
  {
    name: QUEUE_NAMES.approvalSla,
    retryLimit: 5,
    retryDelaySeconds: 1,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 60,
    policy: 'short',
  },
  // §7.3: cron every minute (ADR 0010). A flow that fails stays due, so the next tick is the retry.
  {
    name: QUEUE_NAMES.scheduleTick,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 300,
  },
  // §7.3: cron 02:30 UTC daily (T6.3, D-151 as amended by D-156). The cron job only lists the
  // workspaces and sends one `retention.sweep_workspace` job each, so it is short.
  {
    name: QUEUE_NAMES.retentionSweep,
    retryLimit: 2,
    retryDelaySeconds: 300,
    retryBackoff: true,
    retryDelayMaxSeconds: 900,
    expireInSeconds: 600,
  },
  // D-156: one workspace's sweep. `stately` with singletonKey = workspace ID keeps at most one
  // queued and one active sweep per workspace, so a long first sweep never overlaps its retry or
  // the next night's job. Heartbeats catch a dead worker; the expiry only bounds a stuck attempt
  // (a first sweep of an old workspace may take hours); a retry resumes from the watermarks.
  {
    name: QUEUE_NAMES.retentionSweepWorkspace,
    retryLimit: 3,
    retryDelaySeconds: 300,
    retryBackoff: true,
    retryDelayMaxSeconds: 1800,
    expireInSeconds: 6 * 3600,
    policy: 'stately',
    heartbeatSeconds: 60,
  },
  // D-159: the nightly usage count. The cron job only lists the organisations and sends one
  // `usage.rollup_org` job each; `stately` keeps one queued and one active count per organisation.
  {
    name: QUEUE_NAMES.usageRollup,
    retryLimit: 2,
    retryDelaySeconds: 300,
    retryBackoff: true,
    retryDelayMaxSeconds: 900,
    expireInSeconds: 600,
  },
  {
    name: QUEUE_NAMES.usageRollupOrg,
    retryLimit: 3,
    retryDelaySeconds: 300,
    retryBackoff: true,
    retryDelayMaxSeconds: 1800,
    expireInSeconds: 3600,
    policy: 'stately',
  },
  // D-156: re-indexes a workspace's subject keys after its PII fields changed, in batches.
  // `short` keeps one queued job per workspace (the job reads the fields when it runs).
  {
    name: QUEUE_NAMES.subjectKeysReindex,
    retryLimit: 3,
    retryDelaySeconds: 30,
    retryBackoff: true,
    retryDelayMaxSeconds: 900,
    expireInSeconds: 6 * 3600,
    policy: 'short',
    heartbeatSeconds: 60,
  },
  // §7.3: startAfter = the wait step's timeout (T4.3, D-134). `short` keeps one queued job per
  // wait step (singletonKey stepId); the router deletes it when an event resumes the step.
  {
    name: QUEUE_NAMES.waitTimeout,
    retryLimit: 5,
    retryDelaySeconds: 1,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 60,
    policy: 'short',
  },
  // D-218: the cron fan-out only lists active HubSpot connections and queues one poll each.
  {
    name: QUEUE_NAMES.hubspotPoll,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 60,
  },
  // D-218: one connection's poll. `stately` keeps one queued and one active poll per connection
  // (singletonKey = connection ID), so the 20 s chain and the cron safety net never overlap.
  {
    name: QUEUE_NAMES.hubspotPollConnection,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 120,
    policy: 'stately',
  },
  // D-302: the cron fan-out only lists connected MCP connections and queues one re-sync each.
  {
    name: QUEUE_NAMES.mcpSync,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 60,
  },
  // D-302: one connection's re-sync. `stately` keeps one queued and one active re-sync per
  // connection (singletonKey = connection ID); a failure waits for the next schedule.
  {
    name: QUEUE_NAMES.mcpSyncConnection,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 120,
    policy: 'stately',
  },
  // D-238: one thread or ticket a HubSpot webhook named, read through the poller's code path.
  // `short` keeps one queued job per thread or ticket (singletonKey), so a burst of messages in
  // one thread is read once; 429 and 5xx are retried with backoff.
  {
    name: QUEUE_NAMES.hubspotSync,
    retryLimit: 3,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 120,
    policy: 'short',
    notify: true,
  },
  // D-219: one Teams card. Retried with backoff for 429 and 5xx; a refusal fails at once.
  {
    name: QUEUE_NAMES.notificationTeams,
    retryLimit: 5,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 600,
    expireInSeconds: 60,
  },
  // D-290: one agent's test run (up to 50 tests, each one or two model calls and the judge).
  // `stately` with singletonKey = agent ID keeps one queued and one active run per agent, so a
  // change during a run waits for it. Results are saved per test, so a retry runs only the rest.
  {
    name: QUEUE_NAMES.agentTestRun,
    retryLimit: 2,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 3600,
    policy: 'stately',
    notify: true,
    heartbeatSeconds: 30,
  },
  // D-320: one shadow run (up to 20 guest messages, each a test-mode turn and the judge). Replies
  // are saved one by one, so a retry writes only the rest.
  {
    name: QUEUE_NAMES.agentShadowRun,
    retryLimit: 2,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 300,
    expireInSeconds: 1800,
    notify: true,
    heartbeatSeconds: 30,
  },
  // D-323: a shadow batch reads its tickets from HubSpot one at a time and queues a shadow run for
  // each. Progress is saved per ticket, so a retry continues; tickets already being replayed for
  // the agent are tried again later (the job sends itself with a delay).
  {
    name: QUEUE_NAMES.agentShadowBatch,
    retryLimit: 3,
    retryDelaySeconds: 30,
    retryBackoff: true,
    retryDelayMaxSeconds: 600,
    expireInSeconds: 1800,
    notify: true,
    heartbeatSeconds: 30,
  },
  // D-281: one alert email to one person. An SMTP failure is retried with backoff (30 s up to
  // 15 min); the worker skips an approval that was decided meanwhile.
  {
    name: QUEUE_NAMES.notificationEmail,
    retryLimit: 5,
    retryDelaySeconds: 30,
    retryBackoff: true,
    retryDelayMaxSeconds: 900,
    expireInSeconds: 60,
    notify: true,
  },
  // D-282: one browser alert to one device. 429 and 5xx are retried with backoff; a device the
  // push service no longer knows (404, 410) is removed and the job ends.
  {
    name: QUEUE_NAMES.notificationPush,
    retryLimit: 5,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 600,
    expireInSeconds: 60,
    notify: true,
  },
  // D-250: the cron fan-out only lists the plug-in sources whose sync is due and queues one each.
  {
    name: QUEUE_NAMES.knowledgeSync,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 60,
  },
  // D-284: the 5-minute fan-out only lists organisations with active spend alerts; the next
  // tick is the retry, so a failed fan-out is not repeated.
  {
    name: QUEUE_NAMES.spendAlertsCheck,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 60,
  },
  // D-250: one source's sync, a few delta pages per job (the job queues its own follow-up, or one
  // after Graph's Retry-After). `stately` keeps one queued and one active sync per source
  // (singletonKey = source ID), so the cron, "Sync now" and follow-ups never run side by side. A
  // crashed attempt is retried once; the sync state is saved after every page, so it resumes.
  {
    name: QUEUE_NAMES.knowledgeSyncSource,
    retryLimit: 1,
    retryDelaySeconds: 60,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 900,
    policy: 'stately',
    heartbeatSeconds: 60,
  },
  // D-284: one organisation's rules. `stately` keeps one queued and one active check per
  // organisation (singletonKey = organisation ID); a failed check is retried once, then the next
  // tick checks again.
  {
    name: QUEUE_NAMES.spendAlertsCheckOrg,
    retryLimit: 1,
    retryDelaySeconds: 30,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 120,
    policy: 'stately',
  },
  // D-276: the guest's line or HubSpot's assignment and comment for one hand-off, retried with
  // backoff for outages (429, 5xx); a refusal is recorded on the hand-off and ends the job.
  {
    name: QUEUE_NAMES.handoffDeliver,
    retryLimit: 5,
    retryDelaySeconds: 10,
    retryBackoff: true,
    retryDelayMaxSeconds: 600,
    expireInSeconds: 120,
    notify: true,
  },
  // ADR 0006: reads the status file weirctl writes. The next tick is the retry.
  {
    name: QUEUE_NAMES.backupsCheck,
    retryLimit: 0,
    retryDelaySeconds: 0,
    retryBackoff: false,
    retryDelayMaxSeconds: 0,
    expireInSeconds: 60,
  },
  // ADR 0006: one email to one Owner or Admin. Nothing repeats it later, so it is retried hourly for
  // about three days; one that is out of date by then is not sent.
  {
    name: QUEUE_NAMES.backupsEmail,
    retryLimit: 80,
    retryDelaySeconds: 30,
    retryBackoff: true,
    retryDelayMaxSeconds: 3600,
    expireInSeconds: 60,
  },
];
