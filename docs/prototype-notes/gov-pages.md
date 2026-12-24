# Prototype notes: governance, developer and settings pages

Source: `docs/prototype/js/pages-gov.js` (with helpers from `core.js`, `sim.js`, `data.js`). Covers: Audit ledger (Entries, Data subject requests, Retention), Guardrails, Developers (API keys, MCP server, HTTP API, Webhooks, SDK), Settings (General, Workspaces, Members, Model providers, Billing and usage, Data and privacy), shell menus (org/workspace switcher, user menu, notifications, keyboard shortcuts, profile), Not found.
Relevant docs: FR-90..96, FR-100..104, FR-110..113, FR-120..123, T1.9, T6.1..T6.3, T7.4..T7.9. SPEC wins on conflict; see "Discrepancies" at the end.

Copy below is verbatim (curly quotes and `…` as in the prototype). `{x}` = interpolated value.

## Shared conventions used on these pages

- Page header (`pageHead`): H1 title, one-line description, optional actions on the right.
- Tabs (`utabs`): underline tabs, `role="tablist"`, each `role="tab"` with `aria-selected`. Tab state is per page (`lgTab`, `devTab`, `settingsTab`). Production: `/settings/[tab]` per CONVENTIONS §9.
- Status badges (icon + word) from `STATUS` map: `active` "Active" (circle-dot, success), `revoked` "Revoked" (ban, secondary), `expired` "Expired" (clock, secondary), `invited` "Invited" (mail, outline), `connected` "Connected" (plug-zap, success), `disconnected` "Not connected" (unplug, secondary), `blocked` "Blocked" (shield-alert, danger).
- Risk badge: "Low risk" (success), "Medium risk" (warning), "High risk" (danger).
- Empty state: icon, H3 title, one sentence.
- Confirm dialog: title, description, footer buttons "Cancel" (outline) + confirm label (destructive style when `danger`).
- Toast: title + optional description, optional action button; auto-dismiss 4.2 s (7 s with action); max 4 stacked; kinds ok/bad/inf/warn.
- Copy helper: copies to clipboard, toast with the `data-what` label (default "Copied to clipboard"); fallback dialog "Copy manually" / "Your browser blocked clipboard access in this frame. Select the text below and copy it." / "Done".
- Every mutating action below writes a ledger entry with actor `{ kind: 'human', id, label: <user name> }` unless stated otherwise.

---

## 1. Audit ledger (`/ledger`)

Sidebar group "Govern", item "Audit ledger" (icon book-lock).

**Header**
- Title: "Audit ledger"
- Description: "Append-only and hash-chained per workspace. Every event, agent decision, step, approval and configuration change is written here and can be independently verified."
- Actions: "Export view" (outline, copy icon) · "Verify integrity" (primary, shield-check icon)
- Below header: verification result slot (persists across tab switches until dismissed or workspace switch).
- Tabs: "Entries" · "Data subject requests" · "Retention"

### 1.1 Entries tab

Toolbar:
- Search input (search icon, max-width 380 px), placeholder "Search summary, correlation, subject or hash", aria-label "Search ledger". Matches case-insensitive substring over: summary, correlationId, subject.id, hash, actor.label, seq. Typing resets to page 1 and re-renders list only.
- Select, aria-label "Entry type": first option "All entry types", then type groups (below). Filters by group membership.
- "Clear" (ghost, x icon) shown only when search or type is set; clears both.

Type groups (`LTYPES`):

| Group | Types |
|---|---|
| Events | event.received, event.blocked |
| Runs and steps | run.started, run.completed, run.failed, run.rejected, run.cancelled, run.resumed, step.completed, step.failed, step.retry |
| Agents | agent.turn, agent.decision, agent.created, agent.updated, agent.permissions, agent.paused, agent.activated, agent.deleted |
| People | approval.requested, approval.granted, approval.rejected |
| Configuration | flow.published, flow.paused, flow.resumed, flow.deleted, contract.published, contract.access, contract.deprecated, contract.reactivated, policy.updated, knowledge.indexed, knowledge.removed, key.created, key.revoked, provider.connected, provider.disconnected, member.invited, member.role, member.removed |
| Privacy | dsar.redaction, dsar.export, retention.updated |

Type badge (mono, 11.5 px) colour: danger if `event.blocked` or type ends `failed`/`rejected`; agent (blue) if starts `agent`; warning if starts `approval`; info if starts `dsar` or `policy`; else secondary.

Table (newest first, 50 per page, rows clickable → entry sheet):

| Column | Content | Hidden on small |
|---|---|---|
| # | seq (numeric, mono) | no |
| Time | `HH:mm:ss` (mono) | no |
| Type | type badge | no |
| Actor | actor.label | yes |
| Summary | summary + badge "redacted" (info) if redacted | no |
| Hash | first 10 chars of hash + "…" | yes |

