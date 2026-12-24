# Prototype notes: simulation engine and seed data

Source: `docs/prototype/js/sim.js`, `docs/prototype/js/data.js` (plus the run/approval/replay handlers in `pages-main.js`, `pages-gov.js` and helpers in `core.js` that call into the sim). This file records what the prototype does. SPEC.md wins on conflict; see "Discrepancies" at the end.

No screens are defined in these two files. They define the behaviour behind: Events (checks, status, reason), Runs and Run page (steps, logs, statuses), Approvals inbox, Agent activity and Playground chat, Ledger (hashing, verify), Notifications bell.

---

## 1. Gateway `publish(spec)`

Input `spec`: `{ ws, name, data, source:{kind,id?,label?}, correlationId?, causationId?, hop?=0, idem?, test?, meta? }`.

Contract lookup: `contracts.find(ws, name, status === 'active')`. A deprecated contract is treated as "no contract".

### 1.1 Checks (prototype order, all evaluated; nothing skipped)

`checks[]` items are `{ k, ok, d }`. `blocked` = first failing check's block message (later failures still evaluated and recorded with `ok:false`).

| # | `k` | When | `ok` | `d` (verbatim) | Block reason (event `reason`) |
|---|---|---|---|---|---|
| 1 | `Schema` | contract found | valid? | pass: `Valid against <name> v<version>`; fail: errors joined with `; ` | `Schema validation failed: <first error>` |
| 1 | `Schema` | no contract, source flow | true | `Internal event from a published flow` | |
| 1 | `Schema` | no contract, other source | true | `Typed event, no contract attached` | |
| 2 | `Permission` | agent, no contract | false | `Agents can only publish through contracts` | `Agent tried to publish an event that is not a contract` |
| 2 | `Permission` | agent, not granted | false | `<Agent name> is not granted <contract name>` | `Permission denied: <Agent name> is not granted <contract name>` |
| 2 | `Permission` | agent, granted | true | `<Agent name> is granted <contract name>` | |
| 2 | `Permission` | non-agent | true | by `source.kind`: flow `Published flow, workspace scope`; webhook `Signed webhook, HMAC verified`; api `API key with events:write`; schedule `Platform scheduler`; human `Console user with contracts:call`; channel `Signed channel webhook`; mcp `MCP client token`; other `Trusted source` | |
| 3 | `Budget` | agent sources only (row absent for others) | `spent < dailyBudget` | `£<spent> of £<budget> daily budget used` (2 dp, en-GB); `n/a` if agent missing | `Daily budget reached for <Agent name>` |
| 4 | `Risk tier` | always | true | contract: `<Risk capitalised> · approval: <contract.approval>` e.g. `Medium · approval: When the policy agent does not approve it free`; else `Not a contract` | never blocks |
| 5 | `Hop limit` | always | `!loopDetect \|\| hop <= maxHops` | `<hop> of <maxHops>` + ` (loop detection off)` when off | `Hop limit exceeded (<hop> of <maxHops>): possible loop between flows or agents` |
| 6 | `Idempotency` | `spec.idem` set | no dup | dup: `Duplicate of <evt id>`; new: `New key within <idemWindow> min window` | `Duplicate: same idempotency key as <evt id> within <idemWindow> minutes` |
| 6 | `Idempotency` | no key | true | `Keyed by event id` | |

Not present in prototype: Authentication, Rate limit, Agent chain limit.

Budget spend (`agentSpend`): rolling last 24 h (`now - 24h`), sum of agent turn costs + agent-step costs in runs whose `startedAt` is in window.

Duplicate detection: same ws, same `idem`, original `status === 'accepted'`, `now - original.ts < idemWindow min`.

### 1.2 Schema validation messages (`validate`)

- Non-object / array / null payload: `Payload must be a JSON object`
- Missing (undefined, null or `''`) and required: `<field> is required` (empty string counts as missing)
- `number` not number: `<field> must be a number`
- `string` not string: `<field> must be a string`
- `enum` not in options (options parsed from description `a | b | c`): `<field> must be one of a, b, c`
- Hard-coded: field named `requestedTime` and string not matching `^([01]\d|2[0-3]):[0-5]\d$`: `requestedTime must be HH:MM`
- Extra properties are not rejected. `boolean` not supported.

### 1.3 Event record

`{ id: evt_*, ws, ts, name, data, source, correlationId (given or new cor_*), causationId|null, hop, status 'accepted'|'blocked', reason|null, checks, runs: [runIds], contract: contractId|null, idem|null, test: bool, meta }`. `meta` keys seen: `intent`, `fromRun`, `viaTurn`, `replayOf`, `manual`, `playground`, `conv`.

### 1.4 After the checks

1. Ledger: `event.blocked` summary `<name> blocked: <reason>` or `event.received` summary `<name> accepted from <actor label>`; payload `{ name, data, hop, checks: ["Schema: pass", ...] }`; actor from source (agent label = agent name; else `source.label` or kind); subject `{kind:'event', id}`; correlation.
2. If blocked: notification title `Guardrail blocked an event`, desc `<name>: <reason>`, link `events`, icon `shield-alert`. Return. No routing.
3. Routing (accepted only), in this order:
   - Flows: `status === 'active'` in ws and (`trigger.kind === 'contract'` and `trigger.contract === contract.id`) or (`trigger.kind !== 'contract'` and `trigger.name === event.name`) -> `startRun`.
   - Agents: `status === 'active'` in ws with `subscribes` containing the name -> queue a turn (demo delay 1.1 to 2.4 s).
   - Waiting runs: `status === 'waiting'` and `waitFor.event === name` and `waitFor.corr === correlationId` -> `resumeWait`.
   - `test` events still route.

### 1.5 Replay event (Events sheet)

Confirm dialog: title `Replay this event?`; desc `A copy of <name> goes through the gateway again with a new ID and the same correlation. Idempotency is bypassed for replays; every check is re-run and recorded.`; button `Replay event`. Publishes same name, cloned data, same correlation, causation and hop; source kept if agent else `{kind:'human', label:'<user> (replay)'}`; no idem key; `meta.replayOf`, `meta.intent`. Toasts: `Replayed` / `<id> triggered <n> run(s).` or `Replay blocked` / `<reason>`, action `Open`.

---

## 2. Runs

### 2.1 `startRun(flow, evt, opts)`

