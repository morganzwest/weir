# Prototype notes: Agents, Playground, Contracts, Knowledge

Source: `docs/prototype/js/pages-agents.js` (plus the helpers it calls in `core.js`, `sim.js`, `data.js`). SPEC IDs: FR-30..34 (contracts), FR-40..48 (agents), FR-50..55 (knowledge). Plan tasks: T3.2, T3.5..T3.10.
All copy below is verbatim from the prototype. `{x}` = interpolated value. SPEC wins on conflict (see "Discrepancies" at the end).

Routes (hash in prototype; production per CONVENTIONS §9): `#agents` -> `/agents`, `#agent-{id}` -> `/agents/[id]`, `#contracts`, `#contract-{id}`, `#knowledge`. Sidebar group "Build": Flows, Agents (icon `bot`), Contracts (`scroll-text`), Knowledge (`book-open`). Breadcrumbs: `Agents > {agent name}`, `Contracts > {contract name}`.

Shared helpers
- Status badge (icon + word): `active` "Active" (success, circle-dot), `paused` "Paused" (secondary, pause), `indexed` "Indexed" (success, check), `indexing` "Indexing" (info, spinning loader), `connected` "Connected" (success, plug-zap), `disconnected` "Not connected", `failed` "Failed" (danger, circle-x), `accepted` "Accepted", `blocked` "Blocked" (danger, shield-alert).
- Risk badge: "Low risk" (success), "Medium risk" (warning), "High risk" (danger).
- Empty state = icon, h3 title, one sentence, optional primary button.
- Money: `£0.00` (2 dp) for spend/budget; `£0.0000` (4 dp) for per-turn and per-step cost.
- Every mutating action writes a ledger entry; actor `{kind:'human', id, label: user name}`.
- No role gating anywhere in these pages (see discrepancies).
- No page-specific keyboard shortcuts. Forms submit on Enter (chat input, "Add" subscription, "Retrieve"). Global Cmd/Ctrl+K palette lists agents (label = name, right text = model) and action "Create an agent".

---

## 1. Agents list (`/agents`)

Page header
- Title "Agents". Description: "Vendor-agnostic agents that read knowledge, answer people, and trigger processes only through the contracts they are granted."
- Primary button: `+ New agent` (opens New agent dialog).

Empty state (no agents in workspace)
- Icon `bot`, title "No agents yet", text "An agent has a purpose, a model from any connected provider, knowledge it can read and contracts it may call.", button `+ Create an agent`.

Body: 3-column card grid (whole card is a link to the agent page). Per card:
| Region | Content |
|---|---|
| Header | Agent avatar (blue, `bot`), name, sub-line `{provider name} · {model}` (model in `code`), status badge right |
| Body | Purpose (small muted, min-height 42px); chips: one per subscribed event (icon `zap`, event name) then one per granted contract (icon `scroll-text`, contract name) |
| Footer left | `{n} turns · {m} flow steps today` (turns and agent steps in the last 24 h) |
| Footer right | Spend progress bar (130px) + `£{spend}`; bar class `warn` when >70% of daily budget, `bad` when >90%; width capped at 100% |

Live: grid re-renders on live updates.

### New agent dialog (wide)
- Title "New agent". Description "Pick any connected provider. You can switch models later without touching the flows that use this agent."
- Fields:
| Label | Control | Placeholder / default | Notes |
|---|---|---|---|
| Name | text, autofocus | "e.g. Housekeeping Coordinator" | |
| Model | select with optgroups per provider; optgroup label `{provider}` or `{provider} (not connected)`; options of disconnected providers disabled | first enabled | Under field if no connected provider: "Connect a model provider in Settings first." |
| Purpose | textarea 2 rows | "What this agent is for, in one or two sentences" | |
| Listens to (optional) | text mono | "guest.message.received" | Hint "Events that start a conversation turn for this agent." Single event at creation |
| Daily budget (£) | number min 1 | 10 | |
| Contracts it may call (fieldset legend) | checkbox per contract in workspace: `code` name + risk badge | | Empty: "No contracts in this workspace yet." |
- Footer: `Cancel` (outline), `Create agent`.
- Validation (single error line under form, first failure wins):
  - name < 3 chars: "Name needs at least 3 characters."
  - no model: "Choose a model from a connected provider."
  - Listens to not matching `^[a-z0-9_]+(\.[a-z0-9_]+)+$`: "Listens to must be an event name like guest.message.received"
- Created agent defaults: status `active`, temperature 0.3, maxTokens 2000, knowledge none, purpose fallback "No purpose written yet.", system prompt `You are {name}. {purpose}`.
- Note: no high-risk confirmation in this dialog even if a high-risk contract is ticked.
- On success: ledger `agent.created` summary `{name} created on {model} by {user}`, payload `{model, contracts}`; navigate to the agent page; toast "Agent created" / "Add knowledge and test it in the playground." (ok).

---

## 2. Agent page (`/agents/[id]`)

Not found: icon `bot`, "Agent not found", "It may have been deleted.", button "Back to agents".

