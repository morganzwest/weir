# Prototype notes: app shell, core UI, tokens, status map, seed data

Source files: `docs/prototype/index.html`, `styles.css`, `js/core.js`, `js/app.js`, `js/data.js` (plus shell menus defined in `js/pages-gov.js` §Menus, `A.signOut` in `js/pages-auth.js`, onboarding in `js/pages-main.js`, notification producers and gateway in `js/sim.js`).
Covers FR-03, FR-04, FR-05, FR-120 (tab list only), FR-122, FR-123, CONVENTIONS §9 and §10, SPEC §6.1 and §10 (seed shapes).
All quoted copy is verbatim. `{x}` marks an interpolated value.

---

## 1. Document and boot

| Item | Value |
|---|---|
| `<html lang>` | `en-GB` |
| Document title | `{page title} · Weir` (e.g. `Audit ledger · Weir`, `Run {runId} · Weir`) |
| Fonts | Geist 400/500/600/700, Geist Mono 400/500 |
| Pre-boot placeholder (prototype) | "Starting Weir and replaying the last hour of events…" |
| noscript | "Weir needs JavaScript to run." |
| Persisted UI prefs (localStorage) | `weir.theme` (`light`/`dark`, absent = follow system), `weir.collapsed` (bool) |

## 2. Shell layout

```
+-----------+-----------------------------------------------------------+
| sidebar   | topbar (56px, bottom border)                              |
| 256px     +-----------------------------------------------------------+
| (56px     | view-scroll > main#view (tabindex -1)                      |
| collapsed)| page.full (flow builder) => view not scrollable            |
+-----------+-----------------------------------------------------------+
```

- Grid `256px | 1fr`; collapsed `56px | 1fr` (transition .2s). Sidebar background `--sidebar`, right border.
- Collapsed: hides labels, group labels, badges, org meta and footer text; items centred; each item keeps `title="{label}"` tooltip.
- ≤ 900 px: single column; sidebar is an off-canvas drawer 270 px, `translateX(-100%)`, opened by the same toggle button; adds a scrim (`rgba(0,0,0,.4)`, click closes); drawer closes on every route change. Collapsed state is ignored at this width. Search button shows icon only; live pill shows dot only; view padding 16px.
- ≤ 600 px: breadcrumbs hide workspace name and `/` separators (`.hide-sm`).
- ≤ 1100 px: 4-col grids become 2-col; main/side grids stack.

### 2.1 Sidebar

Top: workspace switcher button (`aria-label="Switch workspace or organisation"`):
- 32 px square logo, `--primary` bg, initials of workspace name (first letters of first two words, upper case).
- Line 1 (600, 14px): workspace name, or "No workspace".
- Line 2 (muted xs): `{org name} · {plan}` (e.g. "Northquay Group · Enterprise").
- Trailing `chevrons-up-down` icon.

Navigation (`<nav aria-label>` on aside = "Main navigation"). Group labels and items, in order:

| Group | Route key | Icon (lucide) | Label | Badge |
|---|---|---|---|---|
| Monitor | `overview` | layout-dashboard | Overview | |
| | `events` | zap | Events | |
| | `runs` | play | Runs | soft (muted) pill: count of runs `running` or `waiting` in current workspace; hidden at 0 |
| | `approvals` | inbox | Approvals | primary pill: count of `pending` approvals in current workspace; hidden at 0 |
| Build | `flows` | workflow | Flows | |
| | `agents` | bot | Agents | |
| | `contracts` | scroll-text | Contracts | |
| | `knowledge` | book-open | Knowledge | |
| Govern | `ledger` | book-lock | Audit ledger | |
| | `guardrails` | shield | Guardrails | |
| Platform | `developers` | code-xml | Developers | |
| | `settings` | settings | Settings | |

- Active item: `aria-current="page"`, accent bg, weight 500, icon foreground (others muted). Detail routes highlight their parent (`run`→Runs, `flow`→Flows, `agent`→Agents, `contract`→Contracts).
- Item height 34 px, radius 6 px, gap 10 px; group label 12px muted 500, height 28 px.
- Sidebar and topbar re-render live (every 1 s when data changed) only when pending-approvals count, active-runs count, unread notifications or live state changes, and never while focus is inside them.

Footer (top border): account button (`aria-label="Account menu"`): avatar initials, name (500, 13.5px), email (muted xs), chevrons icon.

### 2.2 Topbar (left to right)

1. Ghost icon button `panel-left`, `aria-label="Toggle sidebar"` (desktop: collapse/expand and persist; ≤ 900 px: open/close drawer).
2. 1 px × 18 px vertical divider.
3. Breadcrumbs (`<nav aria-label="Breadcrumb">`).
4. Spacer.
5. Search button (`aria-label="Search and run commands"`): search icon, "Search or jump to…", kbd "⌘K". Min width 220 px.
6. Live pill (`aria-pressed`): green pulsing dot + "Live" / grey dot + "Paused". Tooltip: "Live event simulation is running. Click to pause." / "Simulation paused. Click to resume." (prototype simulation control, see §9).
7. Bell: ghost icon button `bell`, `aria-label="Notifications"` or `"Notifications, {n} unread"`; 8 px red dot (`--destructive`, 2 px background ring) when any unread in current workspace (no number shown).

### 2.3 Breadcrumbs

Format: `{workspace name} / {crumb} [/ {crumb}]`. Last crumb is `.cur` (foreground, 500, ellipsis); earlier crumbs with a target are links. Organisation is not shown.

| Page | Crumbs |
|---|---|
| List pages | `{ws} / {page title}` |
| Run detail | `{ws} / Runs (link) / {runId}` |
| Flow builder | `{ws} / Flows (link) / {flow name}` (fallback "Flow") |
| Agent detail | `{ws} / Agents (link) / {agent name}` |
| Contract detail | `{ws} / Contracts (link) / {contract name}` (fallback "Contract") |

### 2.4 Page titles and routes (prototype hash routes)

| Hash | Page title | Notes |
|---|---|---|
| `#overview` (default when signed in) | Overview | onboarding checklist if workspace has no flows and no agents |
| `#events` `#runs` `#approvals` `#flows` `#agents` `#contracts` `#knowledge` `#ledger` `#guardrails` `#developers` `#settings` | Events, Runs, Approvals, Flows, Agents, Contracts, Knowledge, Audit ledger, Guardrails, Developers, Settings | |
| `#run-{id}` | `Run {id}` | |
| `#flow-{id}` | flow name | full-height (no page scroll) |
| `#agent-{id}` | agent name | |
| `#contract-{id}` | contract name | |
| `#login` `#signup` `#forgot` `#mfa` | Sign in, Create organisation, Reset password, Two-factor authentication | auth pages, no shell |
| anything else | Not found | |