Run: `{ id run_*, ws, flowId, flowName, flowVersion (number, or 'draft' for test), eventId, eventName, trigger: evt.data, correlationId, hop: evt.hop, status 'running', startedAt, endedAt, steps[], cursor: first node after trigger, cost, tokens, test, snapshot {nodes,edges,settings} (deep clone), replayOf, resumes: 0 }`.
Ledger `run.started`, actor flow, subject run, summary `<flow> v<version> started by <event name>`, payload `{ flow, version, event, test }`.
No `queued` status and no concurrency limit.

### 2.2 Advancement (`advance`, one node per tick)

- No node at cursor -> finish `completed`.
- New step: `{ id stp_*, nodeId, name, type, status 'running', startedAt, attempts 1, input, output, logs:[{t,m:'Step started'}] }`.
  - `approval` -> create approval (section 3).
  - `wait` -> step `waiting`, run `waiting`, `waitFor {event, corr, until, stepId}`; log `Waiting for <event> with correlation <corr>`. If an accepted event with that name and correlation already arrived since run start, resume immediately.
  - `delay` -> log `Durable sleep scheduled (compressed to 8s in this demo)`.
  - Others: execution duration from node type (`dur`).
- Retry state: `retrying` -> `running`, attempts++, log `Attempt <n> started`.
- Failure (simulated): log `Attempt <n> failed: <err>` (level error), `step.error`. Max attempts = `settings.retries + 1` (default retries 3).
  - Exhausted: step `failed`, ledger `step.failed` summary `<node> failed after <n> attempts: <err>`, run finishes `failed` with error `<node>: <err>`.
  - Else step `retrying`, backoff `1000 * 2^(attempt-1)` ms (1 s, 2 s, 4 s, ...; no jitter, no cap), log `Retrying in <s>s (backoff)`, ledger `step.retry` summary `<node> attempt <n> failed, retrying`, payload `{run, error}`.
- Success: output computed, step `completed`, log `Completed, checkpoint saved`.
  - `emit` in a test run: `output.dryRun = true`, log `Test run: event not published (dry run)`.
  - `emit` otherwise: publish `{ name: cfg.event, data, source {kind:'flow', id: flowId, label: flowName}, correlationId: run.correlationId, causationId: run.eventId (the run's trigger event), hop: run.hop + 1, meta.fromRun }`. `output.eventId`, `output.status`. If blocked: log `Gateway blocked the event: <reason>` (error) but step stays `completed` and the run continues.
  - Ledger: agent node -> `agent.decision` (actor agent) summary `<Agent> decided <decision> in <node>`, payload `{ run, model, decision, reason, retrieved:[chunk ids], tokens }`; others -> `step.completed` (actor flow) summary `<node> completed`, payload `{ run, output }`.
- Next edge by port: `out`; condition `true|false` from `output.result`; approval `approved|rejected` from decision. No edge -> finish `rejected` if approval port `rejected`, else `completed`.

### 2.3 `finish(run, status, err)`

Ledger `run.<status>` summary `<flow> <status>[: <err>] in <duration>`, payload `{ steps, cost (4 dp), tokens }`. On `failed`: notification `Run failed: <flow>`, desc err, link to run, icon `circle-x`.

### 2.4 Wait timeout

When `now >= waitFor.until`: step `failed`, error `Timed out waiting for <event>`, run finishes `failed` with `<step>: timed out`. (Prototype hard-codes 120 s; ignores `cfg.timeout`.)

### 2.5 Step inputs (`stepInput`)

| Type | Input |
|---|---|
| agent | `{ agent, task, context: trigger }` |
| record | `{ system, op, object, key }` (key templated) |
| http | `{ method, url, connection }` |
| message | `{ channel, to }` |
| knowledge | `{ sources, query, topK }` |
| condition | `{ expression: 'steps["<src name>"].<field> == "<equals>"' }` |
| emit | `{ event }` |
| wait | `{ event, match, timeout }` |
| delay | `{ duration }` |
| trigger/code | `{ event: trigger }` |

Templates: only `{{ event.data.x }}` supported; unresolved left as literal text.

### 2.6 Simulated outputs (`outputFor`)

| Type | Output |
|---|---|
| record Get | `{ found, reservationId, guest, unit, arrival:'Today', nights, channel:'WhatsApp' }` |
| record Create | `{ created:true, workOrderId:'WO-5xxx', status:'open' }` |
| record Update | `{ updated:true, reservationId, field:'arrivalTime', value: requestedTime or '15:00' }` |
| http | `{ status: 201 if name has "refund" else 200, requestId, latencyMs }` |
| message | `{ delivered:true, channel ('Same as conversation' -> 'WhatsApp'), messageId }` |
| code "readiness" | `{ ready (70%), eta 'now' or '12:15' etc }` |
| code "refund" | `{ eligible: 50% of amount (default 180), requested, nights }` |
| code "occupancy" | `{ occupancy '78..96%', arrivals, departures, openFaults }` |
| code other | `{ firstName, nights, arrival }` |
| knowledge | `{ chunks:[{id,title,score}] }` |
| condition | `{ value, equals, result: value === equals }` |
| delay | `{ sleptUntil }` |
| emit | `{ event, data }` (data per `emitData`, below) |
| agent | `{ decision, reason, ...extra }` |

### 2.7 Emit payloads (`emitData`, hard-coded)

- `maintenance.dispatch.requested`: `{ workOrderId, unit, category, severity: <agent decision> or 'standard', conversationId }`
- `maintenance.dispatch.confirmed`: `{ workOrderId, contractor (agent step, default 'HomeFix London'), eta (default 'tomorrow 09:00 to 11:00'), conversationId }`
- `ngn.quote.ready`: `{ clientId, city, options: 3 }`
- Otherwise (`guest.reply.requested`): `{ conversationId, reservationId, guestName, topic, unit }` plus:
  - `early_checkin`: `requestedTime`, `decision` (agent step, default `approve_free`), `signedOffBy` (approval step `by` or null)
  - `maintenance`: `contractor`, `eta`, `workOrderId` from the wait step's received event data
  - `refund*`: `amount` (eligible or requested), `currency` (default GBP)
  - `welcome`: `arrival`, `unit`

### 2.8 Agent step (`agentStep`)

Uses node `cfg.agent` (falls back to first agent). Retrieval top 3 from agent knowledge. Tokens in 900 to 2600, out 120 to 420; cost = tokens/1000 x price. `step.agent = { agentId, model, provider, retrieved, tokensIn, tokensOut, cost, prompt: cfg.task, temperature }`. Run cost and tokens accumulate.