- Footer: "{n} entries · page {p} of {total}" left; buttons "Newer" (chevron-left) and "Older" (chevron-right), outline sm, disabled at bounds. Paging scrolls view to top.
- Empty: icon book-lock, "No entries match", "Try a different search or type."
- Live: list refreshes on new entries only when on Entries tab and page 1.
- Deep links: correlation links elsewhere ("View on ledger", `ledgerFor`) set search = correlation ID (or agent name) and open Entries tab.

### 1.2 Entry sheet (right sheet)

- Title "Entry #{seq}"; subtitle: type badge + full date-time.
- Verification alert at top (recomputes payload digest from payload unless redacted, then entry hash from `prevHash|seq|ts|type|subject.id|payloadHash`):
  - ok: "Hash verified" / "Recomputed from the previous hash, sequence, time, type, subject and payload digest."
  - bad: "Hash mismatch" / "This entry does not match its recorded hash."
- Key-value list: Summary; Actor "{label} ({kind})"; Subject "{kind} {link}"; Correlation (link button → ledger filtered by it, or "–"); Previous hash; Payload digest; Entry hash (full hashes).
- Subject link by kind: event → opens event sheet; run → `#run-{id}`; agent → agent name link; flow → flow name link; otherwise mono ID text.
- H3 "Payload": JSON viewer; if redacted, info alert (eye-off) "Personal data redacted" / "Removed by {by} on {date time} for {reason}. The digest is kept, so the chain still verifies."

### 1.3 Verify integrity

1. Result slot shows info alert with spinner "Verifying the chain…" and a progress bar.
2. On completion:
   - Success (ok alert, dismiss x "Dismiss"): "Chain intact: {count} entries verified" / "Head {head}, anchored at {anchor}. Checked {HH:mm:ss}. Redacted entries verify through their retained digests."
   - Failure (bad alert, no dismiss): "{n} entries failed verification" / "First break at #{seq}. Investigate before relying on this range."
3. Writes `ledger.verified`, subject `{ kind: 'ledger', id: ws }`, summary "Integrity check by {name}: {count} entries, {bad} failures", payload `{ head }`.
- Verification checks per entry: `prevHash` equals previous entry's hash, recomputed hash equals stored, recomputed payload digest equals stored (redacted entries use stored digest). Anchor = first entry's `prevHash`; head = last entry's hash.
- Also reachable from command palette "Verify ledger integrity" and the post-redaction toast action "Verify".

### 1.4 Export view

- Exports the current filtered list (max 500 entries) as JSON Lines, one object per entry: `{ seq, ts (ISO), type, actor, subject, correlationId, summary, payloadHash, prevHash, hash }` (payload not included).
- Toast "Copied {n} entries as JSON Lines".
- Writes ledger `dsar.export`, subject `{ kind: 'ledger', id: ws }`, summary "{name} exported {n} ledger entries".

### 1.5 Data subject requests tab

Two-column grid.

Left card "Find a data subject" / "Search by name, email, phone or reservation reference across events, runs, agent turns, approvals and the ledger."
- Form: input (scan-search icon) placeholder "e.g. Amelia Hart or AA-24811"; button "Search".
- Fewer than 3 characters → toast "Type at least 3 characters" (bad).
- Match rule (prototype): case-insensitive substring of the JSON of: event `data`; run `trigger`; non-redacted ledger `payload`; agent turn `message`/`reply`; approval `context`. Workspace-scoped.
- Results (when any match): 4 stat tiles "Events", "Runs", "Agent turns", "Ledger entries" (approvals counted in total and in the confirm text but no tile).
- Buttons: "Export subject data" (outline, copy icon) · "Redact personal data" (destructive, eye-off icon).
- H4 "Most recent mentions": last 6 matching events: event name (code), date-time, "Open" (ghost xs → event sheet).
- No results: "No personal data found for “{q}” in this workspace."

Right card "How redaction works":
- "Payloads with personal data are replaced with a redaction record. Each ledger entry keeps its payload digest, so the hash chain still verifies and the audit trail stays intact."
- "The redaction itself is written to the ledger with who, when and why. Request handling follows your data protection process and the 30-day response deadline."

Export subject data:
- JSON `{ subject: q, exportedAt, events: [{ id, name, ts, data }], agentTurns: [{ ts, message, reply }], runs: [{ id, flow, status }] }` (approvals and ledger not included).
- Toast "Subject data copied as JSON".
- Ledger `dsar.export`, subject `{ kind: 'dsar', id: 'dsar' }`, summary "Subject access export for “{q}” by {name}", payload `{ counts: { events, runs } }`.

