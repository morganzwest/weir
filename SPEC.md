# Weir: Product and System Specification

Version 1.0 (build baseline) · Owner: Head of Technology · Status: approved for build

This document is the source of truth for what Weir does and how it behaves. The build plan (`docs/BUILD_PLAN.md`) says in what order to build it; `docs/CONVENTIONS.md` says how to write the code. When code and this spec disagree, the spec wins until it is changed by a reviewed PR.

Requirement IDs (`FR-xx`, `NFR-xx`, `SEC-xx`) are stable. Reference them in commits, tests and PR descriptions.

---

## 1. Purpose

Weir is a source-available, self-hosted platform for **event-driven, auditable automation where AI agents are first-class participants**. Each install serves one organisation; tenant isolation is still enforced throughout.

- Agents, systems and people publish **events**.
- A **gateway** validates every event (schema, permission, risk, hops, idempotency, budget) before anything runs.
- **Flows** are durable, versioned workflows made of low-code, custom code, agent and human steps. Each step is checkpointed.
- Agents can only cause side effects by calling **contracts** they have been granted. Contracts are typed, versioned processes.
- Flows **emit events** back onto the bus, which lets agents and flows trigger and await each other.
- Every event, decision, step, approval and configuration change is written to an **append-only, hash-chained ledger** per workspace.

The reference interactive prototype ("Weir" artifact) defines the intended UX. Screens built in production must match its information architecture and behaviour unless this spec says otherwise.

## 2. Users and roles

| Persona | Typical tasks | Role |
|---|---|---|
| Platform owner | Server set-up, SSO, keys | Owner |
| Administrator | Members, providers, guardrails, retention | Admin |
| Builder | Agents, contracts, flows, knowledge, testing | Builder |
| Approver (e.g. duty manager, finance) | Decide approvals | Approver |
| Auditor / viewer | Read events, runs, ledger | Viewer |
| Machine client | Send events, call contracts via API or MCP | API key / MCP token |

### 2.1 Permission matrix

| Capability | Owner | Admin | Builder | Approver | Viewer |
|---|---|---|---|---|---|
| Read events, runs, ledger | ✓ | ✓ | ✓ | ✓ | ✓ |
| Send events from console | ✓ | ✓ | ✓ | | |
| Create or edit agents, contracts, flows, knowledge | ✓ | ✓ | ✓ | | |
| Publish flow or contract versions | ✓ | ✓ | ✓ | | |
| Decide approvals | ✓ | ✓ | | ✓ | |
| Retry, cancel, replay runs | ✓ | ✓ | ✓ | | |
| Guardrail policies, retention | ✓ | ✓ | | | |
| DSAR export and redaction | ✓ | ✓ | | | |
| Members, roles, SSO, SCIM | ✓ | ✓ | | | |
| Model provider keys, API keys | ✓ | ✓ | | | |
| Delete organisation | ✓ | | | | |

Approvals can be narrowed further per approval node (`role` and optional named approver group).

## 3. Glossary

| Term | Definition |
|---|---|
| Organisation (tenant) | The company that runs the install, and the isolation boundary for all its data. Owns members and providers. |
| Workspace | Isolation unit inside an organisation (for example one per brand). Owns agents, contracts, flows, knowledge, events, runs, ledger chain, policies, API keys, webhooks. |
| Event | Immutable, typed message on the bus. |
| Contract | Named, versioned, JSON-schema-typed process that agents and clients may call. Calling it publishes an event with the contract's name. |
| Flow | Versioned durable workflow definition. Triggered by an event, contract, webhook or schedule. |
| Run | One execution of a flow version. Pinned to the version it started on. |
| Step | One executed node in a run. Checkpointed on completion. |
| Agent | Configured LLM persona: provider, model, prompt, knowledge, granted contracts, subscriptions, budget. |
| Agent turn | An agent handling a subscribed event outside a flow (for example a guest message). |
| Correlation ID | Shared by every event, turn and run in one causal chain. |
| Causation ID | The event that directly caused this event. |
| Hop | Depth of an event in its causal chain. Origin events are hop 0. |
| Ledger entry | Append-only audit record with a hash chained to the previous entry in the workspace. |

## 4. Functional requirements

### 4.1 Tenancy and workspaces

- **FR-01** An install has one organisation. The first person opens a one-time set-up link and creates their Owner account, the organisation (name, unique slug) and a first workspace "Production". The link stops working once an organisation exists. Everyone else joins by invitation, SSO or SCIM.
- **FR-02** An organisation has 1..n workspaces. Every tenant-owned row carries `org_id`; every workspace-owned row also carries `workspace_id`.
- **FR-03** Users switch between their workspaces from the sidebar switcher. On an install that already has several organisations, they can switch between those too.
- **FR-04** Creating a workspace optionally copies guardrail policies from the current workspace.
- **FR-05** An empty workspace shows the onboarding checklist (connect provider, create agent, publish contract, publish flow, send event, invite team), each item computed from real data.