Reason copy by decision (verbatim):
- `approve_free`: `Requested <time>. Housekeeping reports the apartment ready. <top chunk title> allows free early check-in from 12:00 when ready.`
- `approve_with_fee`: `Requested <time>, before 12:00. <top chunk title> sets a £25 fee for 08:00 to 12:00 arrivals, subject to readiness.`
- `needs_review`: `Requested <time>. Housekeeping cannot yet confirm the apartment will be ready. Check-in policy §2.4 requires duty manager review.`
- `urgent`: `“<description first 60 chars>” affects heat, water or power. Maintenance SLA §1: contractor on site within 4 hours.`
- `standard`: `Category <category> with no safety impact. SLA §2: fix within 24 hours.`
- `cosmetic`: `No loss of function reported. SLA §2: schedule within 5 working days.`
- `recommend_full`: `Guest reports a documented emergency. Refund policy §2 allows a full refund of unused nights.`
- `recommend_partial`: `Early departure notified with more than 24 hours notice. Policy §2: 50% of unused nights.`
- `recommend_decline`: `Departure notified on the day with no emergency documented. Policy §2 gives no refund.`
- Node name contains "contractor": extra `{contractor, eta}`; reason `<contractor> is the approved contractor for <category>. Earliest slot inside the <severity> SLA is <eta>.` eta urgent: `today by HH:00` (now + 3 h), else one of `tomorrow 09:00 to 11:00`, `tomorrow 13:00 to 15:00`, `Thursday 10:00 to 12:00`.
- "compose": extra `{text: replyText(trigger)}`; reason `Tone guide retrieved. Outcome topic <topic>. Reply kept under 80 words with one next step.`
- "shortlist": extra `{shortlist:['Canal House Residences','Urbanstay Central','Northgate Serviced Flats']}`; reason `Three suppliers within £<budget> per month and 30 minutes of the client office in <city>.`
- "summarise": extra `{text:'87% occupied, 14 arrivals, 11 departures, 2 open faults, no complaints overnight.'}`; reason `Summarised the occupancy query result into five bullets.`

Decision heuristics (demo): early check-in: 15% `needs_review`, hour < 12 `approve_with_fee`, ready `approve_free`, else `needs_review`. Maintenance: heating/plumbing `urgent`, other `cosmetic`, else `standard`. Otherwise weighted random from `cfg.outcomes`.

### 2.9 Guest reply copy (`replyText`, `{f}` = first name)

- early_checkin `approve_with_fee`: `Hi {f}, we can welcome you early at {time}. Arrivals before 12:00 carry a £25 fee, which we've added to your booking. Your door code will arrive by text 30 minutes before.`
- early_checkin `needs_review`: `Hi {f}, our duty manager has confirmed early check-in at {time}. Your door code will arrive by text 30 minutes before. See you soon!`
- early_checkin other: `Hi {f}, good news: {unit or 'your apartment'} will be ready for you at {time} at no extra charge. Your door code will arrive by text 30 minutes before.`
- `early_checkin_declined`: `Hi {f}, I'm sorry, we can't offer early check-in this time because the apartment is still being prepared. You're welcome to leave bags at our Shoreditch reception from 10:00, and we'll text you the moment it's ready.`
- `maintenance`: `Hi {f}, thanks for flagging this. {contractor or 'Our contractor'} is booked and will be with you {eta or 'shortly'}. Your reference is {workOrderId or 'on its way'}. Reply here if anything changes.`
- `refund_approved`: `Hi {f}, Finance has approved a refund of £{amount 2dp}. It will go back to your original payment method within 5 to 10 working days.`
- `refund_declined`: `Hi {f}, I'm sorry, we're not able to refund this under our cancellation policy (§2). If your circumstances change, reply here and we'll take another look.`
- `welcome`: `Hi {f}, we're looking forward to welcoming you to {unit}. Check-in is from 15:00 and your door code arrives by text 30 minutes before.`
- default: `Hi {f}, thanks for your patience. We've updated your request.`
- First name fallback: `there`.

### 2.10 Run actions (Run page, `pages-main.js`)

| Action | Shown when | Button | Confirm | Effect | Toast |
|---|---|---|---|---|---|
| Cancel | running/waiting | `Cancel run` (icon ban) | title `Cancel this run?`; desc `The run stops at its current step. Completed steps are not rolled back, and any pending approval is withdrawn.`; confirm `Cancel run` (danger) | pending approval -> status `expired` (shown `Withdrawn`), comment `Run cancelled`; current step `failed` with log `Cancelled by <user>`; finish `cancelled` error `Cancelled by <user>` | `Run cancelled` / run id |
| Retry | failed | `Retry from failed step` (icon rotate-ccw) | none | completed steps `memoised = true`; failed step -> `retrying`, log `Manual retry by <user>; earlier steps memoised`; cursor to failed node; run `running`; `resumes++`; ledger `run.resumed` actor human, summary `<flow> resumed from <step> by <user>`, payload `{ step, memoised: n }` | `Resuming from the failed step` / `<n> completed step(s) memoised and skipped.` |
| Replay | not active and flow exists | `Replay on v<current>` (icon repeat) | title `Replay on v<n>?`; desc `Starts a new run of <flow> with the same trigger payload, pinned to the current published version (v<n>). Side effects such as messages and refunds will happen again.`; confirm `Start replay` | `startRun(flow, original event, {replayOf})`, no new event; navigates to new run | `Replay started` / new id. If event missing: `Cannot replay` / `The trigger event has aged out of retention.` |

Run badges: `v<version>`, `Test run`, `Replay of <run id>`, `Resumed <n>×`. Step badges: `<n> attempts`, `memoised on resume`, `checkpointed`.

---

## 3. Approvals

### 3.1 Creation (`createApproval`)

`{ id apr_*, ws, runId, stepId, flowId, flowName, title: cfg.title or node name, step: node name, role, sla (text e.g. '15 min'), createdAt, status 'pending', risk: trigger contract's risk or 'medium', requestedBy: agent id of first agent-sourced event in the correlation (or null), recommendation: latest agent step {agentId, decision, reason} or null, context: trigger data, correlationId }`.
Step `waiting`, log `Waiting for <role or 'approver'> in the approvals inbox`; run `waiting`.
Ledger `approval.requested` actor flow, summary `<title> requested (<flow>)`, payload `{ run, recommendation }`.
Notification `Approval needed`, desc `<title> · <flow>`, link `approvals`, icon `user-check`.

### 3.2 Decision (`decide(id, decision, comment, by)`)