Redact personal data (confirm dialog, danger):
- Title "Redact personal data?"
- Description: "Removes personal fields matching “{q}” from {n} event(s), {n} run(s), {n} agent turn(s), {n} approval(s) and {n} ledger payload(s). This cannot be undone." (pluralised)
- Field "Reason" select: "Erasure request (GDPR Art. 17)" (default) · "Retention period expired" · "Data entered in error".
- Field "Type REDACT to confirm" (exact, case-sensitive; mismatch sets aria-invalid, focuses, keeps dialog open).
- Confirm button "Redact permanently".
- Effect (prototype): in matched events/run trigger/step input+output/approval context, keys in `['guestName','email','phone','message','description','reason']` (any depth) set to `"[redacted]"`; matched turns: message and reply both `"[redacted]"`; matched ledger entries: payload replaced by `{ redacted: true, by, at, reason }`, `redacted = true`, digest kept.
- Ledger `dsar.redaction`, subject `{ kind: 'dsar', id: digest(q) }`, summary "{name} redacted personal data for one subject ({reason}): {n} ledger payloads, {n} events", payload `{ subjectDigest: digest(lowercase q), counts: { events, runs, ledger } }`.
- Clears search; toast "Personal data redacted" / "Run Verify integrity to confirm the chain is intact." with action "Verify".

### 1.6 Retention tab

Card (max 720 px) "Retention" / "How long each kind of data is kept in this workspace". 2-col grid:

| Field | Control | Default/seed | Hint |
|---|---|---|---|
| Ledger entries | select: 1 year, 3 years, 6 years, 7 years, 10 years | 6 years | "Digests are kept for the full period even when payloads are redacted." |
| Event and run payloads (days) | number 7..3650 | 400 | |
| Conversation transcripts (days) | number 1..3650 | 90 | |
| Legal hold | switch "Suspend deletion for this workspace" | off | |

- Button "Save retention".
- Invalid → toast "Check the values" / "Payloads 7 to 3650 days, transcripts 1 to 3650 days." (bad).
- Saves; ledger `retention.updated`, subject `{ kind: 'policy', id: ws }`, summary "Retention updated by {name}", payload `{ ledger, payloads, transcripts, hold }`. Toast "Retention saved" / "Recorded on the ledger."
- No nightly sweep is simulated.

---

## 2. Guardrails (`/guardrails`)

Sidebar group "Govern", item "Guardrails" (icon shield).

Header: "Guardrails" / "Workspace policies the gateway enforces on every event before anything runs. Changes take effect immediately and are recorded on the ledger." Action: "Simulate a runaway loop" (outline, repeat icon).

Layout: main grid; left = Policies form; right column = Agent budgets card, Recent interventions card.

### 2.1 Policies form

Card "Policies" / "Last changed by {by}, {relative time}".

| Control | id/key | Type | Range / options | Seed |
|---|---|---|---|---|
| "Loop detection" — "Refuse events whose causation chain is longer than the hop limit" | loopDetect | switch | | on |
| "Max hops per chain" — hint "Message → contract → flow → reply is 4 hops" | maxHops | number | 2..50 | 8 |
| "Max agents in one chain" | maxAgents | number | 1..20 | 4 |
| "Token budget per run" | runTokens | number step 1000 | ≥ 1000 | 60000 |
| "Events per minute (rate limit)" | rateLimit | number | ≥ 10 | 600 |
| "Idempotency window (minutes)" | idemWindow | number | 1..1440 | 60 |
| "Flows need human approval for" | approvalTier | select | `high` "High-risk contracts", `medium` "Medium and high risk", `low` "Every contract" | high |
| "Redact personal data in prompts" — "Masked before text reaches a model provider; unmasked only inside your tenant" | redactPii | switch | | on |
| "Fields treated as personal data" | piiFields | text (mono), comma-separated | | "guestName, email, phone" |

- Footer: "Reset" (outline, discards unsaved edits) · "Save policies".
- Validation (first failing message shown inline below form, in order): "Max hops must be 2 to 50." · "Max agents must be 1 to 20." · "Token budget must be at least 1,000." · "Rate limit must be at least 10." · "Idempotency window must be 1 to 1440 minutes."
- No changes → toast "No changes to save" (info).
- Turning loop detection off (was on) → confirm (danger): "Turn off loop detection?" / "Agents and flows that emit events to each other could loop without limit and run up model costs. Only do this for a short investigation." / "Turn off".
- Save: updates `updated` and `by`; ledger `policy.updated`, subject `{ kind: 'policy', id: ws }`, summary "{name} changed {comma list of keys}", payload `{ before: {changed keys}, after: {changed keys} }`. Toast "Policies saved" / "{n} setting(s) changed. Enforced from the next event."

### 2.2 Agent budgets card

"Agent budgets" / "At 100% the gateway refuses that agent’s contract calls". One meter per workspace agent:
- Agent name (link to agent), "{spent today £} / {budget £}" where budget is a link button (aria "Edit budget for {name}"), progress bar: warn > 70%, bad > 90% (capped 100%).
- Spend = sum of agent turn costs + agent step costs over the last 24 h.
- Empty: "No agents."
- Live-updating.

Budget dialog: title "Daily budget for {agent}"; field "Budget (£ per day)" number min 1; hint "Spent today: {£}"; footer "Cancel" / "Save". Invalid → toast "Budget must be at least £1". Save → ledger `agent.updated`, subject agent, summary "{agent} daily budget {£old} → {£new} by {name}", payload `{ before, after }`; toast "Budget updated" / "{agent}".

