# Prototype notes: Flows list and flow builder (`docs/prototype/js/pages-build.js`)

Scope: routes `#flows` (P.flows) and `#flow-<id>` (P.flow, full-bleed). Covers FR-60..69, FR-34 enforcement, §6.3, T5.1..T5.7. Contracts pages (T3.2, FR-30..33) are NOT in this file; they live in `pages-agents.js` (P.contracts, P.contract). Step type catalogue (`NT`, `CATS`) and seed flows come from `data.js`.

Copy below is verbatim. `⌘` is shown as in the prototype; build as Cmd on macOS and Ctrl elsewhere.

---

## 1. Step type catalogue (`NT`, data.js)

| type | Label | Category | Icon (lucide) | Palette description | Output ports |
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

Palette category headings (in order, trigger excluded from palette): `Low-code actions`, `Custom code`, `AI`, `Control`, `People`, `Events`. (Trigger category label: `Triggers`.)
Category colours (CONVENTIONS 10.1): trigger zinc, action green, code amber, agent blue, control violet, human red, emit cyan.

Trigger kinds (`TRIG`): contract → icon `scroll-text`, label `Contract`; event → `zap`, `Event`; webhook → `webhook`, `Webhook`; schedule → `calendar-clock`, `Schedule`.

Status badges used: `Active` (success, circle-dot), `Paused` (secondary, pause), `Draft` (outline, pencil). Run badges in recent runs use the global map (Running, Queued, Waiting, Completed, Failed, Rejected, Cancelled).

---

## 2. Flows list (`/flows`)

**Page head**: title `Flows`; subtitle `Automations that run when an event or contract call arrives. Build them on the canvas or in TypeScript; both produce the same versioned definition.`; primary button `+ New flow`.

**Toolbar**: status tabs with counts (workspace-scoped): `All`, `Active`, `Paused`, `Draft`. Search input placeholder/aria `Search flows` (max-width 300px). Search matches lowercase substring of `name + trigger.name + desc`.

**Table** (`tbl`, rows clickable → builder):

| Column | Content |
|---|---|
| Flow | name (weight 500); description below, xs muted, truncated at 380px |
| Trigger | trigger kind icon + `<code>trigger.name</code>` (contract name, event name, webhook event name or `schedule.<slug>`) |
| Status | status badge + ` v{version}` (xs muted, omitted when version 0) |
| Runs 24h (num, hidden on small) | count of non-test runs started in last 24h; if any active: ` ({n} live)` |
| Success (num, hidden sm) | finished non-test runs in 24h where status `completed` OR `rejected` ÷ finished; `x.x%`; `–` when none finished |
| Updated (hidden sm) | relative time of `updated` + ` · {author of latest version}` |
| (Actions, sr-only label `Actions`) | ghost icon button `…`, aria `Actions for {name}` |

**Row menu** (aligned right): `Open in builder` (workflow), `View runs` (play; opens Runs filtered to the flow), `Duplicate` (copy), `Pause flow` (pause, when active) / `Resume flow` (play, when paused) — hidden for drafts, separator, `Delete` (trash-2, danger).

**Empty states**
- No flows in workspace: icon workflow, `No flows yet`, `A flow is a durable sequence of low-code, code, agent and human steps that starts from an event or a contract call.`, button `+ Create your first flow`.
- Filter has no matches: icon search, `No flows match`, `Try another search or status.`

Live: list region re-renders on run updates (counts).

### 2.1 New flow dialog
Title `New flow`; desc `Choose what starts it. You can change everything on the canvas afterwards.`
Fields:
- `Name` (placeholder `e.g. Late check-out request`, autofocus)
- `Trigger` select: `Event on the bus` (event, default), `Contract call (agents and API)` (contract), `Inbound webhook` (webhook), `Schedule` (schedule)
- `Event name` (mono, placeholder `guest.checkout.late_request`); label becomes `Webhook event name` for webhook; hidden for contract and schedule
- `Contract` select (contract only): every contract in workspace as `{name} v{version}`, suffix ` (already has a flow)` if an active contract already triggers a flow (still selectable)
- `Cron` (schedule only, mono, default `0 7 * * *`), hint `Minute hour day month weekday, workspace time zone`
- Fieldset legend `Start from` radio cards:
  - `Blank` / `Just the trigger` (default)
  - `Agent decides, then acts` / `Agent step, condition, action, emit`
  - `Human in the loop` / `Agent recommends, a person approves, then it acts`

Footer: `Cancel` (outline), `Create draft`.
Errors (inline `.err` under form):
- name < 3 chars: `Give the flow a name of at least 3 characters.`
- contract kind with no contract: `Create a contract first.`
- event/webhook name fails `^[a-z0-9_]+(\.[a-z0-9_]+)+$`: `Event names are lower case and dot separated, e.g. guest.checkout.late_request`

Schedule trigger name = `schedule.` + slug(name) with `-`→`_`. Contract trigger name = contract name.
Created flow: status `draft`, version 0, settings `{ retries: 3, timeout: 30, concurrency: 20, idem: 'event.id' }`, desc empty. Toast `Draft created` / `Add steps from the palette, then publish.`; navigates to builder.