- Not pending -> returns false; UI toast `Already decided` / `Someone else decided this a moment ago.`
- Reject without comment blocked in UI (inline error, field `aria-invalid`, focus).
- Sets `status`, `decidedAt`, `by` (name), `comment`. Ledger `approval.granted` or `approval.rejected`, actor `{kind:'human', id:<name>, label:<name>}`, summary `<title> <approved|rejected> by <name>[: “<comment>”]`, payload `{ run, comment }`.
- If run waiting: step `completed`, output `{ decision, by, comment }`, log `Approved by <name>` / `Rejected by <name>`; continue on port `approved` / `rejected`.
- Toast `Approved` or `Rejected` / `<flow> resumed. Decision recorded on the ledger.` action `View run`. Selection moves to oldest pending.

Statuses seen: `pending`, `approved`, `rejected`, `expired` (labelled `Withdrawn`). UI shows `Past SLA` badge when overdue.

---

## 4. Agent turns (`runTurn`)

Trigger: subscribed agent, event accepted. Skipped if agent missing or not active.
Intent: `meta.intent` or regex classifier: `refund`, `amend`, `early`, `issue`, `general`.
Turn record: `{ id turn_*, ws, agentId, ts, eventId, correlationId, message, intent, retrieved (top 3 from agent knowledge), tokensIn 1400..3200, tokensOut 90..260, cost, model, action 'answered'|'called_contract'|'contract_blocked', contract, callEvent, reply }`.

Contract call: publish `{ source {kind:'agent', id}, correlationId: evt.correlationId, causationId: evt.id, hop: evt.hop + 1, idem: '<name>:<conversationId or clientId:moveIn>' (none in playground), meta.viaTurn }`.

| Case | Contract and data | Reply if accepted | Reply if blocked |
|---|---|---|---|
| `ngn.client.request.received` | `ngn.quote.request {clientId, city, budget, moveIn, nights}` | `Brief for <city> accepted. Quote preparation started.` | `Could not start a quote: <reason>` |
| early | `guest.checkin.early_request {reservationId, guestName, requestedTime (parsed), reason: message, conversationId}` | `Thanks <f>! I've asked our operations team about checking in at <time>. I'll message you here as soon as it's confirmed.` | `Thanks <f>, I've noted your request and a member of the team will confirm shortly.` |
| issue | `guest.issue.report`; arvel `{reservationId, guestName, unit, category, description, conversationId}`; ndk `{reservationId, unit, description, conversationId}` | `I'm sorry about that, <f>. I've reported it to maintenance and will update you with a time shortly.` | `I'm sorry about that, <f>. I've flagged it to the team directly.` |
| refund (only if agent granted `c_refund`) | `billing.refund.request {reservationId, guestName, amount, currency:'GBP', reason, conversationId}` | `I'm sorry to hear that, <f>. I've passed your refund request to our Finance team, who review every refund. I'll let you know their decision here.` | `I've passed this to the team, <f>.` |
| amend | `booking.amend {reservationId, departure:'2026-12-12'}` (always blocked: not granted) | `Done.` | `I can't change bookings myself, <f>, so I've flagged this for our reservations team. They'll reply here within the hour.` |
| general | none, action `answered` | `Hi <f>! <top chunk text>` or `Hi <f>! Let me check that with the team.` | |

Parse time: last `H[:MM][am|pm]` with H <= 23; pm adds 12; no suffix and H < 7 adds 12; default `12:00`.
Category: heating / plumbing / wifi / electrical / appliance / other by keywords (includes Danish).

Ledger `agent.turn` actor agent, subject turn, summary `<Agent> answered from knowledge (<titles>)` or `<Agent> called <contract>` or `<Agent> was blocked calling <contract>`; payload `{ message, intent, retrieved ids, action, contract, reply, model, tokens }`.

### 4.1 Playground chat messages (pushed into the conversation)

- Retrieval tool card (icon book-open): `Retrieved <n> chunks: <title> (<score>), ...`
- Contract accepted (icon zap): `Called contract <name>. Gateway accepted event <evt id> and started <flow names or 'no flows'>.` link `Watch the run`
- Contract blocked (icon shield-alert): `Gateway blocked <name>: <reason>`
- Bot reply, meta `<model> · <tokens> tokens · £<cost 4dp>`
- Approval raised (icon user-check): `<flow> is waiting for <node>. Approve or reject it in the approvals inbox to let the run continue.` link `Open approvals`
- Guest reply flow completed: bot message with composed text, meta `Composed by run <run id> (Guest reply flow) after the chain completed`; fallback text `Reply sent.`
- Run failed (icon circle-x): `<flow> failed: <err>. You can retry it from the run page.` link to run

---

## 5. Ledger

- Entry: `{ seq, ts, ws, type, actor {kind,id,label}, subject {kind,id}, summary, payload, payloadHash, prevHash, hash, correlationId|null, redacted? }`.
- `payloadHash = hash(JSON.stringify(payload))`; `hash = hash(prevHash|seq|ts|type|subject.id|payloadHash)` (same field order as SPEC §6.5; prototype hash is cyrb53, 16 hex chars; genesis `0000000000000000`; `seq` is global across workspaces).
- Verify: per workspace, recompute; break if `prevHash` mismatch, `hash` mismatch, or payload hash mismatch (redacted entries use stored `payloadHash`). Returns `{count, bad:[seq], anchor (first prevHash), head}`.
- Verify UI: progress alert `Verifying the chain…`; success `Chain intact: <n> entries verified` / `Head <hash>, anchored at <hash>. Checked <time>. Redacted entries verify through their retained digests.`; failure `<n> entries failed verification` / `First break at #<seq>. Investigate before relying on this range.` Writes `ledger.verified` actor human, subject `{kind:'ledger', id: ws}`, summary `Integrity check by <user>: <n> entries, <m> failures`, payload `{ head }`.
- Types written by sim: `event.received`, `event.blocked`, `run.started`, `run.completed|failed|rejected|cancelled`, `run.resumed`, `step.completed`, `step.retry`, `step.failed`, `agent.decision`, `agent.turn`, `approval.requested|granted|rejected`, `ledger.verified`.

## 6. Notifications produced

| Title | Desc | Link | Icon |
|---|---|---|---|
| `Guardrail blocked an event` | `<name>: <reason>` | events | shield-alert |
| `Run failed: <flow>` | error | run | circle-x |
| `Approval needed` | `<title> · <flow>` | approvals | user-check |

## 7. Causation model

