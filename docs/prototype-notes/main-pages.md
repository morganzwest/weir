# Prototype notes: Monitor pages (Overview, Events, Runs, Run, Approvals)

Source: `docs/prototype/js/pages-main.js` (plus helpers it calls in `core.js`, `sim.js`, `data.js`). Copy is quoted verbatim. SPEC.md wins on any conflict; see "Discrepancies" at the end.
Related SPEC: FR-05, FR-20..26, FR-70..84. Tasks: T1.8 (Events), T2.8 (Runs, Run), T2.9 (Causation trace), T4.2 (Approvals), T6.4 (Overview).

Sidebar group "Monitor": Overview (`layout-dashboard`), Events (`zap`), Runs (`play`), Approvals (`inbox`). Sidebar badges: Approvals = pending count (solid badge); Runs = running count (soft badge). (Rendered by `core.js`.)

---

## 0. Shared vocabulary

### Status badges (`STATUS` map, icon + word, never colour alone)
| key | style | icon | label |
|---|---|---|---|
| running | info | loader-circle (spin) | Running |
| queued | secondary | clock | Queued |
| waiting | warning | hourglass | Waiting |
| completed | success | circle-check | Completed |
| failed | danger | circle-x | Failed |
| rejected | danger | ban | Rejected |
| cancelled | secondary | ban | Cancelled |
| accepted | success | check | Accepted |
| blocked | danger | shield-alert | Blocked |
| pending | warning | hourglass | Pending |
| approved | success | circle-check | Approved |
| retrying | warning | refresh-cw (spin) | Retrying |
| skipped | secondary | corner-down-right | Skipped |
| expired | secondary | clock | Expired |

Withdrawn approval (prototype status `expired`) renders as the `cancelled` style with label "Withdrawn".

Risk badge: `low` success, `medium` warning, `high` danger; label "Low risk" / "Medium risk" / "High risk".

### Source label (`sourceHtml`)
| kind | icon | default label |
|---|---|---|
| agent | bot (agent-blue avatar) | agent name |
| flow | workflow | Flow |
| webhook | webhook | Webhook |
| schedule | calendar-clock | Schedule |
| human | user | Person |
| api | code | HTTP API |
| channel | message-square | Channel |
| mcp | plug | MCP |
`source.label` overrides the default label.

### Formats
- `fmtTime` `HH:mm:ss` (tables). `fmtDT` `"5 Dec 2026, 14:03:22"` (en-GB date `d MMM yyyy`, comma, time).
- `fmtAgo`: `just now` (<5 s), `12s ago`, `4m ago`, `2h ago`, `3d ago`.
- `fmtDur`: `–` (null), `640ms`, `4.2s`, `3m 12s`.
- Money: `gbp` `£1,234.56`; `gbp4` `£0.0123` (run/step cost). Numbers `en-GB`.
- `plural(n, 'run')` → `1 run` / `3 runs`.
- Missing value in tables: `–`.

### Node type labels (used in run timeline)
trigger "Trigger"; record "Record action"; http "HTTP request"; message "Send message"; code "Code (TypeScript)"; agent "Agent step"; knowledge "Knowledge lookup"; condition "Condition"; delay "Delay"; wait "Await event"; approval "Human approval"; emit "Emit event". Category colours: trigger, action, code, agent (knowledge is `agent` cat), control (condition/delay/wait), human (approval), emit.

### Keyboard
No page-specific shortcuts in this file. Global (core.js): Cmd/Ctrl+K command palette; Escape closes menu > command palette > dialog > sheet (in that order). Table rows and list cards are buttons/clickable rows.

---

## 1. Overview (`#overview`, FR-05, T6.4)

Page head: title "Overview"; description "Live view of {workspace name}: what is coming in, what is running and what needs a person."
Actions: [outline] "Send test event" (icon send, opens Send event dialog) · [primary link] "Open flows" (icon workflow, → Flows).

If the workspace has **no flows and no agents** → onboarding (see 1.7) replaces the page.

Layout: row of 4 KPI cards; grid row 1 = Event throughput (wide) + Needs a person; grid row 2 = Recent runs (wide) + column (Agent activity, Guardrail interventions). Every region is live.