Template graphs (agent = first agent in workspace):
- All: `n1` trigger named `{Kind label}: {event name | cron}` at (400,40).
- Agent and Human templates add `n2` agent `Decide what to do` (400,180), task `Read the event and decide: proceed or escalate.`, decisions `proceed`, `escalate`; edge n1→n2.
- `Agent decides, then acts`: `n3` condition `Proceed?` (src n2, field `decision`, equals `proceed`); `n4` record `Update record` (PMS, Update, Reservation, key `{{event.data.reservationId}}`) on `true`; `n5` emit `Escalate to team` event `{first segment of trigger name}.escalated` on `false`.
- `Human in the loop`: `n3` approval `Manager approval` (role Approver, SLA `1 hour`, title `Review the agent’s recommendation`); `n4` record `Apply the change` (PMS, Update, Reservation, `{{event.data.reservationId}}`) on `approved`. No rejected branch.

### 2.2 Pause / resume confirmation
- Pause: title `Pause {name}?`; desc `New events will not start runs while paused. In-flight runs carry on. Events are still recorded so you can replay them later.`; confirm `Pause flow`. Toast `Flow paused` / `{name}`.
- Resume: title `Resume {name}?`; desc `New matching events will start runs again.`; confirm `Resume flow`. Toast `Flow resumed`.
- Ledger: `flow.paused` / `flow.resumed`, actor human, subject flow, summary `{name} paused by {user}` / `resumed by`, payload `{ version }`.

### 2.3 Duplicate
Copy with new id, name `{name} (copy)`, status `draft`, version 0, empty version history, same trigger, nodes, edges, settings. Toast `Flow duplicated` / `Opened as a draft.`; navigates to builder. No ledger entry.

### 2.4 Delete (typed confirmation, danger)
Title `Delete {name}?`; desc: if active runs `**{n} runs are in flight** and will finish on their pinned version. ` then `The flow and its version history are removed. Past runs and ledger entries are kept for audit.`
Body field: `Type **{name}** to confirm` (input, autocomplete off); mismatch sets aria-invalid and keeps dialog open. Confirm `Delete flow`. Ledger `flow.deleted` summary `{name} deleted by {user}`, payload `{ version }`. Toast `Flow deleted` / `{name}`. From the builder, navigates back to Flows.

---

## 3. Flow builder (`/flows/[id]`)

Not found: icon workflow, `Flow not found`, `It may have been deleted or belong to another workspace.`, button `Back to flows`. Breadcrumbs: `Flows` › `{flow name}`. Page title = flow name.

Layout: top bar; body = 3 columns: **palette** (left, aria `Step palette`), **centre** (canvas or code or definition), **inspector** (right, aria `Inspector`). Palette and inspector are hidden in Code and Definition views.

### 3.1 Top bar (left → right)
1. Back icon button (arrow-left, aria `Back to flows`).
2. Inline name input (aria `Flow name`, bold, width min(280px,40vw)). Typing marks draft dirty; one undo entry per 1.5 s burst.
3. Status badge; if version>0 outline badge `v{n} live` (git-commit-horizontal).
4. If dirty: warning badge `Unpublished changes` (pencil).
5. If validation errors exist: danger badge-button `{n} issue` / `{n} issues` (circle-alert) → opens Validate.
6. Mobile-only `+` button (aria `Show step palette`) toggles palette drawer.
7. Spacer.
8. Segmented view group (aria `View`): `Canvas` (workflow), `Code` (code), `Definition` (braces); labels hidden on small screens; `aria-pressed`.
9. `Validate` (list-checks), `Test run` (play), `…` (aria `More flow actions`), primary `Publish` (upload). Publish disabled when not dirty and status ≠ draft.

**More menu** (right aligned): `Save draft` (save, shortcut hint `⌘S`), `Version history` (history), `Flow settings` (sliders-horizontal), `Auto-arrange steps` (layers), `Hide live traffic` / `Show live traffic` (activity), separator, `Pause flow` / `Resume flow` (not for drafts), `Duplicate flow` (copy), `Discard unpublished changes` (undo-2), separator, `Delete flow` (trash-2, danger).

### 3.2 Palette
Search input placeholder/aria `Find a step` (matches label + description). Help `Drag onto the canvas, or click to add after the selected step.` Items grouped by category heading; each item: coloured icon tile, label, description, title tooltip = description. No match: `No steps match.`
- Drag → drop on canvas at pointer (snapped to 20 px grid, node centred).
- Click → if in Code/Definition view switch to Canvas; add below selected node (y+140; shift x by 260 while overlapping) and auto-connect from the selected node's first free output port; with no selection add at x 400 below the lowest node. New node selected and scrolled into view. Closes mobile palette.
- New node name = type label; ID = lowest free `n{i}`. New condition auto-reads the most recent agent node.

Default cfg per type: record `{PMS, Get, Reservation, {{event.data.reservationId}}}`; http `{POST, https://api.example.com/v1/, conn None, body '{\n  "id": "{{event.id}}"\n}'}`; message `{Same as conversation, {{event.data.conversationId}}, 'Hi {{event.data.guestName}}, …'}`; code `export default async ({ event, steps }) => {\n  // Runs in a sandboxed TypeScript isolate\n  return { ok: true };\n}`; agent `{first agent, 'Describe what the agent should decide.', yes, no}`; knowledge `{first source, query {{event.data.message}}, topK 3}`; condition `{src '', field decision, equals ''}`; delay `15m`; wait `{event '', match correlationId, timeout 30 min}`; approval `{Approver, 1 hour, 'Needs review'}`; emit `{event '', topic ''}`.