Header
- Large avatar, `h1` name + status badge.
- Sub-line: `{provider name} · {model} · £{spend} of £{dailyBudget} today`.
- Buttons: `Pause` (icon pause) when active / `Activate` (icon play) when paused (outline); overflow `…` button (aria-label "More agent actions").
- When paused, warning alert above tabs: title "Paused", text "The agent ignores new events and flow steps that use it fail validation until it is activated."

Tabs (underline tabs; selection remembered in UI state):
| Tab | Label | Shown when |
|---|---|---|
| playground | "Playground" | Only if agent subscribes to `guest.message.received`; it is then the default tab |
| config | "Configuration" | Always; default when no playground |
| access | "Access and knowledge" | Always |
| activity | "Activity" | Always |

### 2.1 Pause / activate confirmation
| | Pause | Activate |
|---|---|---|
| Title | `Pause {name}?` | `Activate {name}?` |
| Body | "It stops taking conversation turns, and flow steps that use it will fail and retry until it is active again." | "It resumes handling events and flow steps immediately." |
| Confirm button | "Pause agent" | "Activate" |
| Ledger | `agent.paused`, "{name} paused by {user}" | `agent.activated`, "{name} activated by {user}" |
| Toast | "Agent paused" / {name} | "Agent active" / {name} |

### 2.2 Overflow menu (right aligned)
1. "Duplicate" (icon copy): clones the agent incl. contracts/knowledge/subscriptions, name `{name} (copy)`, navigates to it, toast "Agent duplicated". (No ledger entry, contract side not updated.)
2. "View on ledger" (icon book-lock): opens Ledger, Entries tab, search prefilled with agent name.
3. separator
4. "Delete agent" (danger, icon trash-2): confirm dialog
   - Title `Delete {name}?`
   - Body if used by flows (agent nodes referencing it): "**Used in {n} flow(s):** {flow names comma separated}. Those steps will fail validation until you choose another agent." Otherwise: "Past turns and ledger entries are kept for audit."
   - Confirm "Delete agent" (danger). Not typed confirmation.
   - Effect: removes agent, ledger `agent.deleted` "{name} deleted by {user}", navigate to Agents, toast "Agent deleted" / {name}.

### 2.3 Playground tab (FR-46, T3.10)
Layout: two columns (1.3fr / 1fr).

Left column, chat card
- Header row: small agent avatar, agent name (bold), muted "· live on the real bus"; right: ghost button `+ New conversation` (starts a fresh conversation ID, clears messages).
- Log (`aria-live="polite"`, auto-scrolls to bottom).
- Empty log: icon message-square, "Talk to {agent name} as a guest. Ask for an early check-in, report a fault or ask for a refund, and watch it trigger real processes."
- Input placeholder `Message as {guest name}…`, aria-label "Message"; send button icon `send` aria-label "Send".
- Suggestion chips below the card (click = fill input and send):
  - Arvel workspace: "Can we check in early at 12:30?", "The heating isn't working and it's freezing.", "We left a night early because of a family emergency. Can we get a refund?", "Can you extend our stay by two nights?", "Where can I find the Wi-Fi password?"
  - Nordly Apartments (ndk) workspace: "Radiatoren i stuen virker ikke.", "Where is the nearest metro?"

Message kinds in the log
| Kind | Rendering |
|---|---|
| user | right bubble, text |
| bot | left bubble, text; optional meta line `{model} · {tokens} tokens · £{cost 4dp}` |
| tool | full-width row: icon, text, optional link, timestamp `HH:mm:ss` right |
| typing | three-dot bubble, aria-label "Agent is thinking" |

Tool/bot messages emitted during a chat (in order):
1. Inbound blocked by gateway: icon shield-alert, `Gateway blocked the message: {reason}`.
2. Retrieval: icon book-open, `Retrieved {n} chunks: {title} ({score}), …`.
3. Contract call accepted: icon zap, `Called contract {name}. Gateway accepted event {eventId} and started {flow names | "no flows"}.` link "Watch the run" -> first run.
4. Contract call blocked: icon shield-alert, `Gateway blocked {name}: {reason}` (no link).
5. Agent reply (bot) with meta line.
6. Approval raised in the chain: icon user-check, `{flow name} is waiting for {step name}. Approve or reject it in the approvals inbox to let the run continue.` link "Open approvals".
7. Run in the chain failed: icon circle-x, `{flow name} failed: {error}. You can retry it from the run page.` link "Open" -> run.
8. Final reply from the Guest reply flow (bot): text = the compose step's output text (fallback "Reply sent."), meta `Composed by run {runId} (Guest reply flow) after the chain completed`.

Send behaviour
- Empty input ignored. If agent paused: toast "Agent is paused" / "Activate it to test in the playground." (bad), message not sent.
- Publishes `guest.message.received` with data `{conversationId, channel: 'Web chat', guestName, reservationId, unit, message}`, source `{kind:'channel', label:'Web chat (playground)'}`, same correlation ID for the whole conversation (first message creates it), meta `{playground: true, conv}`.
- Turn is processed by this agent only (other agents subscribed to the same event are suppressed; prototype-only).