- Unauthenticated → `login`; signed-in user visiting an auth route (except `mfa`) → `overview`.
- Every route change closes menus, dialogs, sheets and palette and scrolls view to top.
- Settings tabs (`S.ui.settingsTab`, not in URL): `general` "General", `workspaces` "Workspaces", `members` "Members", `providers` "Model providers", `billing` "Billing and usage", `privacy` "Data and privacy".

Not found page (empty state): icon `circle-help`, title "Page not found", text "That address does not exist in Weir.", primary link button "Go to overview".

## 3. Menus and dialogs owned by the shell

Generic menu: popover, min width 200, anchored below trigger (flips above if no room; right-aligned option), first item focused on open, ArrowUp/ArrowDown cycle items, Esc closes, click outside closes. Items may have icon, check mark (current), trailing muted text, danger style, headers (12px muted) and separators.

### 3.1 Workspace / organisation switcher (width 260)

1. Header: `{org name}`
2. One item per workspace in current org: icon `layers`, label = workspace name, check on current.
3. "New workspace" (icon `plus`)
4. separator
5. Header: "Organisations"
6. One item per organisation: icon `building-2`, label = org name, check on current, trailing text = plan.
7. "Create organisation" (icon `plus`)
8. separator
9. "Organisation settings" (icon `settings`) → Settings, General tab.

Switching workspace: sets workspace (and its org), clears per-workspace UI state (approval selection, runs flow filter, events name filter, playground conversation, ledger verify result). If on a detail route (`run`/`flow`/`agent`/`contract`) navigates to its list page; otherwise stays on the same page. Toast ok "Switched workspace" / `{workspace name}`.
Switching organisation: goes to that org's first workspace. Toast ok "Switched organisation" / `{org name}. Data, keys and ledgers are fully separate.` Selecting current org does nothing.

### 3.2 New workspace dialog (FR-04)

- Title "New workspace". Form fields: "Name" (placeholder "e.g. Staging"), "Description" (no placeholder), checkbox checked by default "Copy guardrail policies from {current workspace name}".
- Footer: "Cancel" (outline), "Create".
- Validation: name < 2 chars → toast error "Name the workspace".
- Success: creates workspace (description default "New workspace"), policies copied if ticked, else default policy; switches to it (lands on onboarding); toast ok "Workspace created" / `{name}`.

### 3.3 Create organisation dialog

- Title "Create organisation", description "A new, isolated tenant with its own members, keys, billing and ledgers."
- Fields: "Name"; "Data region" select: "UK (London)", "EU (Frankfurt)", "US (Virginia)".
- Footer: "Cancel", "Create".
- Validation toast "Name the organisation" (< 2 chars).
- Effect: slug = slugified name (collision → append `-{10..99}`); plan "Trial"; first workspace "Production" (description "Your first workspace"); all 5 providers seeded as not connected; current user added as Owner (active, MFA on). Switches to it. Toast ok "Organisation created" / "Follow the checklist to get started."

### 3.4 Account menu (width 240)

1. Header: `{user email}`
2. "Profile and security" (icon `user`)
3. "Toggle light/dark theme" (icon `moon`)
4. "Keyboard shortcuts" (icon `keyboard`)
5. separator
6. "Sign out" (icon `log-out`)

Profile and security dialog: title "Profile and security"; "Name" input; "Email" read-only; key-value list: "Role" `{role}`, "Two-factor" "Authenticator app" (or "Off" in red when member MFA off), "Passkeys" "1 registered". Footer "Cancel", "Save". Errors: toast "Name is required". Success toast "Profile saved" (updates sidebar).

Sign out confirmation: title "Sign out?", description "You will need your password and authenticator code to sign back in.", buttons "Cancel" / "Sign out" (not destructive style). Then → login.

### 3.5 Theme

- Initial: `data-theme` from storage, else follows `prefers-color-scheme`.
- Toggle flips between light and dark relative to what is currently shown and persists; there is no "system" choice once toggled. Overview throughput chart redraws on toggle.

### 3.6 Keyboard shortcuts dialog

Title "Keyboard shortcuts"; two-column table, kbd chips; footer "Close".

| Keys | Description |
|---|---|
| ⌘K / Ctrl K | Search and commands |
| Esc | Close dialog, sheet or menu |
| ⌘S | Save flow draft |
| ⌘Z / ⌘⇧Z | Undo / redo on the canvas |
| ⌘D | Duplicate selected step |
| Delete | Remove selected step or connection |
| Enter | Select a focused step |

Global key handling: Cmd/Ctrl+K toggles palette (also when focus is in an input). Esc closes, in priority order: menu, palette, dialog, sheet. Other keys forwarded to the page (`onKey`, only the flow builder uses it).

### 3.7 Notifications bell menu (FR-122) (width 380, right-aligned)

- Header row: "Notifications" (bold) and, only if any unread, link button "Mark all read".
- separator
- Up to 12 most recent notifications for the **current workspace**, newest first. Each item: icon by kind, label `● {title}: {desc}` (the `● ` prefix only when unread), trailing relative time (`just now`, `{s}s ago`, `{m}m ago`, `{h}h ago`, `{d}d ago`).
- Click item: marks it read, navigates to its `href`.
- Empty: "You’re all caught up."
- Mark all read: marks all in current workspace read, closes menu, toast ok "All notifications read".
- Read state is global in the prototype (not per user). List capped at 60 entries.

Producers (title / desc / href / icon):

| Kind | Title | Desc | Link | Icon |
|---|---|---|---|---|
| Approval needed | "Approval needed" | `{approval title} · {flow name}` | Approvals | user-check |
| Guardrail block | "Guardrail blocked an event" | `{event name}: {block reason}` | Events | shield-alert |
| Run failed | `Run failed: {flow name}` | `{error}` | Run detail | circle-x |
| SLA breach | not produced in prototype | | | |

### 3.8 Command palette (FR-123)

- Overlay + centred panel (top 14vh, width ≤ 620, radius 12). `role="dialog" aria-label="Command palette"`.
- Input placeholder "Search pages, flows, agents, runs, events…" (`aria-label="Search"`), trailing kbd "Esc". List `role="listbox"`, items `role="option"` with `aria-selected`.
- Filtering: case-insensitive substring. Groups appear in this order, each with a group header; max 40 results total.