### 3.3 Canvas
- Canvas min 2000×1400, grows to (max x+600, max y+500). Node width ~220. Drag snaps to 20 px grid, x,y ≥ 0. Initial view auto-fits once.
- **Node**: input port at top centre (none on trigger); header with category icon tile, name (truncated), type label underneath; hidden live badge slot; body line = summary (also tooltip). Output ports: single centre-bottom `out`, or two ports (left = first, right = second) with text labels `true`/`false` or `approved`/`rejected`. Node role=button, tabindex 0, aria `{Type label}: {name}`, `aria-pressed` = selected. Selected class `sel`; nodes with error issues get class `err` (red border).
- Node summaries: trigger `cron {cron}` or name; record `{op} {object} · {system}`; http `{method} {url without scheme}`; message `{channel} → {to}`; code first non-empty line not containing `export default`, else `TypeScript`; agent `{agent name} → {d1 | d2 | …}`; knowledge `{n} sources · top {k}`; condition `{source step name}.{field} == "{equals}"`; delay duration; wait `{event} · {timeout}`; approval `{role} · SLA {sla}`; emit event name.
- **Edges**: bezier from out-port to in-port, arrowhead; wide invisible hit path for selection; selected class `sel`; `hot` (animated) when a running run is crossing that edge (last step node → cursor).
- **Connecting**: press an output port then drag to an input port or anywhere on a target node; or click output port (armed) then click an input port. Hint text bottom of canvas: idle `Drag a port to connect · Delete removes · ⌘Z undo`; armed `Click an input port to connect · Esc cancels`. Connecting replaces any existing edge from the same (node, port): one edge per output port; many inbound allowed. Edge id `{from}-{to}-{port}`.
  - Errors (toast, bad): `Cannot connect a step to itself`; `The trigger has no input`.
- Click empty canvas: cancels connection, clears selection.
- Keyboard on a focused node: Enter/Space selects.
- **Canvas tools** (bottom overlay): `Undo` (title `Undo (⌘Z)`), `Redo` (`Redo (⌘⇧Z)`), divider, `Zoom out`, zoom % label, `Zoom in`, `Fit to screen` (maximize), `Auto-arrange` (layers). Zoom step 0.1, range 50%–150%; fit clamps 50%–100%.
- **Auto-arrange**: BFS depth from trigger; row per depth at y = 40 + depth×140; siblings spaced 280 px centred on x 400; unreachable nodes go on the row after the deepest; shift right so min x ≥ 40. Undoable. Toast `Steps arranged` / `Undo with ⌘Z if you preferred the old layout.`
- **Delete node**: removes node and its edges; conditions that read it get `src` cleared. Toast `Deleted “{name}”` with action `Undo`. Trigger: toast `The trigger can’t be deleted` / `Change it in the inspector instead.`
- **Delete edge**: toast `Connection removed` with `Undo`.
- **Duplicate node** (not trigger): copy at +40,+40 named `{name} (copy)`, new id, selected.
- Undo/redo: snapshot stack, max 60; empty stacks toast `Nothing to undo` / `Nothing to redo` (info). Undo/redo mark dirty. Publish clears both stacks.

**Keyboard shortcuts** (ignored while a dialog, command palette or sheet is open):
| Keys | Action | Active while typing in an input? |
|---|---|---|
| ⌘/Ctrl+S | Save draft | yes |
| ⌘/Ctrl+Z | Undo | no |
| ⌘/Ctrl+Shift+Z, ⌘/Ctrl+Y | Redo | no |
| ⌘/Ctrl+D | Duplicate selected step | no |
| Delete / Backspace | Delete selected step or connection | no |
| Escape | Cancel armed connection, else clear selection | no |
| Enter / Space on focused node | Select it | n/a |

### 3.4 Live traffic overlay (T5.7)
Toggle from More menu (default on). Per node over the last hour of runs of this flow (including test runs): count of step executions, failed count, runs currently at that node (active run cursor, or last step for `waiting`). Badge: `{n} live` (info) if any live, else count (danger if any failed, else secondary); hidden if zero. Tooltip `{n} executions in the last hour[, {f} failed][, {l} here now]`. Hot edges as above. Refreshes on live run updates.

### 3.5 Inspector
**Nothing selected (flow panel)**: overline `Flow`, heading = draft name.
- `Description` textarea (3 rows).
- Key/values: `Trigger` (kind icon + code name); `Retries` `{n}, exponential backoff`; `Timeout` `{n} min`; `Concurrency` `{n} runs`; `Idempotency` (mono expression).
- Button `Edit settings` (opens Flow settings).
- Two stat cards: `Runs, 24h`, `Success` (`x%`, rounded, `–`).
- `Recent runs`: last 5 runs of the flow (incl. test), each: status badge, run id (mono), relative time, link to run. Empty: `No runs yet. Use Test run to try the draft.`
- Footer: `Select a step to edit it. Shortcuts: ⌘S save draft, ⌘Z undo, ⌘D duplicate, Delete removes.`