Right column
- Card "Acting as guest": select (small), options `{name} · {reservation} · {unit}`; changing it updates the input placeholder. Hint: "Messages arrive as `guest.message.received` from the web chat channel. Approvals raised here wait for you in the inbox."
- Card "Behind the scenes", description "Every event, agent turn and run for this conversation". Body = causation trace for the conversation's correlation (shared trace component, T2.9), live. Before first message: "Send a message to see the chain: the inbound event, the agent’s turn, any contract it calls, the flows that run, and the reply coming back."

### 2.4 Configuration tab (FR-40, FR-42)
Two-column layout (main + side). Main card "Model and behaviour", description "Changes apply to the next turn or step. Flows that use this agent do not need to change."
| Label | Control | Constraint / hint |
|---|---|---|
| Name | text | ≥ 3 chars |
| Model | grouped select as in New agent; current provider/model selected; disconnected providers' options disabled | |
| Purpose | single-line text | |
| System prompt | textarea 7 rows | Hint "Versioned. The prompt digest is written to the ledger with every decision." |
| Temperature `{value}` | range 0..1 step 0.1, label shows live value | |
| Max tokens per call | number 256..32000 | |
| Daily budget (£) | number min 1 | |
- Footer: `Reset` (outline, discards edits), `Save changes`.
- Errors: "Name needs at least 3 characters." / "Max tokens must be between 256 and 32,000." / "Budget must be at least £1."
- Save: ledger `agent.updated` summary `{name} configuration updated by {user}` + ` (model {old} → {new})` when model changed; payload `{before:{model,temp,budget,promptHash}, after:{…}}`. Toast "Agent saved" with body `Now running on {model}. No flow changes needed.` when model changed, else "Changes apply to the next turn."

Side column
- Card "Vendor-agnostic by design": "Agents talk to models through adapters. Contracts are exposed as tools in each provider’s native format, so switching from {provider} to another provider changes nothing in your flows, contracts or ledger." + chips (icon plug-zap) for each connected provider.
- Card "Usage today": meter "Spend" `£{spend} of £{budget}` with progress bar; note "At 100% the gateway blocks further contract calls from this agent until midnight, and the block is recorded on the ledger."

### 2.5 Access and knowledge tab (FR-32 from agent side, FR-40)
Two columns. All three cards are edited locally and persisted by one button at the bottom right: `Save access`.

Card "Contracts it may call", description "The only way this agent can make anything happen. Exposed to the model as tools."
- Row per workspace contract (switch): `code` name, `v{version}`, second line `{title} · approval: {approval policy}`, risk badge right.
- Empty: "No contracts yet. Create one." (link to Contracts).

Card "Knowledge it can read", description "Retrieved chunks are recorded with every decision."
- Row per workspace source (switch): name; second line "Uploaded documents" | "Plugin: {plugin}" | "Live retrieval tool: {plugin}", plus ` · {n} chunks` when chunk count known.
- Empty: "No knowledge sources."

Card "Listens to", description "Events that start a turn for this agent"
- Chips per subscribed event with remove button (aria-label `Stop listening to {event}`). Empty: "Only used inside flows."
- Inline form: input mono placeholder "event.name" (aria-label "Event to listen to") + `Add` (outline, small). Invalid name toast: "Use an event name" / "For example guest.message.received" (bad). Duplicates ignored.

Save access
- If any newly granted contract is high risk: confirm dialog title "Grant a high-risk contract?", body "`{names}` can move money or change bookings. Make sure its flow has a human approval step before any side effect.", confirm "Grant access" (danger).
- Persists contracts, knowledge, subscriptions; keeps contract-side grant list in sync.
- Ledger `agent.permissions` summary `{name} access changed by {user}: granted {names}; revoked {names}` (or `knowledge or subscriptions` if no contract change); payload `{contracts, knowledge, subscribes}`.
- Toast "Access saved" / "Recorded on the ledger."

### 2.6 Activity tab (FR-47)
Two cards side by side; both live.

Card "Conversation turns", description `{n} in 24 hours`. Table (last 40, newest first), rows clickable -> event detail sheet for the triggering event:
| Time (`HH:mm:ss`, mono) | Message (truncated 260px) | Outcome | Cost (right, £4dp) |
Outcome badges: "Answered" (secondary) | `{contract name}` (agent-blue badge, icon zap) when contract called | "Blocked" (danger) when contract call blocked.
Empty: "No conversation turns. This agent only works inside flows."

Card "Flow steps", description "Decisions made inside durable runs". Table (last 30, newest first), rows link to the run:
| Time | Flow and step (flow name, step name muted) | Decision (`code` decision or status badge) | Cost |
Empty: "Not used in any flow steps yet."

---

## 3. Agent turn behaviour (simulated; real runtime is FR-43, T3.8)

Routing: on an accepted event, each active agent in the workspace subscribed to the event name gets a turn (delay 1.1–2.4 s in sim). A paused agent's queued turn is dropped.