| Group | Source | Match on | Trailing text | Action |
|---|---|---|---|---|
| Pages | the 12 nav items | label | | navigate |
| Actions | fixed list below | label | | run |
| Flows | flows in workspace | name + trigger name | `v{version}` | open builder |
| Agents | agents in workspace | name | model | open agent |
| Contracts | contracts in workspace | name | `v{version}` | open contract |
| Runs | runs in workspace (only when query ≥ 2 chars, max 6) | run ID, correlation ID, flow name | run ID (mono) | open run |
| Events | events in workspace (only when query ≥ 2 chars, max 6) | event ID, name, correlation ID | event ID (mono) | open Events and the event sheet |

Actions (label, icon):
- "Send a test event" (send) → send-event dialog
- "Create a flow" (plus) → new-flow dialog
- "Create an agent" (bot) → new agent
- "Verify ledger integrity" (shield-check) → Audit ledger then runs verify
- "Invite a team member" (users) → Settings › Members then invite dialog
- "Toggle light/dark theme" (moon)
- "Pause live simulation" / "Resume live simulation" (pause / play) (prototype-only)

Keys: ArrowDown/ArrowUp move selection (scrolls into view), Enter runs, click runs; selection resets on typing. Empty: `No results for “{q}”.`

### 3.9 Toasts

Bottom-right stack, width ≤ 380, max 4 (oldest dropped), `role="status" aria-live="polite"`. Kinds: ok (circle-check, success), bad (circle-x, destructive), inf (info, agent blue), warn (triangle-alert, destructive). Optional action button (outline xs). Dismiss button `aria-label="Dismiss"`. Auto-dismiss 4.2 s, 7 s with an action.

### 3.10 Generic dialog, confirm and sheet

- Dialog: overlay `rgba(0,0,0,.6)`, width ≤ 520 (wide ≤ 760), radius `--radius + 4px`, padding 24, close X `aria-label="Close"`, `role="dialog" aria-modal`, title h2 18px, description 13.5px muted; footer right-aligned. Autofocus: `[autofocus]` or first input.
- Confirm dialog: footer "Cancel" (outline) + confirm button (default label "Confirm"; destructive style when `danger`).
- Sheet: right side panel width ≤ 640, header (title 17px, optional sub line, optional action row), scrollable body.
- Copy helper: toast "Copied to clipboard" (or custom) with the copied text as description if ≤ 60 chars.

## 4. Onboarding checklist (FR-05)

Shown on Overview when the workspace has **no flows and no agents**.
- Page header title `Welcome to {workspace name}`, description "This workspace is empty. Work through the checklist to get your first agent triggering an auditable process.", outline button (icon layers) "Explore the sample workspace" (switches to sample workspace Arvel Apartments).
- Card title "Get started", subtitle `{done} of 6 complete`, progress bar (200 px).
- Rows: circle icon (check when done); title struck-through and muted when done; outline sm button "Start" only when not done.

| # | Title | Help text | Done when | Start goes to |
|---|---|---|---|---|
| 1 | Connect a model provider | Bring your own key for Anthropic, OpenAI, Google or Mistral. | any provider in org `connected` | Settings › Model providers |
| 2 | Create your first agent | Give it a purpose, a model, knowledge and the contracts it may call. | ≥ 1 agent in workspace | new agent |
| 3 | Publish a contract | A typed, versioned process that agents and systems are allowed to trigger. | ≥ 1 contract in workspace | new contract dialog |
| 4 | Build and publish a flow | Drag steps onto the canvas, or write it with the TypeScript SDK. | ≥ 1 flow with status `active` | new flow dialog |
| 5 | Send your first event | Use the console, the HTTP API or MCP to send an event. | ≥ 1 event in workspace | send event dialog |
| 6 | Invite your team | Builders, approvers and viewers each get the right access. | org has > 1 member (invited counts) | Settings › Members |

## 5. Shared UI components

- `StatusBadge`: icon + word, classes below. Unknown status falls back to secondary, `circle` icon, raw status word.
- `RiskBadge`: `Low risk` (success), `Medium risk` (warning), `High risk` (danger); no icon.
- `EmptyState`: icon, h3 title, one paragraph (max 380 px), optional action.
- `PageHeader`: h1 + optional description paragraph; actions right (wrap).
- Tabs: pill tabs with optional count chip; underline tabs (`utabs`) used for Settings and Ledger.
- `SourceLabel` (event source): agent → blue agent avatar with bot icon + agent name; others avatar icon + label (default word in brackets):

| source.kind | Icon | Default label |
|---|---|---|
| agent | bot (agent style) | agent name |
| flow | workflow | Flow |
| webhook | webhook | Webhook |
| schedule | calendar-clock | Schedule |
| human | user | Person |
| api | code | HTTP API |
| channel | message-square | Channel |
| mcp | plug | MCP |

- Missing flow name renders "Deleted flow".
- Table rows: new rows flash (`--agent-bg` fading over 1.4 s).

### 5.1 Status map (`status-map.ts`)

_Weir rebrand: `pending` (an approval waiting on a person) uses the Ember `approval` style instead of warning._

| Status | Style | Icon | Word | Spin |
|---|---|---|---|---|
| running | info | loader-circle | Running | yes |
| queued | secondary | clock | Queued | |
| waiting | warning | hourglass | Waiting | |
| completed | success | circle-check | Completed | |
| failed | danger | circle-x | Failed | |
| rejected | danger | ban | Rejected | |
| cancelled | secondary | ban | Cancelled | |
| accepted | success | check | Accepted | |
| blocked | danger | shield-alert | Blocked | |
| pending | approval | hourglass | Pending | |
| approved | success | circle-check | Approved | |
| retrying | warning | refresh-cw | Retrying | yes |
| active | success | circle-dot | Active | |
| paused | secondary | pause | Paused | |
| draft | outline | pencil | Draft | |
| indexed | success | check | Indexed | |
| indexing | info | loader-circle | Indexing | yes |
| connected | success | plug-zap | Connected | |
| disconnected | secondary | unplug | Not connected | |
| expired | secondary | clock | Expired | |
| revoked | secondary | ban | Revoked | |
| invited | outline | mail | Invited | |
| skipped | secondary | corner-down-right | Skipped | |

Ad-hoc labels elsewhere: contract `deprecated` rendered as paused style with word "Deprecated" (list) or plain secondary badge without icon (detail header); approval `expired` labelled "Withdrawn"; "Past SLA" danger badge (no icon); "memoised on resume" secondary badge.

## 6. Design tokens (styles.css)

Light (`:root`) / dark (`[data-theme=dark]` and `prefers-color-scheme: dark` when not forced light):