### 1.1 KPI cards (each card is a link)
| Label (icon) | Value | Sub-line | Links to |
|---|---|---|---|
| Events, last 15 min (zap) | count of ws events with ts in last 15 min | `+12% vs previous 15 min · 3.4/min` (delta vs the 15 min before; green "up" if ≥0, red "down" if <0; `+`prefix if ≥0; 0% if previous window empty; rate = count/15, 1 dp) | Events |
| Active runs (play) | runs with status running or waiting | `{n} waiting on a person or event` | Runs |
| Success rate, 1 hour (circle-check) | `ok / finished × 100`, 1 dp + `%`; `–` if none | `{failed} failed of {finished} finished` | Runs |
| Agent spend today (pound-sterling) | `£` sum of agent spend across ws agents | `{pct}% of {£budget} combined budget · {n} approvals pending, oldest {ago}` (", oldest …" omitted when none) | Agents |

Success rate definition (prototype): finished = runs with `endedAt` in last hour and **not test**; ok = status `completed` **or `rejected`**; failed = finished − ok (so `failed` and `cancelled` count as failures).
Spend (prototype `agentSpend`): rolling last 24 h of agent turn costs + agent step costs. Budget = sum of agents' `dailyBudget`.

### 1.2 Event throughput card
Title "Event throughput"; description "Events per minute entering the gateway, last 60 minutes". Legend: "Accepted" (agent-blue dot), "Blocked" (destructive dot).
Chart: 60 one-minute buckets. Accepted = area + line (agent blue, area opacity .12, stroke 2) with a dot on the latest bucket; Blocked = thin red bars (4 px) per bucket. Y axis: gridlines at 0, ½, max (max = ceil(max(4, peak)/4)×4). X ticks: `-60m`, `-45m`, `-30m`, `-15m`, `now` (only alternate ticks when width ≤ 520 px). `aria-label` "Events per minute over the last hour". Redraws on resize and on every live tick.

### 1.3 Needs a person card
Title "Needs a person"; description "Runs paused at a human approval step"; header action [ghost sm] "View all" → Approvals.
Up to 4 pending approvals, oldest first. Each row: warning avatar (user-check), title (bold, truncated), sub-line `{guestName or clientId} · {flowName} · {ago}`, [outline xs] "Review" → Approvals with that item selected on the Pending tab.
Empty: (circle-check) "Nothing waiting. Approvals appear here when a flow needs sign-off."

### 1.4 Recent runs card
Title "Recent runs"; description "Durable executions across all flows"; action "View all" → Runs.
Last 8 runs, newest first (test runs included). Columns: **Flow** (name bold + run ID mono below) · **Status** (badge) · **Triggered by** (event name as code; hidden on small) · **Duration** (num; live for active runs) · **Started** (relative; hidden on small). Row click → run page.
Empty: icon play, "No runs yet", "Runs appear when an event triggers a published flow."

### 1.5 Agent activity card
Title "Agent activity"; description "Turns and steps in the last hour, with spend today".
One horizontal bar per ws agent: agent name (link → agent page), bar width relative to max; tooltip "{turns} conversation turns, {steps} flow steps"; right label `{n} · £x.xx` (n = turns + agent steps in last hour; spend today).
Empty: "No agents in this workspace."

### 1.6 Guardrail interventions card
Title "Guardrail interventions"; description "Events the gateway refused"; action [ghost sm] "Policies" → Guardrails.
Last 4 blocked events, newest first. Each row (button → opens event sheet): danger avatar (shield-alert), event name (code), reason (muted), relative time.
Empty: "No interventions in this workspace."

### 1.7 Onboarding (empty workspace, FR-05)
Page head: "Welcome to {workspace name}"; description "This workspace is empty. Work through the checklist to get your first agent triggering an auditable process."; action [outline] "Explore the sample workspace" (icon layers; switches to the sample workspace).
Card "Get started"; description "{done} of 6 complete"; progress bar (200 px).
| # | Title | Description | Done when | "Start" goes to |
|---|---|---|---|---|
| 1 | Connect a model provider | Bring your own key for Anthropic, OpenAI, Google or Mistral. | any org provider `connected` | Settings › Model providers tab |
| 2 | Create your first agent | Give it a purpose, a model, knowledge and the contracts it may call. | ws has ≥1 agent | opens New agent |
| 3 | Publish a contract | A typed, versioned process that agents and systems are allowed to trigger. | ws has ≥1 contract | opens New contract |
| 4 | Build and publish a flow | Drag steps onto the canvas, or write it with the TypeScript SDK. | ws has an `active` flow | opens New flow |
| 5 | Send your first event | Use the console, the HTTP API or MCP to send an event. | ws has ≥1 event | opens Send event dialog |
| 6 | Invite your team | Builders, approvers and viewers each get the right access. | org has >1 member | Settings › Members tab |
Done items: check icon, struck-through muted title, no button. Not done: circle icon + [outline sm] "Start".