- Correlation: inherited by every emit, contract call, run, turn, approval. New `cor_*` for origin events.
- Causation: agent contract call -> triggering event; flow emit -> run's trigger event (also after a wait); `meta.fromRun`, `meta.viaTurn` link events to runs and turns.
- Hop: origin 0; agent call and emit = parent hop + 1; run.hop = trigger event hop.
- Approval `requestedBy` = agent of the first agent-sourced event in the correlation.

---

## 8. Seed data (`data.js`)

### 8.1 Node types (`NT`) and palette categories

| type | label | cat | icon | desc | ports |
|---|---|---|---|---|---|
| trigger | Trigger | trigger | zap | What starts the flow | out |
| record | Record action | action | database | Get, create or update a record in a connected system | out |
| http | HTTP request | action | globe | Call any REST endpoint with a stored connection | out |
| message | Send message | action | send | WhatsApp, SMS, email or web chat | out |
| code | Code (TypeScript) | code | square-terminal | Sandboxed TypeScript isolate | out |
| agent | Agent step | agent | bot | An agent reasons, retrieves and decides | out |
| knowledge | Knowledge lookup | agent | book-open | Retrieve chunks from knowledge sources | out |
| condition | Condition | control | split | Branch on a previous step’s output | true, false |
| delay | Delay | control | timer | Durable sleep, survives restarts | out |
| wait | Await event | control | hourglass | Pause until a correlated reply event arrives | out |
| approval | Human approval | human | user-check | Pause for a decision in the approvals inbox | approved, rejected |
| emit | Emit event | emit | radio-tower | Publish an event that can trigger other flows and agents | out |

Categories: Triggers, Low-code actions, Custom code, AI, Control, People, Events.

### 8.2 Organisation, workspaces, members

- Org `nqg` "Northquay Group", plan Enterprise, region "UK (London)", slug `nqg`.
- Workspaces: `arvel` Arvel Apartments ("Serviced apartments, London"); `ndk` Nordly Apartments ("Serviced apartments, Copenhagen"); `ngn` Northquay Global Network ("Global relocation services").
- Members: Morgan West (Owner, MFA), Priya Shah (Admin, MFA), Tom Hughes (Approver, MFA, "Duty manager, Arvel"), Sam Okafor (Approver, MFA, "Finance"), Lena Madsen (Builder, no MFA), Daniel Brooks (Viewer, invited). Emails `first.last@nqg.example`.

### 8.3 Providers

Anthropic (claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5; connected; `sk-ant-…4f2c`; EU data processing), OpenAI (gpt-5, gpt-5-mini; connected; `sk-proj-…9a1b`; EU data residency), Google Gemini (gemini-2.5-pro, gemini-2.5-flash; connected; `AIza…77Qe`; europe-west2), Mistral (mistral-large, mistral-small; disconnected), Azure OpenAI (gpt-5 (deployment); disconnected).

Prices per 1k tokens [in, out] (assumed GBP): sonnet .0024/.012, haiku .0008/.004, opus .012/.06, gpt-5 .001/.008, gpt-5-mini .0002/.0016, gemini-2.5-pro .001/.008, gemini-2.5-flash .00024/.002; unknown .002/.01.

### 8.4 Agents

| id | ws | name | model | temp | subscribes | contracts | knowledge | budget £/day | max tokens |
|---|---|---|---|---|---|---|---|---|---|
| ag_guest | arvel | Guest Experience | claude-sonnet-5-5 | .3 | guest.message.received | c_checkin, c_issue, c_refund | ks_handbook, ks_checkin, ks_rules, ks_refund | 40 | 4000 |
| ag_ops | arvel | Operations Policy | gemini-2.5-pro | 0 | | | ks_checkin | 15 | 1500 |
| ag_maint | arvel | Maintenance Coordinator | gpt-5-mini | .2 | | | ks_sla | 20 | 2000 |
| ag_rev | arvel | Revenue and Billing | claude-haiku-5-5 | 0 | | | ks_refund | 10 | 1500 |
| ag_dk | ndk | Guest Experience DK | gpt-5 | .3 | guest.message.received | c_dk_issue | ks_dk | 25 | 4000 |
| ag_report | ndk | Operations Reporter | gemini-2.5-flash | .2 | | | ks_dk | 5 | 2000 |
| ag_source | ngn | Supplier Sourcing | claude-sonnet-5-5 | .2 | ngn.client.request.received | c_quote | ks_ngn | 30 | 6000 |

Purpose and system prompt strings are in `data.js` lines 44 to 71 (copy verbatim into the seed).

### 8.5 Contracts

| id | ws | name | title | v | risk | flow | agents | approval text |
|---|---|---|---|---|---|---|---|---|
| c_checkin | arvel | guest.checkin.early_request | Request early check-in | 3 | medium | f_checkin | ag_guest | When the policy agent does not approve it free |
| c_issue | arvel | guest.issue.report | Report a fault in an apartment | 2 | low | f_maint | ag_guest | None |
| c_refund | arvel | billing.refund.request | Request a refund | 1 | high | f_refund | ag_guest | Always, by Finance |
| c_amend | arvel | booking.amend | Amend a booking | 1 | high | none | none | Always |
| c_dk_issue | ndk | guest.issue.report | Report a fault (DK) | 1 | low | f_dk_issue | ag_dk | None |
| c_quote | ngn | ngn.quote.request | Prepare a supplier quote | 1 | medium | f_quote | ag_source | Account manager |

Fields (name, type, required, description):
- c_checkin: reservationId string req "Reservation reference, e.g. AA-24811"; guestName string req "As on the reservation"; requestedTime string req "HH:MM, 24-hour, London time"; reason string opt "Free text from the guest"; conversationId string req "Channel conversation to reply into". Versions: 3 Priya Shah "Added requestedTime format check"; 2 Morgan West "Added conversationId so replies thread"; 1 Morgan West "First version".
- c_issue: reservationId req; guestName opt; unit req "Building and apartment"; category enum req `heating | plumbing | electrical | appliance | wifi | other`; description req "In the guest's words"; conversationId req "Conversation to update". Versions 2 Lena Madsen "Category is now an enum", 1 "First version".
- c_refund: reservationId req; guestName opt; amount number req "Requested amount"; currency enum req `GBP | EUR | DKK`; reason req "Why the guest is asking"; conversationId req. Version 1 "First version, approval always required".
- c_amend: reservationId req; arrival opt "YYYY-MM-DD"; departure opt "YYYY-MM-DD"; guests number opt "Number of guests". Desc "Change dates or occupancy on a reservation. Not granted to any agent yet: reservations staff call it from the console."
- c_dk_issue: reservationId, unit "Apartment", description "Fault description", conversationId "Conversation" (all req).
- c_quote: clientId "Client account", city "Destination city", budget number "Monthly budget", moveIn "YYYY-MM-DD", nights number "Length of stay" (all req).