| Token | Light | Dark |
|---|---|---|
| --background | #ffffff | #09090b |
| --foreground | #09090b | #fafafa |
| --card | #ffffff | #0c0c0e |
| --popover | #ffffff | #111113 |
| --muted / --accent / --secondary | #f4f4f5 | #27272a |
| --muted-foreground | #71717a | #a1a1aa |
| --border | #e4e4e7 | #27272a |
| --input | #e4e4e7 | #3f3f46 |
| --ring | #a1a1aa | #71717a |
| --primary / --primary-foreground | #18181b / #fafafa | #fafafa / #18181b |
| --destructive | #dc2626 | #ef4444 |
| --sidebar | #fafafa | #0c0c0e |
| --success / -bg | #15803d / #dcfce7 | #4ade80 / #052e16 |
| --warning / -bg | #b45309 / #fef3c7 | #fbbf24 / #3b2506 |
| --danger / -bg | #b91c1c / #fee2e2 | #f87171 / #3f0d0d |
| --info / -bg | #1d4ed8 / #dbeafe | #93c5fd / #172554 |
| --agent / -bg | #2563eb / #eff6ff | #60a5fa / #13213f |
| --neutral-bg | #f4f4f5 | #27272a |
| --grid-dot | #d4d4d8 | #2e2e33 |
| --shadow | 0 1px 2px rgba(0,0,0,.05) | none |
| --shadow-lg | 0 10px 30px -10px rgba(0,0,0,.25) | …rgba(0,0,0,.7) |
| --radius | 8px | |

Node category chips (`.t-{cat}` bg / text):

| Category | Light | Dark |
|---|---|---|
| trigger (zinc) | #f4f4f5 / #18181b | #27272a / #e4e4e7 |
| action (green) | #dcfce7 / #15803d | #052e16 / #4ade80 |
| code (amber) | #fef3c7 / #b45309 | #3b2506 / #fbbf24 |
| agent (blue) | #dbeafe / #1d4ed8 | #172554 / #93c5fd |
| control (violet) | #ede9fe / #6d28d9 | #2e1065 / #c4b5fd |
| human (red) | #fee2e2 / #b91c1c | #3f0d0d / #fca5a5 |
| emit (cyan) | #cffafe / #0e7490 | #083344 / #67e8f9 |

Typography and sizing: body 14px/1.5 Geist; mono Geist Mono (code 12.5px, kbd 11px); h1–h4 600, letter-spacing -.02em; `.small` 12.5px, `.xs` 12px. Buttons 36 px (sm 32, xs 26, lg 40), radius `--radius - 2px`; inputs 36 px; badges 12px/20px radius 6. Focus ring 2 px `--ring` offset 2. Selection `--agent-bg`. `prefers-reduced-motion: reduce` disables all animation and transitions.

## 7. Seed data: NQG demo tenant (data.js)

All people, guests and figures are sample data. Times are relative to seed time (`D` = day, `H` = hour).

### 7.1 Organisation

| id | name | plan | region | slug | created |
|---|---|---|---|---|---|
| nqg | Northquay Group | Enterprise | UK (London) | nqg | now − 210 D |

### 7.2 Workspaces

| id | name | description |
|---|---|---|
| arvel | Arvel Apartments | Serviced apartments, London |
| ndk | Nordly Apartments | Serviced apartments, Copenhagen |
| ngn | Northquay Global Network | Global relocation services |

Default landing workspace: `arvel`.

### 7.3 Members (org nqg)

| id | name | email | role | status | last active | MFA | note |
|---|---|---|---|---|---|---|---|
| u1 | Morgan West | morgan.west@nqg.example | Owner | active | 1 min ago | on | |
| u2 | Priya Shah | priya.shah@nqg.example | Admin | active | 2 h | on | |
| u3 | Tom Hughes | tom.hughes@nqg.example | Approver | active | 9 min | on | Duty manager, Arvel |
| u4 | Sam Okafor | sam.okafor@nqg.example | Approver | active | 40 min | on | Finance |
| u5 | Lena Madsen | lena.madsen@nqg.example | Builder | active | 3 D | off | |
| u6 | Daniel Brooks | daniel.brooks@nqg.example | Viewer | invited | – | off | |

### 7.4 Model providers (org nqg)

| id | name | models | status | key hint | routing | added |
|---|---|---|---|---|---|---|
| anthropic | Anthropic | claude-sonnet-5-5, claude-haiku-5-5, claude-opus-5-5 | connected | sk-ant-…4f2c | EU data processing | −120 D |
| openai | OpenAI | gpt-5, gpt-5-mini | connected | sk-proj-…9a1b | EU data residency | −90 D |
| google | Google Gemini | gemini-2.5-pro, gemini-2.5-flash | connected | AIza…77Qe | europe-west2 | −40 D |
| mistral | Mistral | mistral-large, mistral-small | disconnected | | | |
| azure | Azure OpenAI | gpt-5 (deployment) | disconnected | | | |

Model prices used by the prototype (GBP per 1k tokens in / out, sim.js `PRICE`): claude-sonnet-5-5 0.0024/0.012; claude-haiku-5-5 0.0008/0.004; claude-opus-5-5 0.012/0.06; gpt-5 0.001/0.008; gpt-5-mini 0.0002/0.0016; gemini-2.5-pro 0.001/0.008; gemini-2.5-flash 0.00024/0.002. (No prices for mistral or azure.)

### 7.5 Policies (identical for arvel, ndk, ngn)

`maxHops 8, maxAgents 4, runTokens 60000, idemWindow 60 (min), loopDetect true, redactPii true, approvalTier 'high', rateLimit 600 (/min), retention 400 (payload days), piiFields 'guestName, email, phone', updated now − 6 D by 'Morgan West'`. (Retention tab also stores `ledgerRet` years, `chatRet` transcript days, `hold` legal hold; not seeded.)

### 7.6 Agents

| id | ws | name | provider / model | temp | max tokens | daily budget £ | subscribes | contracts | knowledge | created |
|---|---|---|---|---|---|---|---|---|---|---|
| ag_guest | arvel | Guest Experience | anthropic / claude-sonnet-5-5 | 0.3 | 4000 | 40 | guest.message.received | c_checkin, c_issue, c_refund | ks_handbook, ks_checkin, ks_rules, ks_refund | −60 D |
| ag_ops | arvel | Operations Policy | google / gemini-2.5-pro | 0 | 1500 | 15 | | | ks_checkin | −50 D |
| ag_maint | arvel | Maintenance Coordinator | openai / gpt-5-mini | 0.2 | 2000 | 20 | | | ks_sla | −45 D |
| ag_rev | arvel | Revenue and Billing | anthropic / claude-haiku-5-5 | 0 | 1500 | 10 | | | ks_refund | −30 D |
| ag_dk | ndk | Guest Experience DK | openai / gpt-5 | 0.3 | 4000 | 25 | guest.message.received | c_dk_issue | ks_dk | −20 D |
| ag_report | ndk | Operations Reporter | google / gemini-2.5-flash | 0.2 | 2000 | 5 | | | ks_dk | −18 D |
| ag_source | ngn | Supplier Sourcing | anthropic / claude-sonnet-5-5 | 0.2 | 6000 | 30 | ngn.client.request.received | c_quote | ks_ngn | −12 D |