Seed agents/budgets (GBP/day): arvel: Guest Experience (ag_guest) 40, Operations Policy (ag_ops) 15, Maintenance Coordinator (ag_maint) 20, Revenue and Billing (ag_rev) 10; ndk: Guest Experience DK (ag_dk) 25, Operations Reporter (ag_report) 5; ngn: Supplier Sourcing (ag_source) 30.

### 2.3 Recent interventions card

"Recent interventions" / "{n} in the demo window" (n = blocked events in workspace). List of last 8 blocked events, newest first; each row is a button → event sheet: shield-alert icon, event name (code), reason (xs muted), relative time. Empty: "Nothing blocked yet." Live-updating.

### 2.4 Simulate a runaway loop

- Publishes `loop.test.ping` events with one correlation ID, each caused by the previous, hop 0,1,2… up to `maxHops + 1`, stopping at the first blocked. Data `{ note: 'Guardrail demonstration', hop }`; source `{ kind: 'human', label: '{name} (loop test)' }`.
- Gateway hop check detail "{hop} of {maxHops}" (+ " (loop detection off)"); block reason "Hop limit exceeded ({hop} of {max}): possible loop between flows or agents".
- Toast if blocked: "Loop stopped by the gateway" / {reason} (ok); else "Loop was not stopped" / "Loop detection is off for this workspace." (warn). Action "Trace" → event sheet of last event.

---

## 3. Developers (`/developers`)

Sidebar group "Platform", item "Developers" (icon code-xml).

Header: "Developers" / "Everything you need to connect systems and agents from any vendor: API keys, the MCP server, the HTTP API, inbound webhooks and the TypeScript SDK." No actions.
Tabs: "API keys" · "MCP server" · "HTTP API" · "Webhooks" · "SDK".

### 3.1 API keys tab

Intro row: "Keys authenticate the HTTP API, SDK and MCP server. Each is scoped to this workspace." + button "Create key" (plus icon).

Table:

| Column | Content |
|---|---|
| Name | name (500 weight); sub-line "Created {date} by {name}" + " · expires {date}" if set |
| Key | "{prefix}…" mono |
| Scopes (hide-sm) | outline mono badge per scope |
| Last used (hide-sm) | relative time or "Never" |
| Status | badge Active / Revoked |
| (Actions, sr "Actions") | trash icon button (aria "Revoke {name}") only when active |

Empty: icon key-round, "No API keys", "Create a key to send events from your systems."

Seed (workspace arvel):

| id | Name | Prefix | Scopes | Created | Last used | Status | By |
|---|---|---|---|---|---|---|---|
| k1 | Guest chat widget | cdt_live_8f2a | events:write | 50 d ago | 20 s ago | active | Morgan West |
| k2 | PMS webhook relay | cdt_live_c41e | events:write, contracts:call | 44 d ago | 4 min ago | active | Priya Shah |
| k3 | Reporting export | cdt_live_09bd | ledger:read, runs:read | 120 d ago | 9 d ago | active | Morgan West |
| k4 | Old staging key | cdt_test_77aa | events:write | 200 d ago | 95 d ago | revoked | Morgan West |

Create key dialog "Create API key":
- "Name" placeholder "e.g. PMS integration".
- Fieldset legend "Scopes", checkboxes (code + muted label): `events:write` "Send events" (checked by default) · `contracts:call` "Call contracts (MCP and API)" · `runs:read` "Read runs" · `approvals:write` "Decide approvals" · `ledger:read` "Read the ledger".
- "Expires" select: "In 30 days" · "In 90 days" (default) · "In 1 year" · "Never (not recommended)".
- Footer "Cancel" / "Create key".
- Errors inline: name < 3 chars "Name the key so you know where it is used."; no scope "Choose at least one scope."
- Secret format (prototype): `cdt_live_` + 32 chars [a-z0-9]; stored prefix = first 13 chars.
- Ledger `key.created`, subject `{ kind: 'key', id: prefix }`, summary "API key “{name}” created by {name} with {scopes}", payload `{ scopes }`.
- Show-once dialog: title "Copy your key now", desc "For security it will not be shown again."; read-only mono input (aria "API key") + copy icon button (aria "Copy key", toast "API key copied"); warn alert "Store it in your secrets manager. Anyone with it can act with these scopes."; footer single button "I’ve stored it".

Revoke confirm (danger): "Revoke “{name}”?" / "Requests using this key fail immediately with 401. This cannot be undone." / "Revoke key". Ledger `key.revoked`, subject key prefix, summary "API key “{name}” revoked by {name}". Toast "Key revoked" / {name}.

### 3.2 MCP server tab

Left column:
- Card "Workspace MCP server" / "Any MCP client, from any vendor, can list and call your contracts as tools." Badge "Online" (connected style).
  - Endpoint: `https://mcp.weirlabs.ai/{ws}` (click to copy)
  - Transport: "Streamable HTTP"
  - Auth: "OAuth 2.1, or a bearer API key with `contracts:call`"
  - Tools: "{n} contract(s), filtered by the caller’s grants"
  - Button "Test handshake" (outline sm, plug-zap) → toast "Handshake OK" / "initialize → tools/list returned {n} tool(s) in {ms} ms".