**Connection selected**: overline `Connection`, heading `{from name} → {to name}`; `From port` `<code>{port}</code>`; `Runs` `Follows this path when “{from}” finishes[ with <code>{port}</code>].`; button `Remove connection`.

**Step selected**: header row: type icon tile + `{Type label} · {node id}`; actions (not on trigger) `Duplicate step` (title `Duplicate (⌘D)`), `Delete step`; `Close inspector` (x). Editable step name input (aria `Step name`; renames node live). Issues for this node listed first as alerts (error = circle-x red, warning = triangle-alert amber). Then per-type form. For record, http, message, code, agent: separator + `Retries for this step` number 0–10, placeholder `Flow default ({n})`, empty = inherit.

Per-type fields (label → control; hint):
- **trigger**: `Starts when` select: `A contract is called` / `An event is published` / `A webhook is received` / `A schedule fires`. Changing kind resets name (schedule → `schedule.<slug>`, cron `0 7 * * *`; contract → first contract; else empty) and renames node `{Kind}: {name|cron}`.
  - contract: `Contract` select `{name} v{version}`; hint `{risk badge} Callable by {agent names}.` or `Callable by people and API keys only.` (no selection: `Pick the contract agents will call.`); then schema preview table `Field` | `Type` with red `*` for required.
  - schedule: `Cron expression` (mono, placeholder `0 7 * * *`); hint = cron text: not 5 fields → `Needs 5 fields` (red); numeric minute+hour with `*` day and month → `Every day at HH:MM` / `Every weekday at HH:MM` (weekday `1-5`) / `Every week ({dow}) at HH:MM`; else `Custom schedule`.
  - event: `Event name` (mono, placeholder `guest.checkout.late_request`); hint `Any flow, agent contract, webhook or API call that publishes this name starts the flow.`
  - webhook: `Webhook event name`; hint `Endpoint: https://hooks.weirlabs.ai/in/{workspace}/{name with dots→dashes}`.
  - all: `Only when (optional)` (mono, placeholder `event.data.channel == "WhatsApp"`); hint `An expression on the event. Unmatched events are recorded but do not start a run.`
- **record**: `System` select `PMS` | `Work orders` | `CRM` | `Finance`; `Operation` `Get` | `Create` | `Update` | `Delete`; `Object` text; `Record key` mono, hint `Use {{event.data.field}} or {{steps["Step name"].field}}`.
- **http**: `Method` GET/POST/PUT/PATCH/DELETE; `URL` mono; `Connection` `None` | `SMS gateway` | `Payments` | `PMS API`, hint `Stored credentials. Secrets are never exposed to the canvas or to agents.`; `Body template` code textarea (5 rows).
- **message**: `Channel` `Same as conversation` | `WhatsApp` | `SMS` | `Email` | `Web chat`; `To` mono; `Message` textarea (4 rows).
- **code**: `TypeScript` code textarea (12 rows); hint `Runs in a V8 isolate: 128 MB, 10 s, no network except stored connections. Return value is checkpointed.`
- **agent**: `Agent` select, first option `Choose an agent`, options `{name} · {model}`; hint `{Provider}[ (provider not connected) in red] · knowledge: {n} sources · open agent` (link to agent). `Instruction for this step` textarea (4 rows). `Allowed decisions` mono, comma-separated; hint `Comma separated. The agent must return one; output is schema-validated before the checkpoint.`
- **knowledge**: fieldset `Sources` checkbox per workspace knowledge source (none: `No knowledge sources in this workspace.`); `Query` mono; `Chunks to return` number 1–20 (default 3).
- **condition**: `When the output of` select, first `Choose a step`, options = upstream non-trigger steps; hint `Only steps that run before this one are listed.` or (none) `Connect a step above this condition first.`; `Field` mono; `Equals` mono; if source is agent: `Possible values: {decision codes}`; then preview `steps["{name}"].{field} == "{value}"`.
- **delay**: `Wait for` mono, placeholder `15m, 2h, until arrival - 3d`; hint `Durable: survives deploys and restarts. Compressed to 8 seconds in this prototype.`
- **wait**: `Event to wait for` mono, placeholder `maintenance.dispatch.confirmed`; `Match on` `Same correlation ID` (correlationId) | `data.workOrderId` | `data.reservationId`; `Time out after` `5 min` | `30 min` | `2 hours` | `24 hours`, hint `This is how agents and flows await each other’s replies.`
- **approval**: `Title in the inbox`; `Who can decide` `Approver` | `Admin` | `Owner`; `SLA` `15 min` | `1 hour` | `4 hours` | `24 hours`; info alert (inbox icon) `Appears in the in-platform approvals inbox with the agent’s recommendation. Both branches are optional; with no <code>rejected</code> branch the run ends as rejected.`
- **emit**: `Event name` mono with datalist of workspace flow trigger names + contract names; hint `Will trigger: {active flows with this trigger name}, {agents subscribed}(agent)` or `Nothing listens to this event yet.`; `Topic (added to payload)` mono; note `Carries the run’s correlation ID and adds 1 to the hop count, so the gateway can stop loops.`