---

## 2. Send event dialog (FR-20, FR-21, T1.8)

Opened from: Overview "Send test event", Events "Send event", empty states, onboarding step 5. Wide dialog.
Title "Send an event"; description "Publish an event through the gateway as you. It is validated, permission-checked and recorded on the ledger like any other."

Fields (2-column grid, then full width):
- **Event name** (mono input with datalist; default = first known name or `custom.event`). Datalist = active contract names ∪ trigger names of non-contract flows ∪ `guest.message.received`. Live hint under field:
  - contract match: "Contract v{version}, {risk} risk. Triggers {flow names, comma-separated | no flows}."
  - non-contract flow match: "Triggers {flow names}."
  - none: "No contract or flow listens to this event yet."
- **Send as** (select): `{user name} (console)` · `HTTP API key: Guest chat widget` · `Agent: {name}` per ws agent. Hint "Sending as an agent tests its contract permissions."
- **Payload (JSON)** textarea (code, 10 rows) with [ghost xs] "Insert sample" (wand-sparkles) at label right. Prefilled with sample for the default name.
- **Idempotency key** "(optional)", mono, placeholder "e.g. AA-24811:early".
Footer: [outline] "Cancel" · [primary submit] "Send event" (icon send).

Validation (inline `err` under payload):
- name fails `^[a-z0-9_]+(\.[a-z0-9_]+)+$` → "Event names are lower case, dot separated, e.g. guest.issue.report"
- invalid JSON → "Payload is not valid JSON: {parser error}" and `aria-invalid` on textarea.

Source recorded: human `{kind:'human', id, label: user name}`; api `{kind:'api', label:'API key cdt_live_8f2a'}`; agent `{kind:'agent', id}`. `meta.manual = true`.

Result toasts:
- accepted: "Event accepted" / "{evt id} triggered {n run(s)}." action "View" → Events + open sheet.
- blocked: "Gateway blocked the event" / {reason} (error tone) action "Details" → Events + open sheet.

Sample payloads ("Insert sample", by name; first guest = Amelia Hart, AA-24811, Shoreditch 4.12):
| name | payload |
|---|---|
| guest.checkin.early_request | `{reservationId:"AA-24811", guestName:"Amelia Hart", requestedTime:"12:30", reason:"Arriving on an early train", conversationId:"conv_console_1"}` |
| guest.issue.report | `{reservationId, unit:"Shoreditch 4.12", category:"heating", description:"Radiator in the lounge is cold", conversationId}` |
| billing.refund.request | `{reservationId, amount:160, currency:"GBP", reason:"Left one night early", conversationId}` |
| guest.message.received | `{conversationId, channel:"Web chat", guestName, reservationId, unit, message:"Hi, can we check in early at 12:30?"}` |
| pms.booking.created | `{reservationId:"AA-25901", guestName, unit, arrival:<date +7 days, "d MMM yyyy">, nights:4, channel:"Direct"}` |
| anything else | `{example:true}` |

---

## 3. Gateway behaviour as shown (sim.js `publish`)

Checks recorded on the event (`checks[]` of `{k, ok, d}`), in prototype order:
| k | ok | d (detail copy) |
|---|---|---|
| Schema | contract active: valid? | pass "Valid against {contract} v{n}"; fail = errors joined by "; " (e.g. "{field} is required", "{field} must be a number", "{field} must be a string", "{field} must be one of a, b", "requestedTime must be HH:MM", "Payload must be a JSON object"). No contract: "Internal event from a published flow" (flow source) or "Typed event, no contract attached". |
| Permission | agent: granted? others: true | agent no contract: fail "Agents can only publish through contracts"; not granted: fail "{agent} is not granted {contract}"; granted: "{agent} is granted {contract}". Non-agent: flow "Published flow, workspace scope"; webhook "Signed webhook, HMAC verified"; api "API key with events:write"; schedule "Platform scheduler"; human "Console user with contracts:call"; channel "Signed channel webhook"; mcp "MCP client token"; other "Trusted source". |
| Budget (agent sources only) | spent < dailyBudget | "£x.xx of £y.yy daily budget used" |
| Risk tier | always true | "{Risk} · approval: {contract approval text}" or "Not a contract" |
| Hop limit | `!loopDetect || hop ≤ maxHops` | "{hop} of {max}" + " (loop detection off)" when off |
| Idempotency | dup? | explicit key: "Duplicate of {evt id}" / "New key within {window} min window"; no key: "Keyed by event id" |