All `status: active`. Purposes and system prompts (verbatim):
- **ag_guest** purpose: "Front line for guest conversations on WhatsApp and web chat. Answers from the knowledge base and triggers processes through contracts." Prompt: "You are the Guest Experience agent for Arvel Apartments in London. Be warm, brief and precise. Answer only from the knowledge sources you are given. When a guest needs something done (early check-in, a fault, a refund), call the matching contract instead of promising an outcome. Never share another guest's details."
- **ag_ops** purpose: "Applies the arrival and departure policy to requests and recommends an outcome with a reason." Prompt: "You apply Arvel's check-in and check-out policy. Return one decision: approve_free, approve_with_fee or needs_review, with a one-line reason citing the policy clause."
- **ag_maint** purpose: "Triages reported faults by severity and books the right contractor within the SLA." Prompt: "Classify faults as urgent, standard or cosmetic using the maintenance SLA. Choose a contractor from the approved list and propose the earliest slot that meets the SLA."
- **ag_rev** purpose: "Assesses refund requests against the cancellation policy and drafts a recommendation for Finance." Prompt: "Assess refund requests strictly against the cancellation and refund policy. Recommend full, partial or decline, with the clause and amount."
- **ag_dk** purpose: "Guest conversations for Nordly Apartments in Copenhagen, in Danish and English." Prompt: "You are the Nordly Apartments guest agent. Reply in the guest's language. Report faults through the guest.issue.report contract."
- **ag_report** purpose: "Writes the daily occupancy and arrivals digest for the Copenhagen team." Prompt: "Summarise occupancy, arrivals, departures and open maintenance in five bullet points for the morning briefing."
- **ag_source** purpose: "Reads client relocation requests and shortlists accommodation suppliers by budget, location and dates." Prompt: "Read the relocation brief. Shortlist three suppliers that meet budget, commute and dates, with the trade-offs of each."

### 7.7 Contracts

Field tuple = `[name, type, required, description]`; enum options are encoded in the description as `a | b | c`.

**c_checkin** · arvel · `guest.checkin.early_request` · "Request early check-in" · v3 · medium · active · flow f_checkin · granted ag_guest · approval "When the policy agent does not approve it free"
Desc: "Ask operations to bring a guest's arrival forward. The flow checks readiness, applies policy and replies to the guest."
Fields: reservationId string req "Reservation reference, e.g. AA-24811"; guestName string req "As on the reservation"; requestedTime string req "HH:MM, 24-hour, London time" (validated `^([01]\d|2[0-3]):[0-5]\d$`, message "requestedTime must be HH:MM"); reason string opt "Free text from the guest"; conversationId string req "Channel conversation to reply into".
Versions: v3 −6 D Priya Shah "Added requestedTime format check"; v2 −25 D Morgan West "Added conversationId so replies thread"; v1 −60 D Morgan West "First version".

**c_issue** · arvel · `guest.issue.report` · "Report a fault in an apartment" · v2 · low · active · flow f_maint · granted ag_guest · approval "None"
Desc: "Log a fault a guest reports. Triage, work order and contractor dispatch happen in the maintenance flows."
Fields: reservationId string req "Reservation reference"; guestName string opt "As on the reservation"; unit string req "Building and apartment"; category enum req "heating | plumbing | electrical | appliance | wifi | other"; description string req "In the guest's words"; conversationId string req "Conversation to update".
Versions: v2 −14 D Lena Madsen "Category is now an enum"; v1 −55 D Morgan West "First version".

**c_refund** · arvel · `billing.refund.request` · "Request a refund" · v1 · high · active · flow f_refund · granted ag_guest · approval "Always, by Finance"
Desc: "Raise a refund for Finance to approve. Money only moves after a person approves it."
Fields: reservationId string req "Reservation reference"; guestName string opt "As on the reservation"; amount number req "Requested amount"; currency enum req "GBP | EUR | DKK"; reason string req "Why the guest is asking"; conversationId string req "Conversation to reply into".
Versions: v1 −30 D Morgan West "First version, approval always required".

**c_amend** · arvel · `booking.amend` · "Amend a booking" · v1 · high · active · no flow · no grants · approval "Always"
Desc: "Change dates or occupancy on a reservation. Not granted to any agent yet: reservations staff call it from the console."
Fields: reservationId string req "Reservation reference"; arrival string opt "YYYY-MM-DD"; departure string opt "YYYY-MM-DD"; guests number opt "Number of guests".
Versions: v1 −9 D Priya Shah "Draft for reservations team, no agent grants".

**c_dk_issue** · ndk · `guest.issue.report` · "Report a fault (DK)" · v1 · low · active · flow f_dk_issue · granted ag_dk · approval "None"
Desc: "Copenhagen fault reporting." Fields: reservationId string req "Reservation reference"; unit string req "Apartment"; description string req "Fault description"; conversationId string req "Conversation". Versions: v1 −20 D Lena Madsen "First version".

**c_quote** · ngn · `ngn.quote.request` · "Prepare a supplier quote" · v1 · medium · active · flow f_quote · granted ag_source · approval "Account manager"
Desc: "Prepare a shortlist and quote for a relocation client." Fields: clientId string req "Client account"; city string req "Destination city"; budget number req "Monthly budget"; moveIn string req "YYYY-MM-DD"; nights number req "Length of stay". Versions: v1 −12 D Morgan West "First version".

### 7.8 Knowledge sources

| id | ws | name | kind | plug-in | status | docs | chunks | updated |
|---|---|---|---|---|---|---|---|---|
| ks_handbook | arvel | Arvel guest handbook | upload | | indexed | 14 | 212 | −3 D |
| ks_checkin | arvel | Check-in and check-out policy | upload | | indexed | 2 | 18 | −6 D |
| ks_rules | arvel | House rules | upload | | indexed | 1 | 9 | −40 D |
| ks_refund | arvel | Cancellation and refund policy | upload | | indexed | 1 | 11 | −30 D |
| ks_sla | arvel | Maintenance SLA and contractors | plugin | SharePoint | indexed | 6 | 64 | −2 H |
| ks_pms | arvel | Reservations (live lookup) | tool | PMS connector | connected | – | – | −5 min |
| ks_dk | ndk | Nordly Apartments handbook (DA/EN) | upload | | indexed | 9 | 130 | −8 D |
| ks_ngn | ngn | Supplier directory | plugin | Supabase | indexed | 340 | 1810 | −1 H |