Text edits coalesce into one undo entry per 1.2 s; selects re-render canvas.

### 3.6 Validation (`validateFlow`, FR-64)
Triggered by `Validate`, issues badge, `Publish`, and (errors only) `Test run`. Not continuous. Issues = `{ level: error|warning, msg, node? }`.

| # | Level | Condition | Message (verbatim) | Node |
|---|---|---|---|---|
| 1 | error | trigger count ≠ 1 | `A flow needs exactly one trigger.` | – |
| 2 | error | non-schedule trigger without name | `The trigger has no event or contract.` | trigger |
| 3 | error | schedule cron not 5 fields | `The cron expression needs 5 fields.` | trigger |
| 4 | warning | node not reachable from trigger | `“{name}” is not connected to the trigger and will never run.` | node |
| 5 | error | no edge from trigger | `Connect the trigger to the first step.` | trigger |
| 6 | error | agent missing | `Choose an agent for this step.` | node |
| 7 | error | agent provider not connected | `{Agent} uses {Provider}, which is not connected.` | node |
| 8 | warning | agent not active | `{Agent} is paused.` | node |
| 9 | error | no decisions | `List at least one allowed decision.` | node |
| 10 | error | condition without source | `Choose which step this condition reads.` | node |
| 11 | error | condition source not upstream | `The condition reads a step that does not run before it.` | node |
| 12 | error | condition no value | `Set the value to compare with.` | node |
| 13 | warning | condition branch unconnected (per port) | `The true branch is not connected; the run will end there.` / `The false branch …` | node |
| 14 | error | approval without `approved` edge | `Connect the approved branch.` | node |
| 15 | error | emit event invalid (FR-21 regex) | `Emit needs a valid event name, e.g. guest.reply.requested` | node |
| 16 | error | emit event == flow trigger name | `This step emits the event that triggers this flow, which would loop.` | node |
| 17 | error | wait event invalid | `Set the event to wait for.` | node |
| 18 | error | http URL not `https://x.y` | `Use an https URL.` | node |
| 19 | warning | knowledge no sources | `No knowledge sources selected.` | node |
| 20 | error | contract trigger with risk `high` and no reachable approval node | `{contract name} is high risk: add a human approval step before any side effect.` | – |
| 21 | warning | duplicate step name | `Two steps are named “{name}”. Step names are durable checkpoint keys and must be unique.` | node |

**Validate result**: no issues → toast `No issues found` / `This flow is ready to publish.` Otherwise dialog: title `{n} error(s) to fix` or `Ready, with warnings`; desc `Publishing is blocked until errors are fixed. Warnings are advisory.` or `You can publish, but check these first.`; one alert per issue with link `Go to “{node name}”` (switches to canvas, selects node, centres it); footer `Close`.

### 3.7 Save draft / discard
- Save: toast `Draft saved` / `Unpublished changes are kept for your workspace. Publish to make them live.` (or `No changes since the last publish.` when clean).
- Discard: confirm title `Discard unpublished changes?`; desc `The canvas goes back to v{n}. This can’t be undone.` (or `the last saved state` for unpublished flows); confirm `Discard changes` (danger). Toast `Changes discarded`.

### 3.8 Test run (FR-67)
Dialog (wide) title `Test run`; desc `Runs the current {draft|v{n}} with your payload. Test runs never fail randomly, do not publish emitted events, and are labelled “test” everywhere.`
- If draft has errors: warning alert `{n} error(s) in the draft` / `The run may stop at a broken step. Validate to see them.` (does not block).
- `Trigger payload` code textarea (12 rows), prefilled sample: contract trigger → one key per contract field (number → 160, enum → first option, known keys get sample values, else `Example {key}`); known events have fixed samples (`maintenance.dispatch.requested`, `guest.reply.requested`, `pms.booking.created`); otherwise `{ reservationId, guestName }` from the first sample guest (`Amelia Hart`, `AA-24811`).
- Invalid JSON: `Not valid JSON: {parser error}`.
- Footer `Cancel`, `▶ Start test run`.
- Behaviour: creates an event (`test: true`, source human `{user} (test)`, check `Test run` ok `Sent from the builder; gateway checks are simulated`), starts a run on a snapshot of the current draft (nodes, edges, settings) with `flowVersion: 'draft'`, `test: true`. Emit steps output `dryRun: true` and log `Test run: event not published (dry run)`. Toast `Test run started` / `{run id}. Watch it move across the canvas.` with action `Open run`.

### 3.9 Publish (FR-66)
1. Runs validation. Errors → dialog `Fix errors before publishing`, desc `Published versions are immutable, so they must be valid.`, error list with go-to links, `Close`.
2. Otherwise dialog title `Publish v{n+1}`; desc: draft flow `This makes the flow active: matching events will start runs.`; else `New runs use v{n+1}. {k run(s) in flight stay pinned to v{n}.|No runs are in flight.}`
   - `Changes` list: `Added {name}` (green), `Removed {name}` (red), `Changed {name}` (cfg/name/type differ ignoring x,y), `Connections changed`, muted `Moved {n} step(s) on the canvas`, `Name, description, trigger or settings changed`; none → `No changes to steps`.
   - Warnings alert: `{n} warning(s): {all messages joined}`.
   - `Change note` textarea (2 rows), placeholder `What changed and why. Shown in version history and on the ledger.`; < 3 chars → `Add a short change note.`
   - Footer `Cancel`, `Publish v{n+1}`.