Block reasons (event `reason`, first failure wins; prototype evaluates all checks):
- "Schema validation failed: {first error}"
- "Agent tried to publish an event that is not a contract"
- "Permission denied: {agent} is not granted {contract}"
- "Daily budget reached for {agent}"
- "Hop limit exceeded ({hop} of {max}): possible loop between flows or agents"
- "Duplicate: same idempotency key as {evt id} within {window} minutes"

On publish: ledger `event.received` summary "{name} accepted from {actor label}" or `event.blocked` "{name} blocked: {reason}"; payload `{name, data, hop, checks:["Schema: pass", …]}`. Blocked → notification "Guardrail blocked an event" / "{name}: {reason}" (link Events). Accepted → start runs for active flows (contract trigger by contract id; other triggers by name), queue turns for active subscribed agents, resume waiting runs with matching `waitFor.event` and correlation.

---

## 4. Events page (`#events`, FR-26, T1.8, T2.9)

Page head: "Events"; description "Everything that reaches the bus, after the gateway’s schema, permission, hop and idempotency checks. Select an event for its payload, checks and full causation chain."
Actions: [outline] "Pause stream" (pause icon) ⇄ "Resume stream" (play icon), `aria-pressed`; [primary] "Send event" (send).

Toolbar (left → right):
- Search input (max 340 px), placeholder "Search name, ID, correlation or payload", aria "Search events". Matches lower-cased `id + name + correlationId + JSON(data) + reason`.
- Source select (aria "Source"): All sources (`all`) · Agents (`agent`) · Flows (`flow`) · Webhooks and channels (`inbound` = webhook|channel) · Schedules (`schedule`) · People and API (`people` = human|api|mcp).
- Event name select (aria "Event name", max 260 px): "All event names" + distinct names in ws, sorted.
- Status tabs with counts (counts are of all ws events, unfiltered): All · Accepted · Blocked.
- [ghost sm] "Clear filters" (x icon), only when any filter is set.

Paused banner (info alert, pause icon): title "Stream paused at {HH:mm:ss}"; text "{n new event(s)} arrived since. Events are still processed; only this view is frozen."; [outline sm] "Show {n}" (resumes). While paused the list shows only events with ts ≤ pause time; banner count updates live.

Table (newest first, page size 100): **Time** (`HH:mm:ss`, mono) · **Event** (code name; + outline badge "test" if test; + "replay" if `meta.replayOf`) · **Source** (source label) · **Correlation** (mono, hidden sm) · **Hop** (num, hidden sm) · **Triggered** (hidden sm: "{n run(s)}", else agent badge "agent" (bot icon) if a ws agent subscribes to the name, else `–`) · **Status** (badge).
New rows since last render flash once; the row whose sheet is open is highlighted (`sel`). Row click → event sheet.
Footer: if more: [outline] "Load {min(100, remaining)} more of {remaining}"; else small centred "{n event(s)}".
Empty (no events at all): icon zap, "No events yet", "Events arrive from agents, webhooks, schedules and the API. Send one to see the gateway at work.", [primary] "Send event".
Empty (filters): icon search, "No matching events", "Try a different search or clear the filters.", [outline] "Clear filters".
Changing search/source/name resets page size to 100.

### 4.1 Event sheet (side sheet)
Title: event name (code, 16 px). Sub: status badge · event ID (mono) · `fmtDT(ts)`.
Actions: [outline sm] "Replay" (rotate-ccw) · "Copy ID" (copy; toast "Event ID copied") · "Ledger" (book-lock; → Ledger page with search = correlation ID, Entries tab).
Tabs (underline tabs): Overview · Payload · Causation trace. Selected tab persists between events.
If ID not found: toast "Event not found" / "It may have aged out of the demo’s retention window." (error).

**Overview tab**
- If blocked: danger alert (shield-alert) "Blocked by the gateway" + reason.
- Key/value list: Source (source label) · Contract (link "{name} v{version}" → contract, or "None") · Correlation (mono, click to copy) · Caused by (link to parent event ID + parent name code, or "Origin of the chain") · Hop "{hop} of {maxHops}" · Idempotency (key or "event id").
- "Gateway checks" table: icon (circle-check green / circle-x red), check name (110 px, bold), detail (muted).
- "What it triggered": run rows (workflow avatar, flow name link → run, "{run id} · v{version}", status badge) and agent turn rows (bot avatar, agent name link, then "answered from knowledge" / "called {contract}" / "was blocked calling {contract}", quoted reply truncated to 120 chars + "…").
  Empty copy: blocked → "Nothing: blocked events never reach flows or agents."; subscribed agent but no turn yet → "An agent turn is being prepared…"; else "No published flow or agent listens to this event."