### 4.2 Identity and access

- **FR-10** Email and password sign-in with mandatory TOTP two-factor when the organisation requires it (default on).
- **FR-11** Passkeys (WebAuthn) as an alternative sign-in.
- **FR-12** SAML 2.0 SSO per organisation, discovered by email domain. OIDC SSO is a stretch goal for v1.
- **FR-13** SCIM 2.0 provisioning (`/scim/v2/Users`, `/scim/v2/Groups`) mapping groups to roles.
- **FR-14** Invites by email with role; resend; revoke; remove member; change role; reset member 2FA. Without email set up, the inviter gets a link to pass on.
- **FR-15** Sessions: 12 hours absolute, 30 days for trusted devices, revocable by user and admins.
- **FR-16** Password reset by emailed single-use link valid for 30 minutes. Responses never reveal whether an account exists. Without email set up, the page says this server cannot send a reset link.

### 4.3 Events and gateway

- **FR-20** Events enter through: console, HTTP API (`POST /v1/events`, `POST /v1/contracts/{name}`), MCP tool call, inbound webhook, scheduler, agent contract call, flow emit step.
- **FR-21** Event names match `^[a-z0-9_]+(\.[a-z0-9_]+)+$`.
- **FR-22** The gateway runs these checks **in this order** and records every result on the event (`checks[]`), stopping at the first hard failure but still recording the rest as `skipped`:
  1. **Authentication** of the source (session, API key scope, webhook HMAC, MCP token, internal flow identity).
  2. **Schema**: if a contract with this name exists and is active, validate `data` against its JSON Schema (draft 2020-12, `additionalProperties: false`).
  3. **Permission**: agents may only publish contracts granted to them. API keys need `events:write` or `contracts:call`. Deprecated contracts are refused.
  4. **Budget**: agent sources are refused when the agent's spend today is at or above its daily budget.
  5. **Rate limit**: per workspace per minute (policy `rateLimit`).
  6. **Hop limit**: refuse when `hop > policy.maxHops` and loop detection is on.
  7. **Agent chain limit**: refuse when distinct agents in the correlation chain exceed `policy.maxAgents`.
  8. **Idempotency**: if `Idempotency-Key` (or the source's derived key) matches an accepted event in the window (`policy.idemWindow` minutes), refuse as duplicate and return the original event ID.
- **FR-23** Accepted events are stored, written to the ledger (`event.received`), then routed: matching active flows start runs; subscribed active agents get a turn; waiting runs matching the event resume. An agent limited to some inboxes gets no turn for a message from another inbox, and of the agents that take turns only one gets the turn for a conversation: the one that holds it, else the first in turn, which then holds it.
- **FR-24** Blocked events are stored with `status = blocked` and `reason`, written to the ledger (`event.blocked`), raise a notification, and never reach flows or agents.
- **FR-25** Replay creates a new event with the same name, data, correlation and causation, `meta.replayOf`, and bypasses idempotency only. All other checks re-run.
- **FR-26** Events page: live stream, pause view, filters (search across name, ID, correlation, payload; source group; event name; status), pagination, event detail sheet with overview, payload and causation trace.

### 4.4 Contracts

- **FR-30** Contract = name (immutable), title, description (used as tool description), risk tier (low, medium, high), approval policy text, fields (name, type `string|number|boolean|enum`, required, description; enum options), status (`active|deprecated`), version history.
- **FR-31** Editing creates a new version with a change note (optional for flows). Published versions are immutable.
- **FR-32** Access tab grants or revokes agents; granting a high-risk contract requires confirmation.
- **FR-33** Exposure: JSON Schema, MCP tool definition (`name` = contract name with dots replaced by underscores), HTTP call example, provider tool formats generated from the one schema.
- **FR-34** Workspace rule: flows triggered by a contract at or above `policy.approvalTier` must contain a reachable human approval step before any side-effecting step (`record`, `http`, `message`, `emit`). Enforced at flow validation and at publish.

### 4.5 Agents

- **FR-40** Agent = name, purpose, provider, model, system prompt, temperature, max tokens per call, daily budget (GBP), knowledge sources, granted contracts, subscribed events, status (`active|paused`), the inboxes it answers and whether it takes turns, with its priority.
- **FR-41** Providers v1: Anthropic, OpenAI, Google Gemini, Mistral, Azure OpenAI. Called through Weir's own adapter interface over each official SDK (see §7.4).
- **FR-42** Switching an agent's model takes effect on the next call and needs no flow change.
- **FR-43** Agent turn: on a subscribed event, the runtime retrieves knowledge, builds the prompt, exposes granted contracts as tools, calls the model, and either replies (channel reply action) or calls a contract (publishes an event through the gateway with `source = agent`, `hop + 1`, same correlation, `causation = triggering event`). Each turn is stored and written to the ledger (`agent.turn`).
- **FR-44** Agent step in a flow: same runtime, but the output must be one of the node's allowed decisions plus a reason and optional text; output is schema-validated before checkpointing; invalid output counts as a failed attempt.
- **FR-45** Personal data fields listed in `policy.piiFields` are masked before text reaches a provider when `policy.redactPii` is on, and unmasked in the response inside the tenant.
- **FR-46** Playground: chat as a selected guest on the real bus; shows retrieval, contract calls, gateway verdicts, approvals raised and replies; side panel shows the live causation trace.
- **FR-47** Activity tab: turns and flow steps with cost.
- **FR-48** Fallback provider (organisation setting): on provider outage after retries, re-run the step on the fallback model and write `agent.fallback` to the ledger.

### 4.6 Knowledge

- **FR-50** Sources: uploads (txt, md, html, pdf, docx), plug-ins (SharePoint, Google Drive, Confluence, Notion, Supabase, website crawl) and live retrieval tools (for example the PMS reservations lookup).
- **FR-51** Ingestion: extract, clean, chunk (target 500 tokens, 60 overlap, split on headings first), embed, store in pgvector. Status `indexing` with progress, then `indexed` or `failed`.
- **FR-52** Retrieval: hybrid (vector cosine + Postgres full-text, reciprocal rank fusion), top K, scoped to the agent's sources, returns chunk ID, title, text, score. Retrieved chunk IDs are recorded with every agent decision.
- **FR-53** Test retrieval panel on the Knowledge page.
- **FR-54** Re-index and remove (removal warns which agents lose access).
- **FR-55** Plug-in permissions are mirrored: a chunk is only retrievable if the connection could read its document at sync time.

### 4.7 Flows

- **FR-60** Flow definition (see §6.3): trigger, settings (retries, timeout, concurrency, idempotency expression), nodes, edges. Status `draft|active|paused`.
- **FR-61** Node types: `trigger`, `record`, `http`, `message`, `code`, `agent`, `knowledge`, `condition`, `delay`, `wait`, `approval`, `emit`. Ports: `out`; condition `true|false`; approval `approved|rejected`.
- **FR-62** Builder: canvas (pan, zoom, fit, auto-arrange), palette (search, drag or click to add after the selected node), inspector per node type, connections by dragging or clicking ports, delete, duplicate, undo and redo (60 levels), keyboard shortcuts, live traffic overlay (executions per node in the last hour, live runs on edges).
- **FR-63** Views: Canvas, Code (generated TypeScript SDK equivalent, read-only in v1), Definition (JSON).
- **FR-64** Validation rules (errors block publish; warnings do not):
  - exactly one trigger, configured; trigger connected;
  - unreachable nodes (warning);
  - agent node has an agent whose provider is connected (error) and which is active (warning), and at least one decision;
  - condition reads an upstream step and has a comparison value (error); unconnected branch (warning);
  - approval has an `approved` branch;
  - emit has a valid event name and does not emit the flow's own trigger;
  - wait has a valid event; http uses https;
  - knowledge has at least one source (warning);
  - FR-34 approval rule;
  - duplicate step names (warning; names are checkpoint keys).
- **FR-65** Drafts persist server-side per flow with optimistic concurrency (`draft_revision`). Two editors: last save wins only if revision matches, otherwise prompt to reload.
- **FR-66** Publish: validates, shows diff (added, removed, changed nodes, connections, moved count, metadata), takes an optional change note, stores an immutable version with `definition_hash`, writes `flow.published`. Runs in flight keep their version.
- **FR-67** Test run: runs the current draft with a supplied payload; never randomly fails; emit steps are dry-run; all records labelled test. Changes to other systems (HTTP requests other than GET, record create, update and delete, and the same calls through `weir.fetch`) are simulated unless the person chooses to run the test for real (ADR 0009).
- **FR-68** Version history with restore-to-draft.
- **FR-69** Pause, resume, duplicate, delete (typed confirmation; runs and ledger retained).

### 4.8 Runs (durable execution)

- **FR-70** A run pins the flow version and snapshots its definition. Steps execute in graph order.
- **FR-71** Every step result is checkpointed (`steps` row with output) before the next step is scheduled. On worker crash or redeploy the run resumes from the last checkpoint; completed steps are not re-executed (memoised replay).
- **FR-72** Retries: per step `retries` (default from flow settings) with exponential backoff from 1 s (1, 2, 4, 8 … s, max 5 min), jitter ±20%.
- **FR-73** `delay`: durable sleep (pg-boss `startAfter`). `wait`: pause until an event with matching correlation (or configured field) arrives or timeout. `approval`: pause until decided.
- **FR-74** Run statuses: `queued`, `running`, `waiting`, `completed`, `failed`, `rejected`, `cancelled`.
- **FR-75** Actions: cancel (withdraws pending approvals), retry from failed step (marks prior steps `memoised`), replay on latest version (new run, same trigger event).
- **FR-76** Concurrency limit per flow: excess runs stay `queued` FIFO.
- **FR-77** Run timeout: run fails with `timeout` when wall time exceeds settings; waits and approvals count.
- **FR-78** Run page: header with status and version, alerts for waiting or failed, KPIs (duration, steps, tokens, cost), step timeline with mini Gantt, step detail (agent reasoning, input, output, logs), causation trace, ledger entries for the run; all live.

### 4.9 Approvals

- **FR-80** Approval created by an approval step: title, role, SLA, risk tier, requesting agent (origin of the chain), agent recommendation (decision, reason), context (trigger data), correlation.
- **FR-81** In-platform inbox only. Pending and decided tabs; detail shows recommendation, context, what happens if approved or rejected.
- **FR-82** Reject requires a comment. Approve comment optional. Decision is atomic (first decision wins; others get "already decided").
- **FR-83** SLA breach marks the item and notifies Admins. No auto-decision in production.
- **FR-84** Decision writes `approval.granted|rejected` and resumes the run immediately.

### 4.10 Ledger and privacy

- **FR-90** Ledger entry: `seq` (per workspace, gapless), `ts`, `type`, `actor {kind,id,label}`, `subject {kind,id}`, `correlation_id`, `summary`, `payload` (JSON), `payload_hash`, `prev_hash`, `hash`. Hash formula in §6.5.
- **FR-91** Append-only: no updates or deletes by the application role. Redaction and retention use dedicated database functions only.
- **FR-92** Verify integrity: recompute the chain for the workspace (streamed in batches), report count, head, anchor, first break. Verification itself is written (`ledger.verified`).
- **FR-93** Entry detail sheet with per-entry verification and links to subject.
- **FR-94** Export current view as JSON Lines (download from the production app; copy to clipboard is prototype-only).
- **FR-95** DSAR: find subject by name, email, phone or reservation across events, runs, steps, turns, approvals, ledger; export subject data; redact (typed confirmation `REDACT`, reason) which replaces PII fields with `[redacted]` and ledger payloads with a redaction record while keeping `payload_hash`; writes `dsar.redaction` with a digest of the subject key, never the key itself.
- **FR-96** Retention per workspace: ledger years, payload days, transcript days, legal hold. Nightly job enforces it; ledger payloads past retention are redacted (not deleted) with reason `retention`.

### 4.11 Guardrails

- **FR-100** Policies per workspace: loop detection, max hops (2..50), max agents per chain (1..20), token budget per run, rate limit per minute, idempotency window (1..1440 min), approval tier, PII redaction in prompts, PII field list. Changes write `policy.updated` with before and after.
- **FR-101** Turning off loop detection needs confirmation.
- **FR-102** Agent budgets view with inline edit.
- **FR-103** Recent interventions list.
- **FR-104** "Simulate a runaway loop" admin tool publishes a chain until blocked.

### 4.12 Developers

- **FR-110** API keys: name, scopes (`events:write`, `contracts:call`, `runs:read`, `approvals:write`, `ledger:read`), expiry (30, 90, 365 days or never with warning), shown once, stored as `sha256(secret)` plus prefix, revoke.
- **FR-111** Workspace MCP server (Streamable HTTP) at `/mcp/{workspace}`: `tools/list` returns active contracts the caller may call; `tools/call` publishes through the gateway. Auth: OAuth 2.1 (v1.1) or bearer API key with `contracts:call` (v1).
- **FR-112** HTTP API v1 (see §8).
- **FR-113** Inbound webhooks: endpoint URL per workspace, maps to one event name, HMAC-SHA256 signature header `Weir-Signature: t=<unix>,v1=<hex>` over `t.body`, 5-minute tolerance, secret shown once, test delivery.

### 4.13 Settings, notifications, shell

- **FR-120** Settings tabs: General, Workspaces, Members, Model providers, Usage and spend (usage meters, model spend and spend alerts), Data and privacy.
- **FR-121** Provider keys: encrypted (§9), test call before save, rotate, disconnect (pauses agents that use it, after confirmation).
- **FR-122** Notifications: approval needed, run failed, guardrail block, SLA breach; per user read state; bell menu; mark all read.
- **FR-123** Shell: collapsible sidebar, breadcrumbs, command palette (Cmd/Ctrl+K) across pages, flows, agents, contracts, runs, events and actions, live indicator, theme (light, dark, system), keyboard shortcuts dialog.

## 5. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-01 | Gateway accepts an event in p95 < 150 ms (excluding agent and flow work) at 50 events/s sustained on the reference EC2. |
| NFR-02 | Step scheduling overhead p95 < 250 ms between checkpoint and next step start. |
| NFR-03 | Console pages render first meaningful content < 1.5 s on broadband; live updates appear < 2 s after the database commit. |
| NFR-04 | No checkpointed step result is lost on process crash or deploy. |
| NFR-05 | Backups: continuous WAL archiving to S3 (RPO ≤ 5 min), nightly base backup, 35-day retention, restore drill monthly (RTO ≤ 2 h). |
| NFR-06 | Availability target 99.5% for v1 on a single instance; documented path to 99.9% (separate DB host or RDS, second app host). |
| NFR-07 | Accessibility: WCAG 2.2 AA; full keyboard operation including the canvas. |
| NFR-08 | Works at 360 px wide; builder is usable at 768 px and above. |
| NFR-09 | All timestamps stored UTC (`timestamptz`), shown in the organisation time zone. Currency GBP default per organisation. |
| NFR-10 | Observability: OpenTelemetry traces across api, engine, sandbox and provider calls; metrics and logs correlated by `trace_id` and `correlation_id`. |

## 6. Data contracts

### 6.1 Identifiers

TypeID format (`prefix_` + base32 UUIDv7): `org_`, `ws_`, `usr_`, `evt_`, `cor_`, `run_`, `stp_`, `apr_`, `ag_`, `ctr_`, `flw_`, `ks_`, `chk_`, `key_`, `whk_`, `ntf_`, `turn_`. Stored as `text` with a check constraint on prefix. Sortable by time.

### 6.2 Event envelope

```ts
interface WeirEvent {
  id: string;                 // evt_
  orgId: string; workspaceId: string;
  ts: string;                 // ISO 8601 UTC
  name: string;               // FR-21
  data: Record<string, unknown>;
  source: { kind: 'agent'|'flow'|'webhook'|'schedule'|'human'|'api'|'channel'|'mcp'; id?: string; label: string };
  correlationId: string;      // cor_
  causationId: string | null; // evt_
  hop: number;
  status: 'accepted'|'blocked';
  reason: string | null;
  checks: { k: string; ok: boolean | null; d: string }[]; // null = skipped
  contractId: string | null; contractVersion: number | null;
  idempotencyKey: string | null;
  test: boolean;
  meta: { replayOf?: string; fromRun?: string; viaTurn?: string; conversationId?: string };
}
```

### 6.3 Flow definition (versioned, stored as JSONB)

```ts
type NodeType = 'trigger'|'record'|'http'|'message'|'code'|'agent'|'knowledge'|'condition'|'delay'|'wait'|'approval'|'emit';
interface FlowDefinition {
  schemaVersion: 1;
  trigger: { kind: 'contract'|'event'|'webhook'|'schedule'; name: string; contractId?: string; cron?: string; filter?: string };
  settings: { retries: number; timeoutMinutes: number; concurrency: number; idempotency: string };
  nodes: FlowNode[];
  edges: { id: string; from: string; to: string; port: 'out'|'true'|'false'|'approved'|'rejected' }[];
}
interface FlowNode { id: string; type: NodeType; name: string; x: number; y: number; cfg: NodeConfig[NodeType]; }
```

Node config (zod schemas live in `packages/schemas/src/flow.ts`):

| Type | cfg |
|---|---|
| trigger | `{ kind, name, cron?, filter? }` |
| record | `{ connector: string, op: 'get'\|'create'\|'update'\|'delete', object: string, key: Template, fields?: Record<string, Template>, retries? }` |
| http | `{ method, url: Template, connectionId?: string, headers?: Record<string, Template>, body?: Template, retries? }` |
| message | `{ channel: 'conversation'\|'whatsapp'\|'sms'\|'email'\|'webchat', to: Template, template: Template, retries? }` |
| code | `{ source: string /* TypeScript */, timeoutMs?: number (≤ 10000), retries? }` |
| agent | `{ agentId, instruction, decisions: string[], outputSchema?: JSONSchema, retries? }` |
| knowledge | `{ sourceIds: string[], query: Template, topK: 1..20 }` |
| condition | `{ stepNodeId, field, op: 'eq'\|'neq'\|'in', value: string \| string[] }` |
| delay | `{ duration: string /* ISO 8601 duration or expression */ }` |
| wait | `{ event, match: 'correlationId' \| string /* data path */, timeout: string }` |
| approval | `{ title: Template, role: Role, approverGroupId?, sla: string }` |
| emit | `{ event, data?: Record<string, Template>, topic?: string }` |

`Template` uses `{{ event.data.x }}`, `{{ steps["Step name"].field }}`, `{{ run.correlationId }}`. Evaluated with a safe expression evaluator (no `eval`), missing paths resolve to `null` and log a warning.

### 6.4 Step record

`{ id, runId, nodeId, name, type, status: 'running'|'retrying'|'waiting'|'completed'|'failed'|'skipped', attempt, startedAt, endedAt, input, output, error, memoised, agent?: { agentId, provider, model, temperature, promptHash, retrievedChunkIds, tokensIn, tokensOut, costGbp }, logs: {ts, level, msg}[] }`

### 6.5 Ledger hashing

- `payload_hash = sha256_hex(JCS(payload))` (RFC 8785 canonical JSON), computed in the application.
- `hash = sha256_hex(prev_hash || '|' || seq || '|' || ts_epoch_ms || '|' || type || '|' || subject_id || '|' || payload_hash)`, computed inside `ledger_append()` in Postgres with `pgcrypto`.
- First entry of a workspace has `prev_hash = 64 × '0'`.
- `ledger_append` takes `pg_advisory_xact_lock(hashtext(workspace_id))`, reads the head, inserts, returns the row. It is the only insert path.

### 6.6 Ledger entry types

`event.received`, `event.blocked`, `run.started`, `run.completed`, `run.failed`, `run.rejected`, `run.cancelled`, `run.resumed`, `step.completed`, `step.retry`, `step.failed`, `agent.turn`, `agent.decision`, `agent.fallback`, `agent.created`, `agent.updated`, `agent.permissions`, `agent.paused`, `agent.activated`, `agent.deleted`, `approval.requested`, `approval.granted`, `approval.rejected`, `approval.sla_breached`, `flow.published`, `flow.paused`, `flow.resumed`, `flow.deleted`, `contract.published`, `contract.access`, `contract.deprecated`, `contract.reactivated`, `policy.updated`, `retention.updated`, `knowledge.indexed`, `knowledge.removed`, `key.created`, `key.revoked`, `provider.connected`, `provider.disconnected`, `member.invited`, `member.role`, `member.removed`, `sso.updated`, `ledger.verified`, `dsar.export`, `dsar.redaction`.

## 7. System architecture

### 7.1 Runtime containers (single EC2, Docker Compose)

| Service | Tech | Responsibility | Scale |
|---|---|---|---|
| `caddy` | Caddy 2 | TLS (Let's Encrypt), routing: `app.` to web, `api.` and `hooks.` and `mcp.` to api | 1 |
| `web` | Next.js (standalone output) | Console UI, server components, server actions, Better Auth handlers | 1 to 2 |
| `api` | Fastify | Public API v1, webhooks, MCP server, SSE fan-out, SCIM | 1 to 2 |
| `engine` | Node worker + pg-boss | Gateway routing, run advancement, agent turns, scheduling, ingestion, retention | 2+ |
| `sandbox` | Node + isolated-vm | Executes code steps; internal network only | 1 to 2 |
| `postgres` | Postgres 16 + pgvector + pgcrypto | All state, queues (pg-boss schema), NOTIFY | 1 |
| `walg` | WAL-G | Continuous WAL archive and base backups to S3 | 1 |
| `otel-collector` | OpenTelemetry Collector | Receives OTLP, exports to the chosen backend | 1 |

Networks: `edge` (caddy, web, api), `internal` (everything except caddy). `sandbox` is on a third network `sandbox_net` reachable only by `engine`, with no outbound internet.

### 7.2 Flow of an agent-triggered process

1. A guest message arrives at `hooks.` (webhook), the api verifies HMAC and calls `gateway.publish()`.
2. Gateway checks pass; the event row and `event.received` ledger entry commit in one transaction; `pg_notify('ws:<id>', '<event id>')`.
3. In the same transaction the router enqueues `agent.turn` jobs for subscribed agents and `run.start` jobs for matching flows (pg-boss `send` inside the transaction via the shared client).
4. Engine picks `agent.turn`, retrieves knowledge, calls the provider adapter, and publishes a contract event (hop + 1) through the gateway.
5. The contract's flow starts a run; each step job advances one node, checkpoints, and enqueues the next (`run.advance`, `singletonKey = runId`).
6. Approval steps set the run to `waiting` and create an approval; deciding enqueues `run.advance`.
7. Emit steps publish through the gateway; other flows and waiting runs react.
8. Every state change writes the ledger and notifies; the api fans out to SSE subscribers.

### 7.3 Engine job types (pg-boss queues)

| Queue | Payload | Policy |
|---|---|---|
| `run.start` | `{ runId }` | retry 5, backoff |
| `run.advance` | `{ runId }` | singletonKey runId; retry with backoff for infra errors only |
| `run.timeout` | `{ runId }` | startAfter = deadline |
| `wait.timeout` | `{ runId, stepId }` | startAfter = timeout |
| `agent.turn` | `{ agentId, eventId }` | retry 3 |
| `schedule.tick` | `{}` | cron every minute; publishes due schedule triggers |
| `knowledge.ingest` | `{ sourceId, documentId }` | retry 3 |
| `retention.sweep` | `{}` | cron 02:30 daily |
| `approval.sla` | `{ approvalId }` | startAfter = SLA |
| `notify.digest` | `{}` | future |

Advancement algorithm (`run.advance`):
```
BEGIN
  SELECT run FOR UPDATE SKIP LOCKED   -- skip if another worker holds it
  if run not running: COMMIT; return
  node = snapshot.nodes[run.cursor]
  step = latest step for node (or insert new 'running' step, attempt 1)
  if step.status == 'completed': move cursor (see next), enqueue advance, COMMIT, return   -- memoised
COMMIT
execute node outside the transaction (with OTel span), honouring timeouts
BEGIN
  re-lock run; if run cancelled meanwhile: discard result
  on success: write output, status completed, ledger, compute next via edges/ports, update cursor or finish
  on failure: attempt+1, retrying with backoff (enqueue advance startAfter) or failed + finish
COMMIT
```
Side-effecting nodes pass an idempotency key `run.id + ':' + node.id + ':' + firstAttempt` to connectors so that neither a crash between execution and checkpoint nor an automatic retry can double-charge (connectors must honour it or document their limitation). `firstAttempt` is the first attempt of the current series: automatic retries keep the key, and "Retry from failed step" starts a new series with a new key (ADR 0007).

### 7.4 Model provider adapter

```ts
interface ModelAdapter {
  provider: ProviderId;
  complete(req: {
    model: string; system: string; messages: ChatMessage[];
    tools?: ToolDef[];            // from contracts (JSON Schema)
    responseSchema?: JSONSchema;  // for agent steps
    temperature: number; maxTokens: number;
    signal: AbortSignal; traceparent?: string;
  }): Promise<{ text?: string; toolCalls?: { name: string; args: unknown }[]; json?: unknown; usage: { in: number; out: number }; raw: unknown }>;
  testKey(apiKey: string): Promise<void>;
  price(model: string): { inPer1k: number; outPer1k: number }; // GBP, from priced_models table
}
```
One implementation per provider in `packages/providers/src/<provider>.ts` using the official SDK. Contract tool names map dots to underscores and back. Errors normalised to `ProviderError { kind: 'rate_limit'|'overloaded'|'auth'|'invalid_request'|'timeout'|'unknown', retryable }`.

### 7.5 Code sandbox protocol

- Engine posts `{ source, input: { event, steps, run }, timeoutMs, memoryMb: 128 }` to `sandbox:8080/execute` with an internal shared secret.
- Sandbox transpiles TypeScript with esbuild `transform`, runs in a fresh `isolated-vm` isolate (Node started with `--no-node-snapshot`), exposes only `console` (captured), `crypto.randomUUID`, and `weir.fetch(connectionId, req)` which calls back to the engine over a capability token scoped to that step's allowed connections.
- Returns `{ ok, value | error, logs, durationMs }`. Values must be JSON-serialisable and ≤ 256 KB.

## 8. HTTP API v1

Base `https://api.<domain>/v1`. JSON. Auth `Authorization: Bearer <api key>`. Errors use RFC 9457 problem details `{ type, title, status, detail, code, checks? }`. Rate limit headers `RateLimit-*`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| POST | /events | events:write | `Idempotency-Key` header optional. 202 accepted with event, runs, checks; 422 blocked with checks |
| POST | /contracts/{name} | contracts:call | Body = contract data |
| GET | /events/{id} | runs:read | |
| GET | /runs?status&flowId&cursor | runs:read | cursor pagination |
| GET | /runs/{id} | runs:read | includes steps |
| POST | /runs/{id}/retry | runs:write (Builder key) | |
| POST | /runs/{id}/cancel | runs:write | |
| POST | /approvals/{id} | approvals:write | `{ decision, comment }` |
| GET | /ledger?correlationId&type&cursor | ledger:read | |
| GET | /stream?topics=events,runs | any read | SSE; `Last-Event-ID` resume |
| POST | /hooks/{workspace}/{endpoint} | HMAC | inbound webhooks |
| ALL | /mcp/{workspace} | contracts:call | MCP Streamable HTTP |
| ALL | /scim/v2/* | SCIM bearer | Users, Groups |

## 9. Security

- **SEC-01** Tenant isolation: every tenant table has Postgres RLS policies on `org_id` (and `workspace_id` where present) using `current_setting('app.org_id')` and `current_setting('app.workspace_ids')`. Application connects as `weir_app` (no BYPASSRLS). Migrations run as `weir_owner`.
- **SEC-02** Every database access goes through `withTenant(ctx, fn)` which sets the settings with `set_config(..., true)` inside a transaction. A lint rule forbids importing the raw db client outside `packages/db`.
- **SEC-03** Secrets at rest (provider keys, connection credentials, webhook secrets): AES-256-GCM with a per-organisation data key; data keys wrapped by an AWS KMS key via the EC2 instance role. Plaintext never logged, never sent to the browser after save.
- **SEC-04** API keys stored as SHA-256 of the secret plus a 12-char prefix for lookup.
- **SEC-05** Sandbox: no network except the capability callback, CPU and memory limits, separate container on an isolated network, seccomp default profile, read-only filesystem, non-root user.
- **SEC-06** CSRF: same-site cookies, Better Auth CSRF protection, server actions origin check.
- **SEC-07** Content Security Policy with nonces on the console.
- **SEC-08** Webhook replay protection: timestamp tolerance and signature check with constant-time compare.
- **SEC-09** PII masking before provider calls (FR-45). Prompts and outputs stored in the tenant only.
- **SEC-10** Audit: every privileged action writes the ledger (types in §6.6).
- **SEC-11** Dependency and container scanning in CI; no critical vulnerabilities at release.

## 10. Data model (tables)

All tables: `id text pk`, `created_at timestamptz default now()`, `updated_at timestamptz`, `org_id text not null` (except global reference tables). Workspace-scoped tables add `workspace_id text not null`.

| Table | Key columns |
|---|---|
| organisations | name, slug unique, region, plan, time_zone, require_mfa, sso_enforced (`region` and `plan` are no longer used) |
| workspaces | org_id, name, description |
| users / sessions / accounts / verifications / two_factors / passkeys | Better Auth managed |
| members | org_id, user_id, role, status, invited_by |
| sso_providers, scim_tokens | Better Auth / SCIM |
| provider_credentials | org_id, provider, encrypted_key, key_hint, routing, status |
| org_settings | org_id, fallback_provider, currency |
| policies | workspace_id unique, loop_detect, max_hops, max_agents, run_token_budget, rate_limit, idem_window_min, approval_tier, redact_pii, pii_fields text[], retention jsonb, legal_hold |
| agents | workspace_id, name, purpose, provider, model, system_prompt, temperature, max_tokens, daily_budget_gbp, status |
| agent_knowledge, agent_contracts, agent_subscriptions | join tables |
| contracts | workspace_id, name, current_version, risk, approval_policy, status (unique workspace_id+name) |
| contract_versions | contract_id, version, title, description, fields jsonb, json_schema jsonb, note, published_by |
| flows | workspace_id, name, description, status, current_version, draft jsonb, draft_revision |
| flow_versions | flow_id, version, definition jsonb, definition_hash, note, published_by |
| flow_triggers | flow_id, kind, name, contract_id, cron (denormalised index for routing) |
| events | workspace_id, name, data jsonb, source jsonb, correlation_id, causation_id, hop, status, reason, checks jsonb, contract_id, contract_version, idempotency_key, test, meta jsonb, ts. Indexes: (workspace_id, ts desc), (workspace_id, correlation_id), (workspace_id, name, ts desc), partial unique on (workspace_id, idempotency_key) where status='accepted' with window enforced in code |
| runs | workspace_id, flow_id, flow_version, snapshot jsonb, event_id, correlation_id, hop, status, cursor, wait_for jsonb, cost_gbp, tokens, test, replay_of, resumes, error, started_at, ended_at |
| steps | run_id, node_id, name, type, status, attempt, input jsonb, output jsonb, error, memoised, agent jsonb, logs jsonb, started_at, ended_at |
| agent_turns | workspace_id, agent_id, event_id, correlation_id, message, intent, retrieved jsonb, action, contract_name, call_event_id, reply, tokens_in, tokens_out, cost_gbp |
| approvals | workspace_id, run_id, step_id, flow_id, title, role, sla_due_at, risk, requested_by_agent, recommendation jsonb, context jsonb, correlation_id, status, decided_by, decided_at, comment |
| knowledge_sources | workspace_id, name, kind, plugin, config jsonb, status, progress, doc_count, chunk_count, last_synced_at |
| knowledge_documents | source_id, external_id, title, acl jsonb, checksum |
| knowledge_chunks | document_id, source_id, ordinal, title, text, tsv tsvector, embedding vector(1536) (HNSW index) |
| ledger_entries | pk (workspace_id, seq), ts, type, actor jsonb, subject jsonb, correlation_id, summary, payload jsonb, payload_hash, prev_hash, hash, redacted bool |
| api_keys | workspace_id, name, prefix, secret_hash, scopes text[], expires_at, last_used_at, status |
| webhooks | workspace_id, name, slug, event_name, secret_enc, status, received_count |
| connections | workspace_id, kind, name, config_enc |
| notifications | workspace_id, user_id null = role broadcast, kind, title, body, href, read_at |
| usage_counters | org_id, period, events, runs, steps, tokens |
| priced_models | provider, model, in_per_1k_gbp, out_per_1k_gbp, effective_from |

## 11. Out of scope for v1

- Plans, licence keys, billing and invoices. Usage is metered and shown.
- Published TypeScript SDK and `weir push/pull` CLI (definition format and generated code view ship in v1 so the SDK can follow without migration).
- OAuth 2.1 for MCP (bearer keys in v1).
- Slack or Teams approvals (decided: inbox only).
- Multi-region deployment, high-availability database.

## 12. Acceptance (release gate)

1. The prototype's main journeys pass as Playwright tests against the real system: sign-in with 2FA, playground early check-in with approval and reply, maintenance chain with await reply, refund with rejection, blocked amend, send event with schema failure, replay, retry from failed step, publish a flow version, DSAR redaction followed by ledger verification.
2. Tenant isolation test suite: every API route and server action called with another tenant's IDs returns 404, and RLS denies direct SQL as `weir_app`.
3. Chaos test: kill `engine` containers during 200 concurrent runs; all runs finish with no duplicated side effects and no lost checkpoints.
4. Restore drill from S3 backups to a fresh instance succeeds within RTO.
5. Load test meets NFR-01 and NFR-02.
6. Accessibility audit (axe + manual keyboard pass) shows no serious issues.