### 8.6 Knowledge sources and chunks

| id | ws | name | kind | plugin | status | docs | chunks |
|---|---|---|---|---|---|---|---|
| ks_handbook | arvel | Arvel guest handbook | upload | | indexed | 14 | 212 |
| ks_checkin | arvel | Check-in and check-out policy | upload | | indexed | 2 | 18 |
| ks_rules | arvel | House rules | upload | | indexed | 1 | 9 |
| ks_refund | arvel | Cancellation and refund policy | upload | | indexed | 1 | 11 |
| ks_sla | arvel | Maintenance SLA and contractors | plugin | SharePoint | indexed | 6 | 64 |
| ks_pms | arvel | Reservations (live lookup) | tool | PMS connector | connected | | |
| ks_dk | ndk | Nordly Apartments handbook (DA/EN) | upload | | indexed | 9 | 130 |
| ks_ngn | ngn | Supplier directory | plugin | Supabase | indexed | 340 | 1810 |

Chunk fixtures (16; source, title, text verbatim in `data.js` lines 108 to 123): Check-in policy §2.1, §2.2, §2.4, Check-out policy §3.1, Arriving §1, Wi-Fi §4, Parking §6, Tone of voice, House rules §1, §3, Refund policy §1, §2, §4, Maintenance SLA §1, §2, Approved contractors.

### 8.7 Developers seed

API keys (arvel): Guest chat widget `cdt_live_8f2a` [events:write]; PMS webhook relay `cdt_live_c41e` [events:write, contracts:call]; Reporting export `cdt_live_09bd` [ledger:read, runs:read]; Old staging key `cdt_test_77aa` revoked.
Webhooks: PMS bookings (arvel, pms.booking.created, `https://hooks.weirlabs.ai/in/arvel/pms-bookings`, 1284 received); WhatsApp guest messages (arvel, guest.message.received, `/in/arvel/whatsapp`, 9021); Client portal requests (ngn, ngn.client.request.received, `/in/ngn/portal`, 412).
Invoices: INV-2026-011 £1,840.00 Paid; INV-2026-010 £1,622.40 Paid; INV-2026-009 £1,505.10 Paid.

### 8.8 Policies (every workspace)

`maxHops 8, maxAgents 4, runTokens 60000, idemWindow 60, loopDetect true, redactPii true, approvalTier 'high', rateLimit 600, retention 400, piiFields 'guestName, email, phone'`, updated by Morgan West.

### 8.9 Flows

| id | ws | name | status | v | trigger | settings (retries, timeout min, concurrency, idem) |
|---|---|---|---|---|---|---|
| f_checkin | arvel | Early check-in request | active | 7 | contract c_checkin | 3, 30, 20, `event.data.reservationId + event.data.requestedTime` |
| f_maint | arvel | Maintenance triage | active | 4 | contract c_issue | 3, 60, 10, `event.data.reservationId + event.data.category` |
| f_dispatch | arvel | Contractor dispatch | active | 3 | event maintenance.dispatch.requested | 4, 30, 10, `event.id` |
| f_reply | arvel | Guest reply | active | 5 | event guest.reply.requested | 3, 10, 50, `event.id` |
| f_refund | arvel | Refund request | active | 2 | contract c_refund | 2, 1440, 5, `event.data.reservationId + event.data.amount` |
| f_welcome | arvel | New booking welcome | active | 2 | webhook pms.booking.created | 3, 20160, 50, `event.data.reservationId` |
| f_late | arvel | Late check-out request | draft | 0 | event guest.checkout.late_request | 3, 30, 20, `event.data.reservationId` |
| f_dk_issue | ndk | Maintenance triage (DK) | active | 1 | contract c_dk_issue | 3, 60, 10, `event.id` |
| f_digest | ndk | Daily occupancy digest | active | 2 | schedule schedule.daily_digest `0 7 * * *` | 2, 15, 1, `date` |
| f_quote | ngn | Supplier quote | active | 1 | contract c_quote | 3, 240, 10, `event.data.clientId + event.data.moveIn` |

Graphs (node: type "name" cfg; edges):
- f_checkin: n1 trigger; n2 record "Look up reservation" (PMS Get Reservation); n3 code "Check apartment readiness"; n4 agent "Apply early check-in policy" (ag_ops; approve_free 50 / approve_with_fee 35 / needs_review 15); n5 condition "Approved free?" (n4.decision == approve_free); n6 approval "Duty manager sign-off" (Approver, 15 min, title "Early check-in needs sign-off"); n7 record "Update arrival time" (PMS Update); n8 emit "Hand back to Guest Experience" (guest.reply.requested, topic early_checkin); n9 emit "Reply with decline" (topic early_checkin_declined). Edges: 1-2-3-4-5; 5 true->7; 5 false->6; 6 approved->7; 6 rejected->9; 7->8.
- f_maint: n2 agent "Classify severity" (ag_maint; urgent 25/standard 55/cosmetic 20); n3 record "Create work order"; n4 emit "Request contractor dispatch" (maintenance.dispatch.requested); n5 wait "Await dispatch confirmation" (maintenance.dispatch.confirmed, correlationId, 30 min); n6 emit "Ask Guest Experience to update guest" (guest.reply.requested, maintenance). Linear.
- f_dispatch: n2 knowledge "Look up SLA and contractors" (ks_sla, `{{event.data.category}} {{event.data.severity}}`, 3); n3 agent "Choose contractor and slot" (ag_maint; booked); n4 http "Book contractor by SMS" (POST `https://api.sms-gateway.example/v1/messages`, SMS gateway); n5 emit "Confirm dispatch" (maintenance.dispatch.confirmed). Linear.
- f_reply: n2 knowledge "Retrieve tone and policy" (ks_handbook, ks_checkin; `{{event.data.topic}}`; 3); n3 agent "Compose reply" (ag_guest; composed); n4 message "Send on guest's channel" (Same as conversation; `{{event.data.conversationId}}`; `{{steps["Compose reply"].text}}`). Linear.
- f_refund: n2 code "Calculate eligible refund"; n3 agent "Assess against refund policy" (ag_rev; full 30/partial 50/decline 20); n4 approval "Finance approval" (Approver, 4 hours, "Refund needs Finance approval"); n5 http "Issue refund via payment provider" (POST `https://api.payments.example/v1/refunds`, Payments); n6 emit "Tell guest refund is approved" (refund_approved); n7 emit "Tell guest refund is declined" (refund_declined). Edges 1-2-3-4; 4 approved->5->6; 4 rejected->7.
- f_welcome: n2 code "Enrich booking"; n3 delay "Wait until 3 days before arrival" (`until arrival - 3d`); n4 emit "Ask Guest Experience to welcome" (welcome).
- f_late (draft): n1 trigger; n2 record "Look up next arrival".
- f_dk_issue: n2 agent "Classify severity" (ag_dk); n3 record "Create work order"; n4 message "Notify caretaker" (SMS, "Caretaker rota", `New {{severity}} fault in {{unit}}`).
- f_digest: n1 "Schedule: 07:00 daily"; n2 code "Query occupancy"; n3 agent "Summarise for the team" (ag_report; written); n4 message "Email the team" (Email, ops-cph@nqg.example).
- f_quote: n2 knowledge "Search supplier directory" (ks_ngn, topK 8); n3 agent "Shortlist three suppliers" (ag_source); n4 approval "Account manager approval" (Approver, 2 hours, "Quote ready for review"); n5 emit "Publish quote to client portal" (ngn.quote.ready). Edge 4 approved->5 only.