- Card "Client configuration" with "Copy" (ghost xs; toast "Config copied"):
  ```json
  { "mcpServers": { "weir": { "type": "http", "url": "https://mcp.weirlabs.ai/{ws}", "headers": { "Authorization": "Bearer ${WEIR_KEY}" } } } }
  ```
  Note: "Works with Claude, OpenAI Agents and any client that speaks MCP. Calls go through the same gateway checks and land on the same ledger."

Right card "Tools exposed": one row per active contract linking to the contract: scroll-text avatar, tool name (dots → underscores, mono), contract title, risk badge. Empty: "No active contracts."

### 3.3 HTTP API tab

Left card "Send an event" / "POST /v1/events":
```
curl https://api.weirlabs.ai/v1/events \
  -H "Authorization: Bearer $WEIR_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: AA-24811:early" \
  -d '{
    "name": "guest.checkin.early_request",
    "data": {
      "reservationId": "AA-24811",
      "guestName": "Amelia Hart",
      "requestedTime": "12:30",
      "conversationId": "conv_1"
    }
  }'
```
Right card "Response" / "202 Accepted, or 422 when a gateway check fails":
```json
{ "id": "evt_1x8f", "status": "accepted", "correlationId": "cor_9k2a", "hop": 0,
  "runs": [{ "id": "run_4d1c", "flow": "Early check-in request", "version": 7 }],
  "checks": { "schema": "pass", "permission": "pass", "hop": "0 of 8", "idempotency": "new" } }
```
H4 "Other endpoints" (method badge, path, description):
- GET `/v1/runs/{id}` "Run with steps and outputs"
- POST `/v1/runs/{id}/retry` "Resume from the failed step"
- POST `/v1/approvals/{id}` "Approve or reject"
- GET `/v1/ledger?correlationId=` "Ledger entries with hashes"
- POST `/v1/contracts/{name}` "Call a contract"

### 3.4 Webhooks tab

Intro: "Inbound endpoints turn third-party webhooks into typed events. Signatures are verified with HMAC-SHA256." + button "Add endpoint" (plus).

Table: Endpoint (name; URL mono xs, click to copy) · Publishes (`event` code) · Signing secret (hide-sm, masked mono) · Received (num, hide-sm) · action "Send test" (outline xs). No status column, no edit/delete/rotate.

Empty: icon webhook, "No inbound webhooks", "Add one to receive events from your PMS, CRM or chat channels."

Seed:

| id | ws | Name | Event | URL | Secret (masked) | Received |
|---|---|---|---|---|---|---|
| wh1 | arvel | PMS bookings | pms.booking.created | https://hooks.weirlabs.ai/in/arvel/pms-bookings | whsec_••••3d9f | 1284 |
| wh2 | arvel | WhatsApp guest messages | guest.message.received | https://hooks.weirlabs.ai/in/arvel/whatsapp | whsec_••••a01c | 9021 |
| wh3 | ngn | Client portal requests | ngn.client.request.received | https://hooks.weirlabs.ai/in/ngn/portal | whsec_••••77e0 | 412 |

Add dialog "Add inbound webhook": "Name" placeholder "e.g. Housekeeping app"; "Publishes event" (mono) placeholder "housekeeping.room.ready"; footer "Cancel" / "Create endpoint". Errors: name < 3 "Add a name."; event not matching `^[a-z0-9_]+(\.[a-z0-9_]+)+$` "Use a dot separated event name."
- URL = `https://hooks.weirlabs.ai/in/{ws}/{slug(name)}`; secret `whsec_` + 24 hex; stored masked `whsec_••••{last4}`; status active; received 0. No ledger entry.
- Show-once dialog "Endpoint created" / "Copy the signing secret now; it will not be shown again."; read-only input (aria "Signing secret") + copy (aria "Copy secret"); footer "Done".

Send test: increments received; publishes `{event}` through the gateway, source `{ kind: 'webhook', label: '{name} (test delivery)' }`; data for `pms.booking.created` = `{ reservationId: 'AA-26xxx', guestName: 'Test Guest', unit: 'Shoreditch 1.01', arrival: today+5d, nights: 3 }`, otherwise `{ test: true, sentAt }`. Toast "Test delivery accepted" / "{evt id} triggered {n} run(s)." (bad style if blocked) with action "View" → Events page + event sheet.

### 3.5 SDK tab

- Card "Install": `npm install @weir/sdk` / `npx weir login` / `npx weir pull {ws}`; text "Flows written in code and flows built on the canvas are the same versioned definition. `weir push` opens a draft for review in the builder; publishing still goes through validation and the ledger."
- Card "A flow in code" with "See it on the canvas" (→ `flow-f_maint`): TypeScript sample of `f_maint` (trigger `contract("guest.issue.report")`, retries 3, `step.agent("Classify severity", { agent: "ag_maint", decisions: ["urgent","standard","cosmetic"] })`, `step.emit("Request contractor dispatch", { name: "maintenance.dispatch.requested", ... })`, `step.waitForEvent("Await dispatch confirmation", { event: "maintenance.dispatch.confirmed", match: "correlationId", timeout: "30m" })`).