3. On publish: version +1; status draft → active, paused stays paused; version entry `{ v, at, by, note, def }`; ledger `flow.published` summary `{name} v{n} published by {user}: {note}`, payload `{ version, nodes: count, definitionHash }`. Dirty cleared, undo/redo cleared. Toast `v{n} is live` / `New runs use this version. The publish is recorded on the ledger.`

### 3.10 Version history sheet (FR-68)
Sheet title `Version history`; subtitle `{name} · runs pin to the version they started on`. Rows newest first: badge `v{n}` (success for latest, outline else); note (500 weight); `{by} · {date time} · {n run(s)} in the demo window`; right side: latest → badge `Live`; older with definition → button `Restore to draft`; older without definition → muted `Archived` (tooltip `Seeded history: definition archived`). Empty: icon history, `Not published yet`, `Publish the draft to create v1.`
Restore: replaces draft with that definition (undoable), toast `v{n} restored as a draft` / `Publish to make it live again as a new version.`

### 3.11 Flow settings dialog
Title `Flow settings`; desc `Applies to every run of this flow. Saved into the draft; publish to make live.` Fields (2-col grid):
- `Retries per step` number 0–10, hint `Exponential backoff from 1 s`
- `Run timeout (minutes)` number ≥ 1
- `Concurrency limit` number 1–1000, hint `Extra runs queue`
- `On failure` select `Notify workspace admins` | `Notify flow owner only` | `Do nothing` (not saved anywhere)
- `Idempotency key` mono, hint `Expression evaluated on the trigger event. Duplicate keys within the policy window are dropped.`
Footer `Cancel`, `Save to draft`. Invalid → toast `Check the values` / `Retries 0 to 10, timeout and concurrency at least 1, and an idempotency key.` Success toast `Settings saved to draft`.

### 3.12 Code view (FR-63, T5.6)
Info banner: `Same definition, as TypeScript` / `Generated from the canvas. Edit with the SDK and run <code>weir push</code>; the change appears here as a new draft for review.` Button `Copy` (toast `Code copied`). Read-only highlighted `<pre>` (comments, strings, keywords, `step/flow/contract/event/webhook/cron` calls).

Generator (`genCode`) output shape:
```ts
import { flow, contract, event, webhook, cron } from "@weir/sdk";

// {name} · {v{n}[ + unpublished changes] | draft}
// {desc}            (only if set)
export default flow({
  id: "{flowId}",
  name: "{name}",
  trigger: contract("x") | event("x") | webhook("x") | cron("m h d M w"),
  retries: {n},
  timeout: "{n}m",
  concurrency: {n},
  idempotencyKey: (event) => {idem expression},
}, async ({ event, step }) => {
  ...steps
});
```
Walks from trigger's first edge, 2-space indent. Variable = camelCase of step name (non-alphanumerics → space; fallback `step`).
- record: `const v = await step.record("Name", { system: "PMS", op: "get", object: "Reservation", key: event.data.reservationId });` (template `{{ x }}` unwrapped to expression, otherwise JSON string)
- http: `const v = await step.http("Name", { method: "POST", url: "...", connection: "Payments" });` (body not emitted)
- message: `await step.message("Name", { channel: "...", to: ... });`
- code: `const v = await step.run("Name", async () => {` + body lines (export/closing removed) + `});`
- agent: `const v = await step.agent("Name", {` / `agent: "ag_x", // Agent name` / `instruction: "...",` / `decisions: ["a", "b"],` / `});`
- knowledge: `const v = await step.retrieve("Name", { sources: [...], query: ..., topK: 3 });`
- delay: `await step.sleep("Name", "15m");`
- wait: `const v = await step.waitForEvent("Name", { event: "...", match: "...", timeout: "..." });`
- emit: `await step.emit("Name", { name: "...", data: { ...event.data[, topic: "..."] } });`
- condition: `if ({srcVar}.{field} === "{value}") {` true branch `} else {` false branch `}`
- approval: `const v = await step.approval("Name", { title: "...", role: "...", sla: "..." });` `if (v.approved) {` approved branch `} else {` rejected branch or `return step.reject("Rejected by approver");` `}`
- Revisiting a node on the current path: `// loops back to "{name}"`.

### 3.13 Definition view
Info banner: `The versioned definition` / `Canvas and SDK both compile to this object. Publishing stores it immutably; runs pin to the version they started on.` Button `Copy` (toast `Definition copied`). Pretty JSON of `{ id, name, version (current +1 if dirty or draft), status ('draft' if dirty), trigger, settings, nodes, edges }`.

---

## 4. Seed flows (data.js)

Settings shape `{ retries, timeout (min), concurrency, idem }`. Edges `{id: from-to, from, to, port}`. All triggers at (400,40). Node IDs `n1…`.