Turn record: `{id: turn_…, agentId, ts, eventId, correlationId, message, intent, retrieved[], tokensIn, tokensOut, cost, model, action: 'answered'|'called_contract'|'contract_blocked', contract, callEvent, reply}`.

Contract call publishes with `source {kind:'agent', id}`, same correlation, `causationId = triggering event`, `hop + 1`, `meta.viaTurn = turnId`; idempotency key `{contract}:{conversationId}` outside playground, none inside playground.

Ledger `agent.turn`: summary `{agent} answered from knowledge ({chunk titles})` | `{agent} called {contract}` | `{agent} was blocked calling {contract}`; payload `{message, intent, retrieved (chunk IDs), action, contract, reply, model, tokens}`.

Canned replies (prototype stand-in for the model; `{first}` = guest first name). Useful as fixtures for the fake adapter:
| Intent | Contract | Reply if accepted | Reply if blocked |
|---|---|---|---|
| early | `guest.checkin.early_request` {reservationId, guestName, requestedTime HH:MM, reason=message, conversationId} | "Thanks {first}! I've asked our operations team about checking in at {time}. I'll message you here as soon as it's confirmed." | "Thanks {first}, I've noted your request and a member of the team will confirm shortly." |
| issue | `guest.issue.report` {reservationId, guestName, unit, category, description, conversationId} (DK: no guestName/category) | "I'm sorry about that, {first}. I've reported it to maintenance and will update you with a time shortly." | "I'm sorry about that, {first}. I've flagged it to the team directly." |
| refund (only if granted) | `billing.refund.request` {…, amount, currency 'GBP', reason} | "I'm sorry to hear that, {first}. I've passed your refund request to our Finance team, who review every refund. I'll let you know their decision here." | "I've passed this to the team, {first}." |
| amend | `booking.amend` (not granted → blocked by Permission check) | "Done." | "I can't change bookings myself, {first}, so I've flagged this for our reservations team. They'll reply here within the hour." |
| general | none | `Hi {first}! {top chunk text}` or "Let me check that with the team." | |
| ngn brief (`ngn.client.request.received`) | `ngn.quote.request` | "Brief for {city} accepted. Quote preparation started." | "Could not start a quote: {reason}" |

---

## 4. Contracts list (`/contracts`) (T3.2)

- Title "Contracts". Description "Typed, versioned processes that agents and systems are allowed to trigger. An agent can only cause side effects through a contract it has been granted." Button `+ New contract`.
- Empty: icon scroll-text, "No contracts yet", "Define a contract to let agents and API clients trigger a process safely: name, input schema, risk tier and who may call it.", button `+ Create a contract`.
- Table (rows link to detail; `hide-sm` columns hidden on mobile):
| Contract | Risk | Callable by (hide-sm) | Flow (hide-sm) | Calls 24h (num) | Blocked (num, hide-sm) | Status |
|---|---|---|---|---|---|---|
| `code` name + `v{n}`, title below | risk badge | agent badges (blue, bot icon) or "People and API only" | flow name or "None" | count | count in red if > 0 else 0 | "Active" or "Deprecated" (paused style) |

### New contract / New version dialog (wide)
- New: title "New contract", desc "A contract is the only way an agent can make something happen. Keep it narrow and typed.", buttons `Cancel`, `Create contract`.
- New version: title `New version of {name}`, desc `Publishes v{n+1}. Callers using fields you remove will be refused by the gateway.`, buttons `Cancel`, `Publish v{n+1}`.
- Fields: Name (mono, placeholder "domain.noun.verb"; hint new "Lower case, dot separated", edit: read-only, hint "Names are permanent; publish a new version to change the schema."), Title (placeholder "Request late check-out"), Description "(shown to agents as the tool description)" textarea, Risk tier select Low/Medium/High (default Medium), Approval policy text (default "None"), Fields builder, Change note (version only, placeholder "What changed in this version").
- Field builder: header "Fields" + `+ Add field`; each row: name (mono, aria "Field name"), type select string|number|enum|boolean, "Required" checkbox, description (placeholder "Description" or "a | b | c" for enum), remove icon (aria "Remove field"). New contract starts with `reservationId`, string, required, "Reservation reference".
- Errors: "Name must be lower case and dot separated, e.g. guest.checkout.late_request" / "A contract with this name already exists in the workspace." / "Add a title." (title < 3) / "Add at least one field." / "Field names must be unique." / "Enum fields need options in the description, like a | b | c" / "Add a change note."
- Create: v1, status active, version note "First version"; ledger `contract.published` "{name} v1 created by {user}", payload `{schemaHash}`; go to detail; toast "Contract created" / "Grant it to an agent and build the flow it triggers." with action "New flow".
- New version: ledger `contract.published` "{name} v{n} published by {user}"; toast `v{n} published` / {name}.