Seeded chunks (id `ch{n}`, source, title, text):

| # | Source | Title | Text |
|---|---|---|---|
| 0 | ks_checkin | Check-in policy §2.1 | Standard check-in is from 15:00. Early check-in from 12:00 is free when the apartment is ready and cleaned. |
| 1 | ks_checkin | Check-in policy §2.2 | Check-in between 08:00 and 12:00 carries a £25 fee and is subject to housekeeping confirming the apartment is ready. |
| 2 | ks_checkin | Check-in policy §2.4 | Requests made less than 2 hours before arrival need duty manager review. |
| 3 | ks_checkin | Check-out policy §3.1 | Check-out is by 11:00. Late check-out until 13:00 is £20 and depends on the next arrival. |
| 4 | ks_handbook | Arriving §1 | Door codes are sent by text 30 minutes before check-in. Luggage can be stored at the Shoreditch reception from 10:00. |
| 5 | ks_handbook | Wi-Fi §4 | Each apartment has its own Wi-Fi network. The network name and password are on the card inside the kitchen cupboard. |
| 6 | ks_handbook | Parking §6 | There is no on-site parking. The nearest car park is Finsbury Square, 6 minutes on foot; guests get 15% off with code ARVEL15. |
| 7 | ks_handbook | Tone of voice | Use the guest's first name, keep replies under 80 words and end with one clear next step. |
| 8 | ks_rules | House rules §1 | Quiet hours are 22:00 to 08:00. Parties and events are not permitted. |
| 9 | ks_rules | House rules §3 | Smoking, including e-cigarettes, is not permitted in apartments or on balconies. A £150 cleaning fee applies. |
| 10 | ks_refund | Refund policy §1 | Cancellations more than 14 days before arrival receive a full refund. |
| 11 | ks_refund | Refund policy §2 | For early departures, unused nights are refundable at 50% when notified 24 hours in advance, or in full for documented emergencies. |
| 12 | ks_refund | Refund policy §4 | All refunds over £100 need Finance approval. Refunds are returned to the original payment method within 5 to 10 working days. |
| 13 | ks_sla | Maintenance SLA §1 | Urgent faults (no heating in winter, water leaks, no power, security) need a contractor on site within 4 hours. |
| 14 | ks_sla | Maintenance SLA §2 | Standard faults (appliances, Wi-Fi, lighting) are fixed within 24 hours. Cosmetic issues are scheduled within 5 working days. |
| 15 | ks_sla | Approved contractors | Heating and plumbing: Cityflow Plumbing. Electrical: Brightline Electrical. Appliances: HomeFix London. Wi-Fi: NetCare. |

### 7.9 Flows

Settings tuple: retries / timeout (minutes) / concurrency / idempotency expression. Node cfg shown in prototype shape (see discrepancies for SPEC §6.3 mapping). Agent `outcomes` weights are simulation-only; the decision names are the node's allowed decisions.

**f_checkin** · arvel · "Early check-in request" · active · v7 · created −60 D
Desc: "Applies the arrival policy, gets sign-off when a fee or review is needed, updates the PMS and hands back to Guest Experience."
Trigger: contract `guest.checkin.early_request` (c_checkin). Settings 3 / 30 / 20 / `event.data.reservationId + event.data.requestedTime`.
| Node | Type | Name | x,y | cfg |
|---|---|---|---|---|
| n1 | trigger | Contract: guest.checkin.early_request | 400,40 | kind contract |
| n2 | record | Look up reservation | 400,180 | system PMS, op Get, object Reservation, key `{{event.data.reservationId}}` |
| n3 | code | Check apartment readiness | 400,320 | see code A |
| n4 | agent | Apply early check-in policy | 400,460 | agent ag_ops; task "Decide the early check-in request using the policy. Return approve_free, approve_with_fee or needs_review with the clause."; decisions approve_free (50), approve_with_fee (35), needs_review (15) |
| n5 | condition | Approved free? | 400,600 | src n4, field decision, equals approve_free |
| n6 | approval | Duty manager sign-off | 700,740 | role Approver, SLA "15 min", title "Early check-in needs sign-off" |
| n7 | record | Update arrival time | 400,880 | PMS, Update, Reservation, key `{{event.data.reservationId}}` |
| n8 | emit | Hand back to Guest Experience | 400,1020 | event guest.reply.requested, topic early_checkin |
| n9 | emit | Reply with decline | 760,1020 | event guest.reply.requested, topic early_checkin_declined |
Edges: n1→n2, n2→n3, n3→n4, n4→n5, n5→n7 (true), n5→n6 (false), n6→n7 (approved), n6→n9 (rejected), n7→n8.
Versions: v7 −6 D Priya Shah "Sign-off only when not free"; v6 −19 D Morgan West "Moved policy decision to Operations Policy agent"; v5 −33 D Morgan West "Added readiness check".
Code A:
```ts
export default async ({ steps }) => {
  const res = steps["Look up reservation"];
  const hk = await housekeeping.status(res.unit);
  return { ready: hk.cleaned, eta: hk.eta };
}
```

**f_maint** · arvel · "Maintenance triage" · active · v4 · −55 D
Desc: "Classifies a reported fault, raises a work order, asks the dispatch flow for a contractor and waits for the confirmation."
Trigger contract `guest.issue.report` (c_issue). Settings 3 / 60 / 10 / `event.data.reservationId + event.data.category`.
n1 trigger "Contract: guest.issue.report" (400,40); n2 agent "Classify severity" (400,180) ag_maint "Classify the fault as urgent, standard or cosmetic using the SLA." decisions urgent 25, standard 55, cosmetic 20; n3 record "Create work order" (400,320) Work orders / Create / Work order / `{{event.data.unit}}`; n4 emit "Request contractor dispatch" (400,460) `maintenance.dispatch.requested`; n5 wait "Await dispatch confirmation" (400,600) event `maintenance.dispatch.confirmed`, match correlationId, timeout "30 min"; n6 emit "Ask Guest Experience to update guest" (400,740) `guest.reply.requested` topic maintenance. Edges linear n1→…→n6.
Versions: v4 −14 D Lena Madsen "Await confirmation instead of polling"; v3 −40 D Morgan West "Severity by agent".