**Payload tab**: "{n} bytes" (length of JSON) + [ghost xs] "Copy" (toast "Payload copied"); pretty JSON with syntax colouring.

**Causation trace tab**: see §4.3.

### 4.2 Replay event (FR-25)
Confirm dialog: title "Replay this event?"; description "A copy of {name} goes through the gateway again with a new ID and the same correlation. Idempotency is bypassed for replays; every check is re-run and recorded."; confirm button "Replay event".
New event: same ws, name, deep-copied data, same correlation, causation, hop; `meta.replayOf = original id`, `meta.intent` copied; no idempotency key. Source: original agent source if it was an agent, else `{kind:'human', label:'{user} (replay)'}`.
Closes sheet; toast accepted "Replayed" / "{id} triggered {n run(s)}." or blocked "Replay blocked" / {reason}; action "Open" → new event sheet.

### 4.3 Causation trace (T2.9) — shared by event sheet and run page
Intro: "Every event, agent turn and run sharing correlation {corr}, nested by cause." Empty: "No events in this chain."
Tree algorithm:
- Nodes = all events with the correlation. Roots = events with no causation (or causation outside the set) that are not `meta.fromRun` / `meta.viaTurn` children.
- Event row: indent 22 px per depth, corner-down-right glyph when nested, avatar zap (or shield-alert danger when blocked), event name as mono link (bold when it is the highlighted event), "{HH:mm:ss} · {actor label}", Blocked badge when blocked.
- Under an event: its agent turns (depth+1: bot avatar, agent link, "answered from knowledge" / "called a contract" / "blocked by gateway"), then events with `meta.viaTurn = turn.id` at depth+2.
- Then its runs (depth+1: workflow avatar, flow name link → run, status badge), then events with `meta.fromRun = run.id` at depth+2.
- Each event rendered once; any unvisited events appended at depth 0.

---

## 5. Runs page (`#runs`, FR-74, T2.8)

Page head: "Runs"; description "Durable executions. Each step is checkpointed, so a run survives restarts, waits for people or events, and resumes from where it stopped." No header actions.
Toolbar: status tabs with counts · Flow select (aria "Flow"; "All flows" + ws flows) · search (max 300 px) placeholder "Run ID, correlation or guest", aria "Search runs" (matches `id + correlationId + JSON(trigger data)`) · checkbox "Include test runs" (default off).
Tabs (counts respect the test toggle): All · Running · Waiting · Completed · Failed (Failed = failed + rejected + cancelled).
Table (newest first, page 60): **Run** (mono ID + outline badge "test") · **Flow** (name bold, max 240 px; sub "v{version} · {guestName | clientId | event name}") · **Status** · **Current or last step** (hidden sm: last step name, or "Starting"; + "({step count})") · **Duration** (live if active) · **Agent cost** (hidden sm; `£0.0000` or `–`) · **Started** (hidden sm; `HH:mm:ss`). Row → run page.
More: [outline] "Load more ({remaining} remaining)".
Empty: icon play; if ws has runs "No runs match" / "Change the filters to see more runs."; else "No runs yet" / "Publish a flow and send an event that triggers it."

---

## 6. Run page (`#run-{id}`, FR-70..78, T2.8)

Breadcrumbs: Runs › {run id}. Tab title "Run {id}".
Not found: icon play, "Run not found", "It may belong to another workspace or have aged out of the demo retention window.", [primary] "Back to runs". If run belongs to another ws, prototype silently switches workspace.

### 6.1 Header
- H1 flow name, status badge, outline badge "v{flowVersion}" (git-commit-horizontal; `draft` for test runs), "Test run" badge, "Replay of {run id}" badge, "Resumed {n}×" badge.
- Meta line: run ID (mono) · "Started {fmtDT}" · "Trigger {event name}" (link opens event sheet) · "Correlation {id}" (click to copy).
- Actions:
  - active (running|waiting): [outline] "Cancel run" (ban)
  - failed: [primary] "Retry from failed step" (rotate-ccw)
  - not active and flow exists: [outline] "Replay on v{current flow version}" (repeat)
  - always if flow exists: [ghost] "Open flow" (workflow)