| ID | WS | Name | Status / v | Trigger | Settings r/t/c/idem |
|---|---|---|---|---|---|
| f_checkin | arvel | Early check-in request | active v7 | contract `guest.checkin.early_request` (c_checkin, medium) | 3/30/20/`event.data.reservationId + event.data.requestedTime` |
| f_maint | arvel | Maintenance triage | active v4 | contract `guest.issue.report` (c_issue, low) | 3/60/10/`event.data.reservationId + event.data.category` |
| f_dispatch | arvel | Contractor dispatch | active v3 | event `maintenance.dispatch.requested` | 4/30/10/`event.id` |
| f_reply | arvel | Guest reply | active v5 | event `guest.reply.requested` | 3/10/50/`event.id` |
| f_refund | arvel | Refund request | active v2 | contract `billing.refund.request` (c_refund, high) | 2/1440/5/`event.data.reservationId + event.data.amount` |
| f_welcome | arvel | New booking welcome | active v2 | webhook `pms.booking.created` | 3/20160/50/`event.data.reservationId` |
| f_late | arvel | Late check-out request | draft v0 | event `guest.checkout.late_request` | 3/30/20/`event.data.reservationId` |
| f_dk_issue | ndk | Maintenance triage (DK) | active v1 | contract `guest.issue.report` (c_dk_issue) | 3/60/10/`event.id` |
| f_digest | ndk | Daily occupancy digest | active v2 | schedule `schedule.daily_digest` cron `0 7 * * *` | 2/15/1/`date` |
| f_quote | ngn | Supplier quote | active v1 | contract `ngn.quote.request` (c_quote, medium) | 3/240/10/`event.data.clientId + event.data.moveIn` |

Descriptions:
- f_checkin `Applies the arrival policy, gets sign-off when a fee or review is needed, updates the PMS and hands back to Guest Experience.`
- f_maint `Classifies a reported fault, raises a work order, asks the dispatch flow for a contractor and waits for the confirmation.`
- f_dispatch `Listens for dispatch requests, picks the approved contractor and slot that meets the SLA, books them and confirms back.`
- f_reply `Any flow can ask Guest Experience to write to a guest. The agent composes the reply in house tone and sends it on the guest's channel.`
- f_refund `Calculates the eligible amount, gets a policy recommendation, and only moves money after Finance approves.`
- f_welcome `When the PMS creates a booking, enrich it and ask Guest Experience to send a welcome three days before arrival.`
- f_late `Draft: mirror of early check-in for departures. Not published yet.`
- f_dk_issue `Copenhagen fault handling.`; f_digest `Every morning: query occupancy, summarise, email the team.`; f_quote `Shortlist suppliers for a relocation brief, account manager approves, quote is published to the client portal.`