---

## 4. Settings (`/settings/[tab]`)

Sidebar group "Platform", item "Settings". Header: "Settings" / "Organisation-wide settings for {org}. Each organisation is an isolated tenant."
Tabs: "General" · "Workspaces" · "Members" · "Model providers" · "Billing and usage" · "Data and privacy".

Seed org: `nqg` "Northquay Group", plan Enterprise, region "UK (London)", slug `nqg`, created 210 d ago.

### 4.1 General

Card (max 760 px) "Organisation" / "Tenant-wide settings for {org}".
- "Name" (text).
- "URL" read-only mono "weirlabs.ai/{slug}", hint "Contact support to change."
- "Data region" read-only, hint "Fixed at creation; all workspaces, keys and ledgers stay here."
- "Time zone" select: Europe/London (default), Europe/Copenhagen, Europe/Berlin, America/New_York, UTC.
- "Single sign-on" select: Microsoft Entra ID (SAML) (default), Google Workspace, Okta (SAML), Not configured.
- Checkbox "Require two-factor authentication for all members" (default on).
- Button "Save". Name < 2 → toast "Organisation name is required". Success → toast "Organisation saved"; chrome re-renders. No ledger entry.

### 4.2 Workspaces

Intro: "Workspaces isolate agents, flows, events and ledgers inside the organisation, for example one per brand." + "New workspace" (plus).
3-col card grid per workspace: initials logo, name, description, badge "Current" (success) if current; body "{n} agent(s) · {n} flow(s) · {n} event(s)"; footer "Switch to" (outline sm) if not current → toast "Switched workspace" / {name}.

Seed workspaces: `arvel` Arvel Apartments "Serviced apartments, London"; `ndk` Nordly Apartments "Serviced apartments, Copenhagen"; `ngn` Northquay Global Network "Global relocation services".

New workspace dialog "New workspace": "Name" placeholder "e.g. Staging"; "Description"; checkbox (default checked) "Copy guardrail policies from {current ws}"; footer "Cancel" / "Create". Name < 2 → toast "Name the workspace". Description default "New workspace". Unchecked → default policies. Switches to the new workspace; toast "Workspace created" / {name}. No ledger entry.

Default/seed policy values (all seed workspaces): maxHops 8, maxAgents 4, runTokens 60000, idemWindow 60, loopDetect true, redactPii true, approvalTier high, rateLimit 600, retention (payload days) 400, piiFields "guestName, email, phone"; ledger retention 6 years, transcripts 90 days, legal hold off (UI defaults); last changed by Morgan West 6 d ago.

### 4.3 Members

Intro: "Roles: Owner and Admin manage everything; Builders create agents, contracts and flows; Approvers decide approvals; Viewers read only." + "Invite" (plus).

Table:

| Column | Content |
|---|---|
| Member | initials avatar, name (+ badge "You" for current user), sub-line email + " · {note}" |
| Role | Owner: static badge "Owner"; others: inline select Admin/Builder/Approver/Viewer (aria "Role for {name}") — change applies immediately |
| 2FA (hide-sm) | check icon, or "Off" (danger text) |
| Last active (hide-sm) | relative time or "–" |
| Status | badge "Active" or "Invited" |
| Actions (sr) | ellipsis menu (aria "Actions for {name}"), not for Owner |

Seed members (org nqg):

| id | Name | Email | Role | Status | Last active | 2FA | Note |
|---|---|---|---|---|---|---|---|
| u1 | Morgan West | morgan.west@nqg.example | Owner | active | 1 min ago | on | |
| u2 | Priya Shah | priya.shah@nqg.example | Admin | active | 2 h ago | on | |
| u3 | Tom Hughes | tom.hughes@nqg.example | Approver | active | 9 min ago | on | Duty manager, Arvel |
| u4 | Sam Okafor | sam.okafor@nqg.example | Approver | active | 40 min ago | on | Finance |
| u5 | Lena Madsen | lena.madsen@nqg.example | Builder | active | 3 d ago | off | |
| u6 | Daniel Brooks | daniel.brooks@nqg.example | Viewer | invited | – | off | |

Role change: ledger `member.role`, subject `{ kind: 'member', id: email }`, summary "{member} role {old} → {new} by {name}"; toast "Role updated" / "{member} is now {role}."

Row menu:
- Invited: "Resend invite" (mail) → toast "Invite resent" / {email}.
- Active: "Reset two-factor" (lock) → confirm "Reset 2FA for {name}?" / "They must set up an authenticator at next sign-in." / "Reset" (not danger) → toast "Two-factor reset" / {name}. No ledger entry.
- Separator, then "Remove from organisation" (trash, danger) → confirm (danger) "Remove {name}?" / "They lose access immediately. Their past actions stay on the ledger." / "Remove" → ledger `member.removed`, summary "{member} removed by {name}"; toast "Member removed" / {name}.