- Alerts:
  - waiting on approval (warn, user-check): "Waiting for a person: {approval title}" / "Paused for {duration}. SLA {sla}. The run holds no compute while it waits." [outline sm] "Review now" → Approvals.
  - waiting on event (info, hourglass): "Awaiting {event}" / "Resumes when an event with correlation {corr} arrives. Times out in {s}s (compressed from {timeout or '30 min'} in this demo)."
  - failed (bad, circle-x): "Run failed" / "{error}. Retrying resumes from the failed step; completed steps are memoised and not run again."
- KPI row (4): Duration (timer) · Steps "{completed} completed of {total}" (list-checks) · Agent tokens "{tokens} in {n call(s)}" (cpu) · Agent cost `£0.0000` (pound-sterling).

### 6.2 Body layout
Two columns (1fr : 1.15fr): left card "Steps" ("Checkpointed in order. Select a step for its input, output and reasoning."); right sticky step-detail card. Below, two cards: "Causation trace" ("Everything in this correlation chain") and "Ledger entries" ("Append-only records written by this run", action [ghost sm] "Open ledger" → Ledger filtered by correlation).

### 6.3 Step timeline
One button per step (selected default = last step). Dot style/icon by status: completed ok/check; running run/loader (spin); retrying wait/refresh-cw (spin); waiting wait/hourglass; failed bad/x.
Card: node-type icon tile + step name; right: duration or status word. Meta line: type label · warning badge "{n} attempts" (if >1) · secondary badge "memoised on resume" · "checkpointed" (if completed) · agent badge (bot, agent name) · decision as code. Mini Gantt bar: left = offset from run start, width = duration / run span (min 1%).
After steps: if running and last step completed: faded row (clock) "Next: {node name}". If finished: row with flag (completed) or ban icon: "Run completed at {HH:mm:ss}" or "Run {status} at {HH:mm:ss}".

### 6.4 Step detail
Header: "{type label} · {step id}", H3 step name, status badge; meta "Started {HH:mm:ss}" · "Took {dur}" or "In progress" · "Attempt {n}".
Tabs: Agent reasoning (only agent steps; default for them) · Input · Output (default otherwise) · Logs.
- Agent reasoning: Agent (link) · Model "{provider name} · {model} · temperature {t}" · Instruction · Decision (code, or "Thinking…") · Reason · Text (quoted, if any) · Usage "{in} in · {out} out · £0.0000". Then "Knowledge retrieved": rows with score badge (mono), chunk title, chunk text.
- Input: JSON. Output: JSON, or "Waiting. Output is recorded when the step resumes." (waiting) / "No output yet.".
- Logs: mono lines "{HH:mm:ss} {message}", error lines red.
- Empty run: "The first step is starting…". Detail pane is not re-rendered while it has focus.

Log messages the engine writes (sim): "Step started"; "Attempt {n} started"; "Attempt {n} failed: {err}"; "Retrying in {s}s (backoff)"; "Completed, checkpoint saved"; "Waiting for {event} with correlation {corr}"; "Waiting for {role or 'approver'} in the approvals inbox"; "Matched {event} ({id}) on correlation"; "Approved by {name}" / "Rejected by {name}"; "Test run: event not published (dry run)"; "Gateway blocked the event: {reason}"; "Manual retry by {name}; earlier steps memoised"; "Cancelled by {name}"; "Durable sleep scheduled (compressed to 8s in this demo)".

### 6.5 Ledger entries card
Last 12 entries whose subject is the run, any of its steps, or its approvals; newest first. Row: outline badge "#{seq}", summary, hash line "{hash} ← {prevHash}" (truncated), `HH:mm:ss`. Empty: "No entries yet."

### 6.6 Actions
**Cancel run** — confirm (danger): title "Cancel this run?"; "The run stops at its current step. Completed steps are not rolled back, and any pending approval is withdrawn."; button "Cancel run". Effects: pending approval → withdrawn (status `expired`, by = user, comment "Run cancelled"); current non-completed step → failed + log "Cancelled by {user}"; clears wait; run → `cancelled`, error "Cancelled by {user}"; ledger `run.cancelled`. Toast "Run cancelled" / {run id}.
**Retry from failed step** (no confirm) — completed steps flagged `memoised`; failed step → `retrying` with log; cursor = failed node; run → running; `resumes++`; ledger `run.resumed` "{flow} resumed from {step} by {user}" payload `{step, memoised:n}`. Toast "Resuming from the failed step" / "{n completed step(s)} memoised and skipped."
**Replay on v{n}** — if trigger event missing: toast "Cannot replay" / "The trigger event has aged out of retention." Else confirm: title "Replay on v{n}?"; "Starts a new run of {flow} with the same trigger payload, pinned to the current published version (v{n}). Side effects such as messages and refunds will happen again."; button "Start replay". New run with same trigger event, `replayOf`; navigate to it; toast "Replay started" / {new run id}.