## 5. Contract page (`/contracts/[id]`)
- Not found: "Contract not found", "It may have been removed.", "Back to contracts".
- Header: mono `h1` name, `v{n}` outline badge, risk badge, "Deprecated" badge if so; paragraph `{title}. {description}`. Buttons: `Call contract` (send icon, opens Send event dialog prefilled), `New version` (pencil), overflow (aria "More contract actions").
- Overflow: "Copy JSON Schema" (toast "Schema copied"); "Deprecate" / "Reactivate". Confirm: title "Deprecate contract?" body "The gateway refuses new calls and agents are told the tool is gone. Existing runs finish." confirm "Deprecate" (danger); or "Reactivate contract?" "Agents granted it can call it again." "Reactivate". Ledger `contract.deprecated` / `contract.reactivated`; toast "Contract deprecated|reactivated".
- Tabs: "Schema", "Access", "MCP and API", "Versions", "Recent calls".
  - Schema: card "Input fields" ("Validated by the gateway before anything runs") table Field | Type | Required (check or –) | Description; card "JSON Schema" with `Copy` (toast "Schema copied"). Schema: draft 2020-12, `title` = name, `type: object`, properties (enum -> `{type:'string', enum:[…]}`, else `{type, description}`), `required`, `additionalProperties:false`.
  - Access: card "Agents granted this contract" ("Every other agent is refused at the gateway, and the refusal is recorded.") with a switch per workspace agent (name, model). Granting high risk: confirm "Grant a high-risk contract?" body "{agent} will be able to call `{name}`. Its flow must keep a human approval step." confirm "Grant" (danger); cancelling leaves switch off. Revoke: no confirm. Ledger `contract.access` "{user} granted|revoked {contract} to|from {agent}"; toast "Access granted|revoked" / "{agent} · {contract}". Card "Risk and approval" key/values: Risk tier, Approval, Workspace rule "Flows for {tier}-risk contracts must include a human approval step (guardrails).", Runs: flow link + `v{n}` or "No flow yet. Calls are recorded but nothing runs."
  - MCP and API: card "MCP tool" ("Listed by the workspace MCP server for any MCP client") JSON `{name: dots→underscores, description: "{title}. {desc}", inputSchema}` + Copy ("Tool definition copied"); card "HTTP API" ("Same contract, same gateway, same ledger") curl to `/v1/contracts/{name}` with `Authorization: Bearer $WEIR_KEY`, `Idempotency-Key: {firstField}-123`, body of required fields (number → 100, else "…"); card "Native function calling" ("How adapters present it to each provider"): Anthropic `tools[].input_schema`, OpenAI `tools[].function.parameters`, Google `functionDeclarations[].parameters`, note "Generated from the one schema above, so the contract never drifts between vendors."
  - Versions: list, newest first: `v{n}` badge (current green), note, `{by} · {date time}`, "Current" badge on newest.
  - Recent calls: last 50 events with this name: Time | Caller (source label) | Key fields (first two `k=v`) | Status (+ reason). Row opens event sheet. Empty: icon zap, "No calls yet", "Calls from agents, the API and MCP clients appear here."

---

## 6. Knowledge (`/knowledge`) (FR-50..55, T3.6, T3.7)

- Title "Knowledge". Description "Documents and live sources agents can read. Built-in retrieval on your own index, plus plug-ins for systems you already use." Button `+ Add source`.
- Layout: main column (sources table) + side card "Test retrieval".
- Empty: icon book-open, "No knowledge yet", "Upload policies and handbooks, or connect SharePoint, Google Drive, Confluence or a database.", button `+ Add source`.
- Sources table:
| Source | Status | Chunks (num, hide-sm) | Used by (hide-sm) | Updated (hide-sm) | actions |
|---|---|---|---|---|---|
| name (500 weight); sub-line `Upload · {n} documents` / `Plug-in: {plugin} · {n} documents` / `Live tool: {plugin}`; thin progress bar while indexing | badge Indexed / Indexing / Connected | count or "–" | agent names or "No agents" | relative time | `…` (aria `Actions for {name}`) |
- Live: re-renders while any source is indexing.

Row menu
- Upload/plug-in: "Re-index now" (refresh-cw) -> status Indexing, toast "Re-indexing" / {name} (info). Live tool: "Test connection" (plug-zap) -> toast "Connection healthy" / `{plugin} responded in {n} ms`.
- "Search this source" -> sets Test retrieval scope to this source.
- separator, "Remove" (danger). Confirm title `Remove {name}?`; body if used: `{agent names} will lose access to it. Past decisions keep their recorded chunks on the ledger.` else "The index is deleted. This cannot be undone."; confirm "Remove source" (danger). Effect: deletes source and chunks, removes from agents, ledger `knowledge.removed` "{name} removed by {user}", toast "Source removed".
- Indexing completion: status Indexed, chunk count, ledger `knowledge.indexed` actor system "Indexer", summary "{name} indexed: {n} chunks"; toast "Indexing complete" / `{name}: {n} chunks`.