Code-node sources and flow descriptions are verbatim in `data.js` lines 146 to 231.

### 8.10 Sample guests and traffic fixtures

- GUESTS (name, reservation, unit, phone, email): Amelia Hart AA-24811 Shoreditch 4.12; Jonas Weber AA-24830 Shoreditch 2.03; Sofia Russo AA-24847 Old Street 6.01; Kwame Mensah AA-24852 Old Street 3.07; Hannah Cole AA-24866 Shoreditch 5.05; Diego Alvarez AA-24871 Hoxton 1.02; Mei Lin AA-24879 Hoxton 2.11; Oliver Grant AA-24890 Old Street 7.04; Fatima Noor AA-24902 Shoreditch 3.09; Lucas Moreau AA-24915 Hoxton 4.06.
- DK_GUESTS: Freja Nielsen NA-11802 Nørrebro 2.4; Mads Larsen NA-11815 Vesterbro 1.1; Ida Hansen NA-11829 Østerbro 3.2; Elias Berg NA-11840 Vesterbro 4.3.
- MSGS / DK_MSGS: sample guest messages per intent (`data.js` lines 245 to 252).
- NGN_BRIEFS: CL-2201 Amsterdam 2800 90; CL-2207 Dublin 3200 180; CL-2213 Lisbon 2100 60; CL-2219 Berlin 2500 120; CL-2225 Copenhagen 3600 30.
- CONTRACTORS: heating, plumbing -> Cityflow Plumbing; electrical -> Brightline Electrical; appliance, other -> HomeFix London; wifi -> NetCare.

### 8.11 Demo traffic (prototype only)

- Generator weights: Arvel guest message 50, PMS booking 13, duplicate booking 3, DK message 14, NGN brief 7. Arvel intents early 26, issue 27, refund 9, general 31, amend 7; DK issue/general 50/50.
- Guest messages: source `{kind:'channel', label:'Guest channels'}`; bookings `{kind:'webhook', label:'PMS bookings webhook'}` with idem `pms:<rid>`; briefs `{kind:'webhook', label:'Client portal'}`; digest `{kind:'schedule', label:'Cron 0 7 * * * (every 2.5 min in demo)'}` data `{cron, firedAt}`.
- History seeding: 65 minutes fast-forwarded on load; forced failure of the next `f_dispatch` HTTP step about 30 min ago; a hop-9 `guest.reply.requested` from "Guest reply (staging copy)" about 22 min ago to show a hop-limit block.
- Simulated approvers auto-decide after 45 to 110 s: Sam Okafor (refunds), Priya Shah (ngn), Tom Hughes (others); 85% approve (30% for recommend_decline refunds). Comments: `Fine, go ahead.`, `Approved.`, `OK per policy.`, `Not this time, apartment not ready.`, `Outside policy, decline politely.`, `Declined.`
- Live toggle off freezes all timers.

---

## 9. Discrepancies with SPEC / BUILD_PLAN