Ledger summaries written by runs: `run.started` "{flow} v{n} started by {event}"; `step.completed` "{step} completed" / "{step} received {event}"; `agent.decision` "{agent} decided {decision} in {step}"; `step.retry` "{step} attempt {n} failed, retrying"; `step.failed` "{step} failed after {n} attempts: {err}"; `run.{status}` "{flow} {status}[: err] in {dur}"; `approval.requested` "{title} requested ({flow})". Failed run → notification "Run failed: {flow}".

---

## 7. Approvals page (`#approvals`, FR-80..84, T4.2)

Page head: "Approvals"; description "Runs pause here when a step needs a person. Your decision is recorded on the ledger and the run resumes immediately." No actions.
Layout: split view — left list pane with tabs, right detail.
Tabs with counts: Pending · Decided (Decided = every non-pending status).
List (max 80): Pending sorted oldest first; Decided sorted by decided time, newest first. First item auto-selected. Card: title (bold) + right badge (Pending: risk badge; Decided: decision badge, withdrawn → "Withdrawn"); line 2 `{guestName|clientId} · {reservationId|city} · {flowName}`; line 3 pending "Waiting {duration} · SLA {sla}", decided "{by} · {ago}".
Empty: Pending (circle-check) "All clear" / "No runs are waiting for a person."; Decided (inbox) "Nothing decided yet" / "Decisions you and your team make appear here."
No selection: (inbox) "Select an approval" / "Choose an item on the left to see the context and the agent’s recommendation."

Detail card:
- Badges: risk; decided → decision badge; pending and past SLA → danger badge "Past SLA" (SLA parsed as "N hour(s)" or "N min").
- H2 title; sub "{step name} in {flow link} · run {run id link}".
- Recommendation (info alert, bot): "{agent} recommends {decision}" + reason.
- Context key/values (only present ones): Guest · Reservation · Apartment · Requested time · Amount ("{currency or GBP} 160.00") · Client · City · Budget ("£2,800 per month") · Guest said (reason or description). Then Requested by (agent source label, or "System") · Waiting since "{fmtDT} (SLA {sla})".
- Two outcome boxes: "If approved" (circle-check) / "If rejected" (circle-x) showing the name of the node connected to that port in the run snapshot, or fallback "Run completes" / "Run ends as rejected".
- Pending: textarea "Comment (recorded on the ledger)", placeholder "Optional for approval, required to reject". Footer: [outline] "Reject" (x) · [primary] "Approve" (check).
- Decided: separator then Decision (badge) · By · When (fmtDT) · Comment (or `–`).

Decide:
- Reject with empty comment → shows "Add a reason so the guest reply and audit trail explain the decision.", `aria-invalid`, focus textarea.
- Already decided → toast "Already decided" / "Someone else decided this a moment ago." (error), re-render.
- Success → toast "Approved" or "Rejected" / "{flow} resumed. Decision recorded on the ledger." action "View run". Selection moves to the oldest remaining pending item.
- Engine: ledger `approval.granted|approval.rejected` "{title} {decision} by {name}[: “comment”]"; step completes with output `{decision, by, comment}`; run follows `approved`/`rejected` port; no `rejected` edge → run ends `rejected` (no `approved` edge → `completed`).
- Approval created by engine: title = node `title` or name; role, SLA from node; risk = trigger contract risk else `medium`; requestedBy = first agent-sourced event in the correlation; recommendation = latest agent step output in the run; context = trigger data. Notification "Approval needed" / "{title} · {flow}".
Live: list keeps scroll position; detail not re-rendered while focus is inside it (so a typed comment survives).

---

## 8. Seed data referenced by these pages