Test retrieval card
- Title "Test retrieval", description "See exactly which chunks an agent would get".
- Query input, default "Can I check in early?" (remembered). "Search in" select: "All sources in workspace" + each source with chunks. Button (full width) `Retrieve` (search icon).
- Empty query toast "Type a question first" (bad).
- Results: "Top {n} chunks by relevance" (k = 4), each: score badge mono (green > 0.7, amber > 0.5, grey otherwise), chunk title, text, source name. None: "No indexed chunks in this scope."

Add a knowledge source dialog (wide)
- Title "Add a knowledge source". Tabs "Upload files" | "Connect a plug-in". Footer `Cancel`, `Add source`.
- Upload: "Source name" (placeholder "e.g. Late check-out policy"; defaults to first file name without extension), "Files" (multiple; accept .txt,.md,.pdf,.docx,.html). Hint (prototype-only copy): "Text and Markdown are chunked for real in this prototype, so you can retrieve from them straight away. PDF and Word are simulated." No files: toast "Choose at least one file" (bad).
- Plug-in: 3-col radio cards: SharePoint (building-2, default), Google Drive (cloud), Confluence (book-open), Notion (file-text), Supabase (database), Website (globe). "Site, folder or URL" (mono, placeholder "https://nqg.sharepoint.example/sites/ops"). Note "You’ll be asked to sign in to the provider. Permissions are mirrored: agents only see documents the connection can see." Invalid URL toast "Enter the site or folder URL" / "It must start with https://". Name generated `{plugin}: {host/path first 3 segments}`. Toast `Signed in to {plugin}` / "Syncing documents…".

---

## 7. Seed data (NQG demo; T4.6 seed)

Workspaces: `arvel` "Arvel Apartments" (London), `ndk` "Nordly Apartments" (Copenhagen), `ngn` "Northquay Global Network" (relocation).

Providers: Anthropic (connected; claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5), OpenAI (connected; gpt-5, gpt-5-mini), Google Gemini (connected; gemini-2.5-pro, gemini-2.5-flash), Mistral (not connected; mistral-large, mistral-small), Azure OpenAI (not connected; "gpt-5 (deployment)").
Sim prices GBP per 1k in/out: sonnet .0024/.012, haiku .0008/.004, opus .012/.06, gpt-5 .001/.008, gpt-5-mini .0002/.0016, gemini-2.5-pro .001/.008, gemini-2.5-flash .00024/.002.

Agents
| id | ws | name | provider/model | temp | subscribes | contracts | knowledge | budget £ | max tokens |
|---|---|---|---|---|---|---|---|---|---|
| ag_guest | arvel | Guest Experience | anthropic/claude-sonnet-5-5 | .3 | guest.message.received | c_checkin, c_issue, c_refund | ks_handbook, ks_checkin, ks_rules, ks_refund | 40 | 4000 |
| ag_ops | arvel | Operations Policy | google/gemini-2.5-pro | 0 | – | – | ks_checkin | 15 | 1500 |
| ag_maint | arvel | Maintenance Coordinator | openai/gpt-5-mini | .2 | – | – | ks_sla | 20 | 2000 |
| ag_rev | arvel | Revenue and Billing | anthropic/claude-haiku-5-5 | 0 | – | – | ks_refund | 10 | 1500 |
| ag_dk | ndk | Guest Experience DK | openai/gpt-5 | .3 | guest.message.received | c_dk_issue | ks_dk | 25 | 4000 |
| ag_report | ndk | Operations Reporter | google/gemini-2.5-flash | .2 | – | – | ks_dk | 5 | 2000 |
| ag_source | ngn | Supplier Sourcing | anthropic/claude-sonnet-5-5 | .2 | ngn.client.request.received | c_quote | ks_ngn | 30 | 6000 |
Purposes and prompts (verbatim):
- ag_guest purpose "Front line for guest conversations on WhatsApp and web chat. Answers from the knowledge base and triggers processes through contracts." Prompt "You are the Guest Experience agent for Arvel Apartments in London. Be warm, brief and precise. Answer only from the knowledge sources you are given. When a guest needs something done (early check-in, a fault, a refund), call the matching contract instead of promising an outcome. Never share another guest's details."
- ag_ops "Applies the arrival and departure policy to requests and recommends an outcome with a reason." / "You apply Arvel's check-in and check-out policy. Return one decision: approve_free, approve_with_fee or needs_review, with a one-line reason citing the policy clause."
- ag_maint "Triages reported faults by severity and books the right contractor within the SLA." / "Classify faults as urgent, standard or cosmetic using the maintenance SLA. Choose a contractor from the approved list and propose the earliest slot that meets the SLA."
- ag_rev "Assesses refund requests against the cancellation policy and drafts a recommendation for Finance." / "Assess refund requests strictly against the cancellation and refund policy. Recommend full, partial or decline, with the clause and amount."
- ag_dk "Guest conversations for Nordly Apartments in Copenhagen, in Danish and English." / "You are the Nordly Apartments guest agent. Reply in the guest's language. Report faults through the guest.issue.report contract."
- ag_report "Writes the daily occupancy and arrivals digest for the Copenhagen team." / "Summarise occupancy, arrivals, departures and open maintenance in five bullet points for the morning briefing."
- ag_source "Reads client relocation requests and shortlists accommodation suppliers by budget, location and dates." / "Read the relocation brief. Shortlist three suppliers that meet budget, commute and dates, with the trade-offs of each."