**f_dispatch** · arvel · "Contractor dispatch" · active · v3 · −41 D
Desc: "Listens for dispatch requests, picks the approved contractor and slot that meets the SLA, books them and confirms back."
Trigger event `maintenance.dispatch.requested`. Settings 4 / 30 / 10 / `event.id`.
n1 trigger "Event: maintenance.dispatch.requested"; n2 knowledge "Look up SLA and contractors" sources [ks_sla], query `{{event.data.category}} {{event.data.severity}}`, topK 3; n3 agent "Choose contractor and slot" ag_maint "Pick the approved contractor and the earliest slot inside the SLA." decision booked; n4 http "Book contractor by SMS" POST `https://api.sms-gateway.example/v1/messages` connection "SMS gateway"; n5 emit "Confirm dispatch" `maintenance.dispatch.confirmed`. Linear edges; y = 40,180,320,460,600 at x 400.
Versions: v3 −14 D Lena Madsen "Emits confirmation event"; v2 −41 D Morgan West "SMS booking".

**f_reply** · arvel · "Guest reply" · active · v5 · −58 D
Desc: "Any flow can ask Guest Experience to write to a guest. The agent composes the reply in house tone and sends it on the guest's channel."
Trigger event `guest.reply.requested`. Settings 3 / 10 / 50 / `event.id`.
n1 trigger "Event: guest.reply.requested"; n2 knowledge "Retrieve tone and policy" [ks_handbook, ks_checkin] query `{{event.data.topic}}` topK 3; n3 agent "Compose reply" ag_guest "Write the reply to the guest about the outcome in the event. Under 80 words, one next step." decision composed; n4 message "Send on guest's channel" channel "Same as conversation", to `{{event.data.conversationId}}`, template `{{steps["Compose reply"].text}}`. Linear.
Versions: v5 −10 D Priya Shah "Channel follows the conversation"; v4 −30 D Morgan West "Tone retrieval".

**f_refund** · arvel · "Refund request" · active · v2 · −30 D
Desc: "Calculates the eligible amount, gets a policy recommendation, and only moves money after Finance approves."
Trigger contract `billing.refund.request` (c_refund). Settings 2 / 1440 / 5 / `event.data.reservationId + event.data.amount`.
n1 trigger (400,40); n2 code "Calculate eligible refund" (400,180) code B; n3 agent "Assess against refund policy" (400,320) ag_rev "Recommend full, partial or decline with clause and amount." recommend_full 30, recommend_partial 50, recommend_decline 20; n4 approval "Finance approval" (400,460) Approver, "4 hours", "Refund needs Finance approval"; n5 http "Issue refund via payment provider" (260,600) POST `https://api.payments.example/v1/refunds` connection "Payments"; n6 emit "Tell guest refund is approved" (260,740) topic refund_approved; n7 emit "Tell guest refund is declined" (600,600) topic refund_declined (both `guest.reply.requested`).
Edges: n1→n2→n3→n4, n4→n5 (approved), n4→n7 (rejected), n5→n6.
Versions: v2 −8 D Morgan West "Finance approval on every refund"; v1 −30 D Morgan West "First version".
Code B:
```ts
export default async ({ event, steps }) => {
  const nights = await pms.unusedNights(event.data.reservationId);
  return { eligible: nights.value * 0.5, nights: nights.count };
}
```

**f_welcome** · arvel · "New booking welcome" · active · v2 · −44 D
Desc: "When the PMS creates a booking, enrich it and ask Guest Experience to send a welcome three days before arrival."
Trigger webhook `pms.booking.created`. Settings 3 / 20160 / 50 / `event.data.reservationId`.
n1 trigger "Webhook: pms.booking.created"; n2 code "Enrich booking" (code C); n3 delay "Wait until 3 days before arrival" duration "until arrival - 3d"; n4 emit "Ask Guest Experience to welcome" `guest.reply.requested` topic welcome. Linear.
Versions: v2 −21 D Priya Shah "Welcome goes through Guest Experience".
Code C:
```ts
export default async ({ event }) => {
  const b = event.data;
  return { firstName: b.guestName.split(" ")[0], nights: b.nights, arrival: b.arrival };
}
```

**f_late** · arvel · "Late check-out request" · **draft** · v0 · −2 D · no versions
Desc: "Draft: mirror of early check-in for departures. Not published yet."
Trigger event `guest.checkout.late_request`. Settings 3 / 30 / 20 / `event.data.reservationId`. n1 trigger "Event: guest.checkout.late_request"; n2 record "Look up next arrival" PMS / Get / Next arrival / `{{event.data.unit}}`. Edge n1→n2.

**f_dk_issue** · ndk · "Maintenance triage (DK)" · active · v1 · −20 D
Desc: "Copenhagen fault handling." Trigger contract `guest.issue.report` (c_dk_issue). Settings 3 / 60 / 10 / `event.id`.
n1 trigger; n2 agent "Classify severity" ag_dk "Classify as urgent, standard or cosmetic." urgent 20, standard 60, cosmetic 20; n3 record "Create work order" Work orders / Create / Work order / `{{event.data.unit}}`; n4 message "Notify caretaker" channel SMS, to "Caretaker rota", template "New {{severity}} fault in {{unit}}". Linear. Versions: v1 −20 D Lena Madsen "First version".

**f_digest** · ndk · "Daily occupancy digest" · active · v2 · −18 D
Desc: "Every morning: query occupancy, summarise, email the team." Trigger schedule `schedule.daily_digest`, cron `0 7 * * *`. Settings 2 / 15 / 1 / `date`.
n1 trigger "Schedule: 07:00 daily"; n2 code "Query occupancy" `export default async () => pms.occupancy({ date: today() })`; n3 agent "Summarise for the team" ag_report "Five bullet digest." decision written; n4 message "Email the team" channel Email, to `ops-cph@nqg.example`, template `{{steps["Summarise for the team"].text}}`. Linear. Versions: v2 −9 D Lena Madsen "Moved to 07:00".

**f_quote** · ngn · "Supplier quote" · active · v1 · −12 D
Desc: "Shortlist suppliers for a relocation brief, account manager approves, quote is published to the client portal."
Trigger contract `ngn.quote.request` (c_quote). Settings 3 / 240 / 10 / `event.data.clientId + event.data.moveIn`.
n1 trigger; n2 knowledge "Search supplier directory" [ks_ngn] query `{{event.data.city}} {{event.data.budget}}` topK 8; n3 agent "Shortlist three suppliers" ag_source "Shortlist three with trade-offs." decision shortlisted; n4 approval "Account manager approval" Approver, "2 hours", "Quote ready for review"; n5 emit "Publish quote to client portal" `ngn.quote.ready`. Edges n1→n2→n3→n4, n4→n5 (approved); no rejected branch. Versions: v1 −12 D Morgan West "First version".