Org `nqg` "Northquay Group". Workspaces: `arvel` Arvel Apartments (London, the sample workspace), `ndk` Nordly Apartments (Copenhagen), `ngn` Northquay Global Network (relocation). Current user `u1` Morgan West (Owner).
Policies (all ws): maxHops 8, maxAgents 4, runTokens 60000, idemWindow 60, loopDetect on, redactPii on, approvalTier high, rateLimit 600.
Agents: `ag_guest` Guest Experience, `ag_ops` Operations Policy, `ag_maint` Maintenance Coordinator, `ag_rev` Revenue and Billing (arvel); `ag_dk` Guest Experience DK, `ag_report` Operations Reporter (ndk); `ag_source` Supplier Sourcing (ngn).
Contracts: `c_checkin` guest.checkin.early_request, `c_issue` guest.issue.report, `c_refund` billing.refund.request, `c_amend` booking.amend (arvel); `c_dk_issue` guest.issue.report (ndk); `c_quote` ngn.quote.request (ngn).
Flows: arvel `f_checkin` Early check-in request, `f_maint` Maintenance triage, `f_dispatch` Contractor dispatch, `f_reply` Guest reply, `f_refund` Refund request, `f_welcome` New booking welcome, `f_late` Late check-out request; ndk `f_dk_issue` Maintenance triage (DK), `f_digest` Daily occupancy digest; ngn `f_quote` Supplier quote.
Approval nodes: Early check-in "Duty manager sign-off" (title "Early check-in needs sign-off", role Approver, SLA "15 min"); Refund "Finance approval" ("Refund needs Finance approval", Approver, "4 hours"); Supplier quote "Account manager approval" ("Quote ready for review", Approver, "2 hours").
Wait node: "Await dispatch confirmation" waits `maintenance.dispatch.confirmed` on `correlationId`, timeout "30 min".
API key used by Send as: "Guest chat widget" (label `API key cdt_live_8f2a`).
Guests (name, reservation, unit): Amelia Hart AA-24811 Shoreditch 4.12; Jonas Weber AA-24830 Shoreditch 2.03; Sofia Russo AA-24847 Old Street 6.01; Kwame Mensah AA-24852 Old Street 3.07; Hannah Cole AA-24866 Shoreditch 5.05; Diego Alvarez AA-24871 Hoxton 1.02; Mei Lin AA-24879 Hoxton 2.11; Oliver Grant AA-24890 Old Street 7.04; Fatima Noor AA-24902 Shoreditch 3.09; Lucas Moreau AA-24915 Hoxton 4.06. NGN clients: CL-2201 Amsterdam £2,800, CL-2207 Dublin £3,200, CL-2213 Lisbon £2,100, CL-2219 Berlin £2,500, CL-2225 Copenhagen £3,600.
Seed history (demo): ~65 min of generated traffic; one `f_dispatch` run forced to fail ~30 min ago (HTTP step); one looping `guest.reply.requested` at hop 9 from "Guest reply (staging copy)" ~22 min ago (blocked by hop limit); `schedule.daily_digest` in ndk.

---

## 9. Discrepancies with SPEC / plan (summary; SPEC wins)

| Topic | Prototype | Docs | Severity |
|---|---|---|---|
| Gateway check list/order | Schema, Permission, Budget (agent only), Risk tier, Hop limit, Idempotency; all evaluated; no skipped | FR-22: Authentication, Schema, Permission, Budget, Rate limit, Hop limit, Agent chain, Idempotency; stop at first failure, rest `skipped` (ok=null) | decision |
| Derived idempotency key | Only explicit key checked; otherwise "Keyed by event id" | FR-22 "or the source's derived key" — derivation undefined | blocker |
| Console send-as API key / agent | Console user can send as API key or any agent | T1.8 lists human/api; SPEC silent on console impersonation | blocker |
| Replay source/permission | Keeps agent source; else "{user} (replay)"; same hop | FR-25 silent on source/hop; matrix has "replay runs" only | blocker |
| Withdrawn approval status | `expired` shown as "Withdrawn"; no ledger entry | FR-75 "withdraws"; approval status enum and ledger type unspecified | blocker |
| Success rate | rejected counts as success; cancelled as failure | T6.4 silent | decision |
| Spend "today" | rolling 24 h | FR-22 "spend today"; NFR-09 org time zone | decision |
| `queued` status | never produced; no tab | FR-74, FR-76 | decision |
| Run timeout | none | FR-77 | decision |
| SLA breach | client-side "Past SLA" badge only | FR-83 notify Admins, `approval.sla_breached` | decision |
| Role gating | none | §2.1 matrix, per-node role/group | decision |
| Sample workspace button | switches to `arvel` | not in SPEC | blocker |