Nodes (id type `name` (x,y) cfg) and edges:
- **f_checkin**: n1 trigger `Contract: guest.checkin.early_request`; n2 record `Look up reservation` (400,180) PMS Get Reservation `{{event.data.reservationId}}`; n3 code `Check apartment readiness` (400,320) `const res = steps["Look up reservation"]; const hk = await housekeeping.status(res.unit); return { ready: hk.cleaned, eta: hk.eta };`; n4 agent `Apply early check-in policy` (400,460) ag_ops, task `Decide the early check-in request using the policy. Return approve_free, approve_with_fee or needs_review with the clause.`, decisions approve_free/approve_with_fee/needs_review; n5 condition `Approved free?` (400,600) n4.decision == approve_free; n6 approval `Duty manager sign-off` (700,740) Approver, 15 min, `Early check-in needs sign-off`; n7 record `Update arrival time` (400,880) PMS Update Reservation; n8 emit `Hand back to Guest Experience` (400,1020) `guest.reply.requested` topic `early_checkin`; n9 emit `Reply with decline` (760,1020) `guest.reply.requested` topic `early_checkin_declined`. Edges: n1→n2→n3→n4→n5; n5 true→n7; n5 false→n6; n6 approved→n7; n6 rejected→n9; n7→n8. Versions: v7 6d Priya Shah `Sign-off only when not free`; v6 19d Morgan West `Moved policy decision to Operations Policy agent`; v5 33d Morgan West `Added readiness check`.
- **f_maint**: n2 agent `Classify severity` ag_maint `Classify the fault as urgent, standard or cosmetic using the SLA.` (urgent, standard, cosmetic); n3 record `Create work order` Work orders Create `Work order` key `{{event.data.unit}}`; n4 emit `Request contractor dispatch` `maintenance.dispatch.requested`; n5 wait `Await dispatch confirmation` `maintenance.dispatch.confirmed`, correlationId, 30 min; n6 emit `Ask Guest Experience to update guest` `guest.reply.requested` topic `maintenance`. Linear. Versions v4 14d Lena Madsen `Await confirmation instead of polling`; v3 40d Morgan West `Severity by agent`.
- **f_dispatch**: n2 knowledge `Look up SLA and contractors` [ks_sla] `{{event.data.category}} {{event.data.severity}}` top 3; n3 agent `Choose contractor and slot` ag_maint `Pick the approved contractor and the earliest slot inside the SLA.` (booked); n4 http `Book contractor by SMS` POST `https://api.sms-gateway.example/v1/messages` conn `SMS gateway`; n5 emit `Confirm dispatch` `maintenance.dispatch.confirmed`. Linear. v3 14d Lena Madsen `Emits confirmation event`; v2 41d Morgan West `SMS booking`.
- **f_reply**: n2 knowledge `Retrieve tone and policy` [ks_handbook, ks_checkin] `{{event.data.topic}}` top 3; n3 agent `Compose reply` ag_guest `Write the reply to the guest about the outcome in the event. Under 80 words, one next step.` (composed); n4 message `Send on guest's channel` Same as conversation, to `{{event.data.conversationId}}`, template `{{steps["Compose reply"].text}}`. v5 10d Priya Shah `Channel follows the conversation`; v4 30d Morgan West `Tone retrieval`.
- **f_refund**: n2 code `Calculate eligible refund` `const nights = await pms.unusedNights(event.data.reservationId); return { eligible: nights.value * 0.5, nights: nights.count };`; n3 agent `Assess against refund policy` ag_rev `Recommend full, partial or decline with clause and amount.` (recommend_full, recommend_partial, recommend_decline); n4 approval `Finance approval` Approver, 4 hours, `Refund needs Finance approval`; n5 http `Issue refund via payment provider` (260,600) POST `https://api.payments.example/v1/refunds` conn Payments; n6 emit `Tell guest refund is approved` (260,740) topic `refund_approved`; n7 emit `Tell guest refund is declined` (600,600) topic `refund_declined`. Edges n1→n2→n3→n4; approved→n5→n6; rejected→n7. v2 8d Morgan West `Finance approval on every refund`; v1 30d Morgan West `First version`.
- **f_welcome**: n1 `Webhook: pms.booking.created`; n2 code `Enrich booking` `const b = event.data; return { firstName: b.guestName.split(" ")[0], nights: b.nights, arrival: b.arrival };`; n3 delay `Wait until 3 days before arrival` `until arrival - 3d`; n4 emit `Ask Guest Experience to welcome` `guest.reply.requested` topic `welcome`. v2 21d Priya Shah `Welcome goes through Guest Experience`.
- **f_late**: n1 `Event: guest.checkout.late_request`; n2 record `Look up next arrival` PMS Get `Next arrival` key `{{event.data.unit}}`. No versions.
- **f_dk_issue**: n2 agent `Classify severity` ag_dk `Classify as urgent, standard or cosmetic.`; n3 record `Create work order`; n4 message `Notify caretaker` SMS to `Caretaker rota` template `New {{severity}} fault in {{unit}}`. v1 20d Lena Madsen `First version`.
- **f_digest**: n1 `Schedule: 07:00 daily`; n2 code `Query occupancy` `export default async () => pms.occupancy({ date: today() })`; n3 agent `Summarise for the team` ag_report `Five bullet digest.` (written); n4 message `Email the team` Email to `ops-cph@nqg.example` template `{{steps["Summarise for the team"].text}}`. v2 9d Lena Madsen `Moved to 07:00`.
- **f_quote**: n2 knowledge `Search supplier directory` [ks_ngn] `{{event.data.city}} {{event.data.budget}}` top 8; n3 agent `Shortlist three suppliers` ag_source `Shortlist three with trade-offs.` (shortlisted); n4 approval `Account manager approval` Approver, `2 hours`, `Quote ready for review`; n5 emit `Publish quote to client portal` `ngn.quote.ready`. Edges linear, n4 approved→n5. v1 12d Morgan West `First version`.

`updated` = latest version date, else created. Referenced agents: ag_ops Operations Policy (google gemini-2.5-pro), ag_maint Maintenance Coordinator (openai gpt-5-mini), ag_guest Guest Experience (anthropic claude-sonnet-5-5), ag_rev Revenue and Billing (anthropic claude-haiku-5-5), ag_dk Guest Experience DK (openai gpt-5), ag_report Operations Reporter (google gemini-2.5-flash), ag_source Supplier Sourcing (anthropic claude-sonnet-5-5).

Sample test payload values: reservationId `AA-24811`, guestName `Amelia Hart`, requestedTime `12:30`, unit `Shoreditch 4.12`, conversationId `conv_test_1`, clientId `CL-2201`, city `Amsterdam`, moveIn `2027-01-15`; `maintenance.dispatch.requested` → `{ workOrderId: 'WO-5555', unit, category: 'heating', severity: 'urgent', conversationId }`; `guest.reply.requested` → `{ topic: 'early_checkin', decision: 'approve_free', requestedTime: '12:30', guestName, reservationId, unit, conversationId }`; `pms.booking.created` → `{ reservationId: 'AA-25901', guestName, unit, arrival: '12 Dec 2026', nights: 4 }`.

---

## 5. Ledger entries written from this area
| Type | Summary | Payload |
|---|---|---|
| flow.published | `{name} v{n} published by {user}: {note}` | `{ version, nodes, definitionHash }` |
| flow.paused | `{name} paused by {user}` | `{ version }` |
| flow.resumed | `{name} resumed by {user}` | `{ version }` |
| flow.deleted | `{name} deleted by {user}` | `{ version }` |
Create, duplicate, save draft, settings change and discard write nothing.