Invite dialog "Invite members": "Email addresses" textarea (3 rows) placeholder "name@company.com, other@company.com" (split on whitespace/commas); "Role" select Builder (default), Approver, Viewer, Admin; footer "Cancel" / "Send invites". Errors inline: none → "Add at least one email."; invalid → "Check {list}". Existing members skipped. Each invite: ledger `member.invited`, subject `{ kind: 'member', id: email }`, summary "{email} invited as {role} by {name}", payload `{ role }`. Toast "{n} invite(s) sent" / "They will receive an email to join." or "{dups} already a member." Placeholder display name derived from email local part.

### 4.4 Model providers

Intro: "Bring your own keys. Agents choose a provider and model individually; contracts are translated to each provider’s tool format by adapters."
3-col card grid per provider: cpu avatar, name, models comma list, status badge; body (connected) kv Key = key hint (mono), Routing = region, Used by = agent names in org or "No agents"; (not connected) "Not connected. Agents cannot select its models."; footer connected: "Disconnect" (ghost sm) + "Rotate key" (outline sm); not connected: "Connect" (primary sm).

Seed providers:

| id | Name | Models | Status | Key hint | Routing |
|---|---|---|---|---|---|
| anthropic | Anthropic | claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5 | connected | sk-ant-…4f2c | EU data processing |
| openai | OpenAI | gpt-5, gpt-5-mini | connected | sk-proj-…9a1b | EU data residency |
| google | Google Gemini | gemini-2.5-pro, gemini-2.5-flash | connected | AIza…77Qe | europe-west2 |
| mistral | Mistral | mistral-large, mistral-small | disconnected | | |
| azure | Azure OpenAI | gpt-5 (deployment) | disconnected | | |

Connect/Rotate dialog: title "Connect {provider}" or "Rotate key for {provider}"; desc "The key is encrypted with your tenant key and never shown again."; "API key" (password, mono) placeholder "Paste key"; "Data routing" select: EU data processing · UK only · Provider default; footer "Cancel" / "Test and save". Key < 12 chars → inline "That key looks too short." Then "Testing a minimal request…" (spinner) → saves key hint `{first 6}…{last 4}`, routing; ledger `provider.connected`, subject `{ kind: 'provider', id }`, summary "{provider} key set by {name}", payload `{ region }`; toast "{provider} connected" / "Models are now available to agents."

Disconnect confirm (danger): "Disconnect {provider}?" / if used: "**{n} agent(s) use it:** {names}. Their steps will fail validation and turns will stop until you move them to another provider." else "No agents use it." / "Disconnect". Effect: status disconnected, key hint cleared, ledger `provider.disconnected` "{provider} disconnected by {name}", all org agents using it set to paused (no per-agent ledger entry). Toast "{provider} disconnected" / "{n} agent(s) paused."

Fallback card (max 560 px): "Fallback when a provider is unavailable" select: "No fallback: retry, then fail the step" (`none`, default) + "Route to {provider}" for each connected provider; hint "The step is re-run on the fallback model and the switch is written to the ledger." Change → toast "Fallback saved" / "Steps retry then fail." or "Routed to {provider} on outage."

### 4.5 Billing and usage

Left card "Usage this month" / "Resets on the 1st. Model tokens are billed by your providers on your keys." Meters "{value} of {limit}" (warn > 70%, bad > 90%):
- Events ingested — of 500,000
- Runs — of 100,000
- Step executions — of 1,000,000
- Ledger storage (GB) — 3.2 of 50

Right column:
- Plan card "{plan} plan" / Enterprise: "Annual contract, invoiced monthly", else "14-day trial". Bullets: "Unlimited workspaces and agents" · "SSO, audit export and DSAR tooling" · "99.9% uptime SLA, UK or EU residency". Footer "Change plan" (outline sm).
- Card "Invoices": rows number (mono), date, amount (£), badge "Paid", copy-link icon (aria "Copy link to {n}", toast "Invoice link copied"; URL `https://billing.weirlabs.ai/invoices/{n}`).
  Seed: INV-2026-011 (4 d ago, £1,840.00, Paid); INV-2026-010 (34 d ago, £1,622.40, Paid); INV-2026-009 (65 d ago, £1,505.10, Paid).

Change plan dialog (wide) "Change plan": radio cards Team "£490/month" "5 workspaces, 100k runs, email support"; Business "£1,490/month" "Unlimited workspaces, 500k runs, SSO"; Enterprise "Custom" "Residency, CMK, SLA, DSAR tooling". Footer "Cancel" / "Confirm". Changes immediately; toast "Plan changed to {plan}" / "Pro-rated on the next invoice."

### 4.6 Data and privacy