| Topic | Prototype | Docs | Severity | Recommendation |
|---|---|---|---|---|
| Gateway check list and order | Schema, Permission, Budget (agents only), Risk tier, Hop limit, Idempotency | FR-22 / plan §3.3: Authentication, Schema, Permission, Budget, Rate limit, Hop limit, Agent chain, Idempotency | decision | Build the SPEC 8 checks; reuse prototype `d` copy where it fits |
| Stop at first failure | All checks evaluated and recorded true/false | FR-22: stop at first hard failure, remaining recorded as skipped (`ok:null`, `Skipped`) | decision | SPEC |
| Risk tier row | Informational check, never blocks | Not in FR-22 (§1 says gateway validates "risk") | decision | Omit from checks; show contract risk in event Overview instead |
| Authentication | Folded into Permission descriptions (HMAC, API key, etc.) | Separate first check | decision | Move those strings to an Authentication check |
| Budget row for non-agents | Absent | Plan runs every check | minor | Record `ok:true`, `d` e.g. `Not an agent source` |
| Budget window | Rolling 24 h | FR-22 "spend today" | minor | Confirm day boundary (org time zone vs UTC) |
| Deprecated contracts | Treated as non-contract (accepted for non-agents) | FR-22.3: deprecated contracts are refused | decision | SPEC |
| Schema validation | Hand-rolled type checks, `''` = missing, extra properties allowed, no boolean | FR-22.2 JSON Schema 2020-12, `additionalProperties:false`; FR-30 boolean type | decision | Ajv; map Ajv errors to prototype-style messages (`x is required`) |
| `requestedTime must be HH:MM` | Hard-coded format check by field name; c_checkin v3 note "Added requestedTime format check" | FR-30 fields have no pattern/format attribute | blocker | Decide whether contract fields support `pattern`/`format`; otherwise the seed v3 and schema-failure journey lose this check |
| Derived idempotency keys | Only explicit keys; agent call `<name>:<conversationId>`, PMS webhook `pms:<rid>` | FR-22.8 mentions "the source's derived key" without defining it | blocker | Define derived-key rule per source kind |
| Flow `settings.idempotency` expression | Seeded but never used | FR-60 lists it; behaviour undefined | blocker | Define what the expression dedupes (run start per flow?) and the window |
| Run token budget | Seeded (`runTokens 60000`) but not enforced | FR-100 lists it; no enforcement rule | blocker | Define effect when exceeded (fail step / fail run) |
| Rate limit and agent chain | Seeded policies unused | FR-22.5, FR-22.7 | decision | SPEC (T4.4) |
| Event fields | `contract` id only; `idem` | §6.2 `contractId`, `contractVersion`, `idempotencyKey` | minor | SPEC names |
| Replay event | Hop copied; source rewritten to human "(replay)" unless agent | FR-25 silent on hop and source | minor | Keep prototype behaviour; note in tests |
| Run queueing | Runs start `running`; no concurrency limit | FR-74/76, T2.3: `queued`, FIFO per flow concurrency | decision | SPEC |
| Run timeout | `settings.timeout` unused | FR-77 | decision | SPEC |
| Retry backoff | `2^(n-1)` s, no jitter, no cap; per-flow retries only | FR-72: jitter ±20%, cap 5 min, per-step `retries` override | decision | SPEC; attempts = retries + 1 as prototype |
| Wait timeout | Fixed 120 s, ignores `cfg.timeout`; correlation match only | FR-73: configured timeout; match correlation or data path | decision | SPEC |
| Delay | 8 s; `until arrival - 3d` expression | FR-73 durable sleep; §6.3 "ISO 8601 duration or expression" with no grammar | blocker | Define delay expression grammar (seed f_welcome uses it) |
| Blocked emit | Step completes, run continues, error log only | Silent | blocker | Decide: fail the step (retryable?) or complete with `status: blocked` |
| Run `rejected` status | Only when approval `rejected` port has no edge | FR-74 lists `rejected`, no rule | minor | Adopt prototype rule explicitly |
| Emit payloads | Hard-coded per event in `emitData` | §6.3 emit `data?: Record<string, Template>` | decision | Seed flows must declare data templates reproducing §2.7 |
| Agent step output extras | `contractor`, `eta`, `shortlist`, `text` | FR-44: decision + reason + optional text | decision | Use `outputSchema` (§6.3) for extras |
| Node cfg names | `system`, `op:'Get'`, `conn`, `code`, `agent/task/outcomes`, `sources`, `src/equals`, channel `Same as conversation`, settings `timeout/idem`, trigger `contract` | §6.3: `connector`, `op:'get'`, `connectionId`, `source`, `agentId/instruction/decisions`, `sourceIds`, `stepNodeId/op/value`, channel `conversation`, `timeoutMinutes/idempotency`, `contractId` | decision | SPEC; seed script translates |
| Condition operators | Equality only | `eq`, `neq`, `in` | minor | SPEC |
| Templates | Only `event.data.x`; unresolved kept literal | Also `steps[...]`, `run.correlationId`; missing -> null + warning | decision | SPEC |
| Approval auto-decision | Simulated approvers | FR-83: no auto-decision | decision | Do not build |
| SLA breach | Only a `Past SLA` badge | FR-83: mark, notify Admins, `approval.sla_breached`, `approval.sla` job | decision | SPEC |
| Withdrawn approvals | Status `expired` labelled `Withdrawn`; no ledger entry | FR-75 withdraws; no status name or ledger type in §6.6 | minor | Use status `withdrawn`; confirm if a ledger entry is required |
| Approval risk without contract | Defaults `medium` | Silent | minor | Confirm default for event-triggered flows |
| Approval actor id | User name | FR-90 actor id = user id | minor | `usr_` id, name as label |
| SLA storage | Text (`15 min`) | `sla_due_at` | minor | Parse to due time at creation |
| Agent turn logic | Regex intent, scripted replies | FR-43: model with contract tools | decision | Real adapter; keep copy for fake adapter fixtures |
| Blocked-call fallback reply | Scripted per intent | T3.8 "fallback message", copy undefined | minor | Use prototype strings or define one generic fallback |
| PII masking | Not simulated | FR-45 | decision | SPEC |
| Ledger hash | cyrb53, 16-hex genesis, `JSON.stringify`, global seq | §6.5: sha256 hex, JCS, 64 zeros, per-workspace gapless seq | decision | SPEC |
| Ledger truncation | Keeps last 9,000 entries | FR-91 append only | decision | Do not build |
| `ledger.verified` subject | `{kind:'ledger', id: ws}`, payload `{head}` | FR-92 also requires count, anchor, first break | minor | Include `{count, head, anchor, firstBreak}` |
| Knowledge `connected` status | `ks_pms` tool source | FR-51 statuses `indexing/indexed/failed` | minor | Add a status for live tools or skip status |
| Seed IDs | `arvel`, `c_checkin`, `f_checkin`, `ch0` | §6.1 TypeIDs | minor | Generate TypeIDs; keep slugs as names |
| Retention policy | Single number `400` | FR-96 ledger years, payload days, transcript days, legal hold | minor | SPEC |
| Turns and agent budget | Turns run even when agent over budget (only contract publish is refused) | Silent | minor | Confirm whether turns are skipped over budget |
| Schedule | Demo every 2.5 min | §7.3 `schedule.tick` each minute against cron | decision | SPEC |

## 10. Prototype-only behaviour (do not build)

- Random step failures (`NT.fail` rates) and random error strings; forced `SIM.failNext` failure of f_dispatch; `forceOk` on manual retry (real retry re-executes).
- Random or heuristic agent decisions, regex intent classification, keyword retrieval with fake scores, scripted `replyText` and reasons (keep only as fake-adapter fixtures).
- Hard-coded `emitData`, `outputFor`, `requestedTime` check, `booking.amend` departure `2026-12-12`, random refund amounts.
- Simulated approvers auto-deciding (`autoAt`) and their comments.
- Agent-turn delay (1.1 to 2.4 s), node durations, 8 s delay, 120 s wait timeout.
- Daily digest every 2.5 minutes; traffic generator `genExternal`; 65-minute `seedHistory` fast-forward including the hop-9 loop demo (T4.6 may provide a separate demo traffic script).
- Freezing all timers when the Live toggle is off (production "pause" only pauses the view).
- In-memory caps (events 2,500, runs 1,200, approvals 600, turns 600, notifications 60, ledger 9,000) and ledger truncation.
- cyrb53 hash, global `seq`, 16-char anchor.
- Notifications suppressed during fast-forward.