Contracts
| id | ws | name | title | v | risk | approval | flow | granted |
|---|---|---|---|---|---|---|---|---|
| c_checkin | arvel | guest.checkin.early_request | Request early check-in | 3 | medium | When the policy agent does not approve it free | f_checkin | ag_guest |
| c_issue | arvel | guest.issue.report | Report a fault in an apartment | 2 | low | None | f_maint | ag_guest |
| c_refund | arvel | billing.refund.request | Request a refund | 1 | high | Always, by Finance | f_refund | ag_guest |
| c_amend | arvel | booking.amend | Amend a booking | 1 | high | Always | none | none |
| c_dk_issue | ndk | guest.issue.report | Report a fault (DK) | 1 | low | None | f_dk_issue | ag_dk |
| c_quote | ngn | ngn.quote.request | Prepare a supplier quote | 1 | medium | Account manager | f_quote | ag_source |
Fields (name, type, required, description):
- c_checkin: reservationId string req "Reservation reference, e.g. AA-24811"; guestName string req "As on the reservation"; requestedTime string req "HH:MM, 24-hour, London time" (sim also validates `^([01]\d|2[0-3]):[0-5]\d$`, error "requestedTime must be HH:MM"); reason string opt "Free text from the guest"; conversationId string req "Channel conversation to reply into". Desc "Ask operations to bring a guest's arrival forward. The flow checks readiness, applies policy and replies to the guest." Versions: v3 Priya Shah "Added requestedTime format check" (6 d ago); v2 Morgan West "Added conversationId so replies thread" (25 d); v1 Morgan West "First version" (60 d).
- c_issue: reservationId req "Reservation reference"; guestName opt; unit req "Building and apartment"; category enum req "heating | plumbing | electrical | appliance | wifi | other"; description req "In the guest's words"; conversationId req "Conversation to update". Desc "Log a fault a guest reports. Triage, work order and contractor dispatch happen in the maintenance flows." Versions v2 Lena Madsen "Category is now an enum"; v1 Morgan West "First version".
- c_refund: reservationId req; guestName opt; amount number req "Requested amount"; currency enum req "GBP | EUR | DKK"; reason req "Why the guest is asking"; conversationId req "Conversation to reply into". Desc "Raise a refund for Finance to approve. Money only moves after a person approves it." v1 "First version, approval always required".
- c_amend: reservationId req; arrival opt "YYYY-MM-DD"; departure opt "YYYY-MM-DD"; guests number opt "Number of guests". Desc "Change dates or occupancy on a reservation. Not granted to any agent yet: reservations staff call it from the console." v1 Priya Shah "Draft for reservations team, no agent grants".
- c_dk_issue: reservationId, unit "Apartment", description "Fault description", conversationId "Conversation", all req. Desc "Copenhagen fault reporting."
- c_quote: clientId "Client account", city "Destination city", budget number "Monthly budget", moveIn "YYYY-MM-DD", nights number "Length of stay", all req. Desc "Prepare a shortlist and quote for a relocation client."

Knowledge sources
| id | ws | name | kind | plugin | status | docs | chunks | updated |
|---|---|---|---|---|---|---|---|---|
| ks_handbook | arvel | Arvel guest handbook | upload | | indexed | 14 | 212 | 3 d |
| ks_checkin | arvel | Check-in and check-out policy | upload | | indexed | 2 | 18 | 6 d |
| ks_rules | arvel | House rules | upload | | indexed | 1 | 9 | 40 d |
| ks_refund | arvel | Cancellation and refund policy | upload | | indexed | 1 | 11 | 30 d |
| ks_sla | arvel | Maintenance SLA and contractors | plugin | SharePoint | indexed | 6 | 64 | 2 h |
| ks_pms | arvel | Reservations (live lookup) | tool | PMS connector | connected | – | – | 5 min |
| ks_dk | ndk | Nordly Apartments handbook (DA/EN) | upload | | indexed | 9 | 130 | 8 d |
| ks_ngn | ngn | Supplier directory | plugin | Supabase | indexed | 340 | 1810 | 1 h |