Left card "Tenant isolation" (kv):
- Data region: {org region}
- Encryption: "AES-256 at rest with a per-tenant key"
- Customer-managed key: switch "Use your own KMS key"
- Model training: "Never. Prompts go to providers under your keys and their zero-retention terms."
- Code sandbox: "V8 isolates per tenant, no shared memory, network limited to stored connections"
- Event bus: "Postgres-native outbox and queue tables, partitioned per tenant; runs checkpoint each step result for memoised replay"
- Approvals: "In-platform inbox only; no decision can be taken from email or chat links"

CMK switch on → dialog "Use a customer-managed key": "Key ARN or URI" (mono) placeholder "arn:aws:kms:eu-west-2:…:key/…"; note "Weir needs encrypt and decrypt on this key. Revoking it makes your tenant data unreadable, including to us."; footer "Cancel" / "Verify and enable". Must start `arn:`, `https://` or `projects/` else toast "Enter a valid key ARN or URI". Success toast "Customer-managed key enabled" / "Re-encryption completes in the background." Switch off → toast "Using Weir-managed keys".

Right card "Agreements and requests" (list rows, label + button):
- "Data processing agreement" — "Copy link" (`https://legal.weirlabs.ai/dpa/{slug}`, toast "DPA link copied")
- "Sub-processor list" — "Copy link" (`https://legal.weirlabs.ai/subprocessors`, toast "Link copied")
- "Data subject requests" — "Open" (→ Ledger, Data subject requests tab)
- "Export all organisation data" — "Request export" → confirm "Request a full export?" / "We prepare an encrypted archive of every workspace’s agents, flows, contracts, events, runs and ledger. Owners get a download link by email within 24 hours." / "Request export" → toast "Export requested" / "Owners will be emailed when it is ready."

---

## 5. Shell menus (defined in this file)

**Org/workspace switcher menu** (width 260): header {org name}; each workspace (layers icon, check on current); "New workspace" (plus); separator; header "Organisations"; each org (building-2 icon, check on current, trailing plan name) → switches to its first workspace, toast "Switched organisation" / "{org}. Data, keys and ledgers are fully separate."; "Create organisation" (plus); separator; "Organisation settings" (settings → Settings General).
- Switching workspace clears selected approval, run/event filters, open conversation, verify result; detail routes (run, flow, agent, contract) fall back to their list page.

**Create organisation dialog**: "Create organisation" / "A new, isolated tenant with its own members, keys, billing and ledgers."; "Name"; "Data region" select UK (London) · EU (Frankfurt) · US (Virginia); footer "Cancel" / "Create". Name < 2 → toast "Name the organisation". Creates org (plan "Trial", slug from name, suffix -NN if taken), workspace "Production" ("Your first workspace") with default policies, providers all disconnected, current user as Owner (2FA on); switches; toast "Organisation created" / "Follow the checklist to get started."

**User menu** (width 240): header {email}; "Profile and security" (user); "Toggle light/dark theme" (moon); "Keyboard shortcuts" (keyboard); separator; "Sign out" (log-out). Theme persisted locally; initial theme follows OS.

**Profile and security dialog**: "Name"; "Email" read-only; kv Role {role}; Two-factor "Authenticator app" or "Off"; Passkeys "1 registered"; footer "Cancel" / "Save". Name < 2 → toast "Name is required"; toast "Profile saved".

**Keyboard shortcuts dialog** (footer "Close"):

| Keys | Action |
|---|---|
| ⌘K / Ctrl K | Search and commands |
| Esc | Close dialog, sheet or menu |
| ⌘S | Save flow draft |
| ⌘Z / ⌘⇧Z | Undo / redo on the canvas |
| ⌘D | Duplicate selected step |
| Delete | Remove selected step or connection |
| Enter | Select a focused step |

**Notifications menu** (width 380, right aligned): header "Notifications" + "Mark all read" link (only if unread) → toast "All notifications read"; up to 12 workspace notifications: "● " prefix if unread, "{title}: {desc}", icon, relative time; click marks read and navigates. Empty: "You’re all caught up."

**Not found page**: icon circle-help, "Page not found", "That address does not exist in Weir.", button "Go to overview".

---

## 6. Ledger entry types written by these pages

| Action | Type | Subject |
|---|---|---|
| Verify integrity | ledger.verified | ledger / ws |
| Export ledger view | dsar.export (sic) | ledger / ws |
| DSAR export | dsar.export | dsar / "dsar" |
| DSAR redaction | dsar.redaction | dsar / digest |
| Retention save | retention.updated | policy / ws |
| Policies save | policy.updated | policy / ws |
| Agent budget edit | agent.updated | agent / id |
| API key create / revoke | key.created / key.revoked | key / prefix |
| Member invite / role / remove | member.invited / member.role / member.removed | member / email |
| Provider connect or rotate / disconnect | provider.connected / provider.disconnected | provider / id |
| Not written in prototype | org save (name, tz, SSO, 2FA), workspace create, webhook create, reset 2FA, resend invite, fallback change, CMK toggle, plan change, org export request | |