Flow `updated` = latest version date, else created.

### 7.10 Developers seed

API keys (arvel):
| id | name | prefix | scopes | created | last used | status | by |
|---|---|---|---|---|---|---|---|
| k1 | Guest chat widget | cdt_live_8f2a | events:write | −50 D | 20 s | active | Morgan West |
| k2 | PMS webhook relay | cdt_live_c41e | events:write, contracts:call | −44 D | 4 min | active | Priya Shah |
| k3 | Reporting export | cdt_live_09bd | ledger:read, runs:read | −120 D | 9 D | active | Morgan West |
| k4 | Old staging key | cdt_test_77aa | events:write | −200 D | 95 D | revoked | Morgan West |

Webhooks:
| id | ws | name | event | URL | secret (masked) | status | received |
|---|---|---|---|---|---|---|---|
| wh1 | arvel | PMS bookings | pms.booking.created | https://hooks.weirlabs.ai/in/arvel/pms-bookings | whsec_••••3d9f | active | 1284 |
| wh2 | arvel | WhatsApp guest messages | guest.message.received | https://hooks.weirlabs.ai/in/arvel/whatsapp | whsec_••••a01c | active | 9021 |
| wh3 | ngn | Client portal requests | ngn.client.request.received | https://hooks.weirlabs.ai/in/ngn/portal | whsec_••••77e0 | active | 412 |

Invoices: INV-2026-011 −4 D £1,840.00 Paid; INV-2026-010 −34 D £1,622.40 Paid; INV-2026-009 −65 D £1,505.10 Paid.

### 7.11 Sample guests and traffic data (for the demo traffic generator, T4.6)

Arvel guests `[name, reservation, unit, phone, email]`: Amelia Hart AA-24811 Shoreditch 4.12 +44 7700 900112 amelia.hart@mail.example; Jonas Weber AA-24830 Shoreditch 2.03 +49 151 5550 1234; Sofia Russo AA-24847 Old Street 6.01 +39 312 555 0198; Kwame Mensah AA-24852 Old Street 3.07 +44 7700 900417; Hannah Cole AA-24866 Shoreditch 5.05 +44 7700 900665; Diego Alvarez AA-24871 Hoxton 1.02 +34 600 555 019; Mei Lin AA-24879 Hoxton 2.11 +44 7700 900288; Oliver Grant AA-24890 Old Street 7.04 +44 7700 900931; Fatima Noor AA-24902 Shoreditch 3.09 +44 7700 900540; Lucas Moreau AA-24915 Hoxton 4.06 +33 6 55 50 12 34 (emails `first.last@mail.example`).
DK guests: Freja Nielsen NA-11802 Nørrebro 2.4; Mads Larsen NA-11815 Vesterbro 1.1; Ida Hansen NA-11829 Østerbro 3.2; Elias Berg NA-11840 Vesterbro 4.3.
NGN briefs `[clientId, city, budget, nights]`: CL-2201 Amsterdam 2800 90; CL-2207 Dublin 3200 180; CL-2213 Lisbon 2100 60; CL-2219 Berlin 2500 120; CL-2225 Copenhagen 3600 30.
Contractors by category: heating/plumbing Cityflow Plumbing; electrical Brightline Electrical; appliance HomeFix London; wifi NetCare; other HomeFix London.
Guest messages by intent (arvel): early (4), issue (5, with category), refund (3), general (5), amend (2); DK: issue (3), general (3); verbatim in `data.js` `MSGS`/`DK_MSGS`.
Generator mix: arvel guest message 50, PMS booking 13, duplicate booking (same idempotency key `pms:{rid}`) 3, DK message 14, NGN request 7. Arvel intents: early 26, issue 27, refund 9, general 31, amend 7; DK: issue 50, general 50.
Event shapes: `guest.message.received` `{ conversationId: 'conv_{5 digits}', channel: WhatsApp|Web chat|Email, guestName, reservationId, unit, message }` source channel "Guest channels"; `pms.booking.created` `{ reservationId 'AA-25xxx', guestName, unit, arrival, nights 2..14, channel Direct|Booking.com|Expedia|Corporate }` source webhook "PMS bookings webhook"; `ngn.client.request.received` `{ clientId, city, budget, nights, moveIn YYYY-MM-DD }` source webhook "Client portal"; `schedule.daily_digest` `{ cron, firedAt }` source schedule "Cron 0 7 * * *".

### 7.12 Node type catalogue (data.js `NT`, palette categories `CATS`)

| type | Label | Category | Icon | Description | Ports |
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

Palette category labels: trigger "Triggers", action "Low-code actions", code "Custom code", agent "AI", control "Control", human "People", emit "Events".

## 8. Formatting helpers (copy conventions)

- Time `HH:mm:ss` (local); date `en-GB` "5 Dec 2026"; date-time `{date}, {time}`.
- Relative: "just now" (< 5 s), "{s}s ago", "{m}m ago", "{h}h ago", "{d}d ago".
- Duration: "–" (null), "{n}ms", "{n.n}s", "{m}m {s}s".
- Numbers `en-GB`; money `£1,234.56` (2 dp), fine cost `£0.0123` (4 dp); plurals "1 agent" / "2 agents".
- Initials: first letter of up to two words, upper case.

## 9. Prototype-only mechanics (not to build)

- Live pill toggling a client-side event simulation; "Pause/Resume live simulation" palette action and its toasts ("Simulation paused" … "In-flight runs are frozen too.").
- Random traffic generator, replay of the last 65 minutes at boot (`seedHistory`), forced failure of `f_dispatch`, hop-9 loop demo event, digest every 2.5 minutes, agent outcome weights and step random failure rates (`NT.fail`, `dur`).
- Auto-deciding approvals after 45 to 110 s by named members.
- Seed notifications synthesised at boot from the last 3 pending approvals and last 2 blocked events.
- cyrb53 16-hex hashing and 16-zero genesis hash; in-memory caps (2500 events, 1200 runs, 9000 ledger entries, 60 notifications).
- "Copy manually" fallback dialog ("Your browser blocked clipboard access in this frame…").
- Pre-boot "Starting Weir and replaying the last hour of events…" text.
- Profile dialog "Passkeys: 1 registered" hard-coded.