Chunks (retrieval fixtures for T3.7; source, title, text):
- ks_checkin "Check-in policy §2.1": "Standard check-in is from 15:00. Early check-in from 12:00 is free when the apartment is ready and cleaned."
- ks_checkin "Check-in policy §2.2": "Check-in between 08:00 and 12:00 carries a £25 fee and is subject to housekeeping confirming the apartment is ready."
- ks_checkin "Check-in policy §2.4": "Requests made less than 2 hours before arrival need duty manager review."
- ks_checkin "Check-out policy §3.1": "Check-out is by 11:00. Late check-out until 13:00 is £20 and depends on the next arrival."
- ks_handbook "Arriving §1": "Door codes are sent by text 30 minutes before check-in. Luggage can be stored at the Shoreditch reception from 10:00."
- ks_handbook "Wi-Fi §4": "Each apartment has its own Wi-Fi network. The network name and password are on the card inside the kitchen cupboard."
- ks_handbook "Parking §6": "There is no on-site parking. The nearest car park is Finsbury Square, 6 minutes on foot; guests get 15% off with code ARVEL15."
- ks_handbook "Tone of voice": "Use the guest's first name, keep replies under 80 words and end with one clear next step."
- ks_rules "House rules §1": "Quiet hours are 22:00 to 08:00. Parties and events are not permitted."
- ks_rules "House rules §3": "Smoking, including e-cigarettes, is not permitted in apartments or on balconies. A £150 cleaning fee applies."
- ks_refund "Refund policy §1": "Cancellations more than 14 days before arrival receive a full refund."
- ks_refund "Refund policy §2": "For early departures, unused nights are refundable at 50% when notified 24 hours in advance, or in full for documented emergencies."
- ks_refund "Refund policy §4": "All refunds over £100 need Finance approval. Refunds are returned to the original payment method within 5 to 10 working days."
- ks_sla "Maintenance SLA §1": "Urgent faults (no heating in winter, water leaks, no power, security) need a contractor on site within 4 hours."
- ks_sla "Maintenance SLA §2": "Standard faults (appliances, Wi-Fi, lighting) are fixed within 24 hours. Cosmetic issues are scheduled within 5 working days."
- ks_sla "Approved contractors": "Heating and plumbing: Cityflow Plumbing. Electrical: Brightline Electrical. Appliances: HomeFix London. Wi-Fi: NetCare."

Playground guests (name, reservation, unit; Arvel also phone, email)
- Arvel: Amelia Hart AA-24811 Shoreditch 4.12 (+44 7700 900112, amelia.hart@mail.example); Jonas Weber AA-24830 Shoreditch 2.03; Sofia Russo AA-24847 Old Street 6.01; Kwame Mensah AA-24852 Old Street 3.07; Hannah Cole AA-24866 Shoreditch 5.05; Diego Alvarez AA-24871 Hoxton 1.02; Mei Lin AA-24879 Hoxton 2.11; Oliver Grant AA-24890 Old Street 7.04; Fatima Noor AA-24902 Shoreditch 3.09; Lucas Moreau AA-24915 Hoxton 4.06.
- Nordly Apartments: Freja Nielsen NA-11802 Nørrebro 2.4; Mads Larsen NA-11815 Vesterbro 1.1; Ida Hansen NA-11829 Østerbro 3.2; Elias Berg NA-11840 Vesterbro 4.3.

---

## 8. Discrepancies with SPEC / plan (summary; SPEC wins)

Blockers (need a user decision)
- Live retrieval tools (`ks_pms`, FR-50) vs golden rule 5: how a "live tool" reaches the agent without being a non-contract tool is unspecified; there is also no UI to add one.
- Plug-in connectors (FR-50, FR-55): SPEC lists six; no BUILD_PLAN task covers OAuth/sign-in, sync schedule or ACL mirroring (T3.6 covers uploads only).
- Agent step when the agent is paused: prototype says both "fail validation" (alert) and "fail and retry until it is active again" (confirm); FR-64 only defines a publish-time warning.
- Blocked contract fallback reply (T3.8 accept) is undefined in SPEC; prototype uses per-intent copy and claims the request was "flagged" to a team although nothing is raised.
- Playground guest list source (hard-coded GUESTS) is undefined for production.
- Agent-source idempotency key ("source's derived key", FR-22.8) undefined; prototype uses `{contract}:{conversationId}` and skips it in the playground.

Decisions (SPEC wins, worth noting)
- Budget "today" vs prototype rolling 24 h; which midnight (org time zone suggested). Budget stops contract calls only (FR-22.4); prototype "Usage today" copy agrees.
- Playground routes to the open agent only; FR-23 routes to every subscribed active agent.
- Playground tab only for agents subscribed to `guest.message.received`.
- "Versioned" system prompt hint, but SPEC stores no prompt versions (only promptHash).
- Delete agent and Remove source ("This cannot be undone.") use plain confirm; CONVENTIONS require typed confirmation for irreversible actions.
- Duplicate agent: not in SPEC; prototype copies grants with no ledger entry and no high-risk confirm.
- Removing a source deletes chunks that past decisions reference by ID; flows with knowledge nodes using it are not warned.
- RRF scores are not on the 0..1 scale the score badges assume.
- Enum options are packed into the description; FR-30 lists enum options separately.
- Risk tier changes on New version; SPEC stores risk on `contracts`, not versions.
- No role gating in prototype; SPEC §2.1 restricts create/edit to Owner/Admin/Builder.
- Native function calling card omits Mistral and Azure OpenAI (FR-41).
- Chunking: prototype paragraphs ≤600 chars; SPEC FR-51 500 tokens / 60 overlap / headings first.
- FR-51 `failed` status never appears in prototype.
