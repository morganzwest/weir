# Prototype notes: authentication and onboarding

Source: `docs/prototype/js/pages-auth.js` (plus helpers in `core.js`, seed data in `data.js`, styles in `styles.css`).
Covers: sign in, two-factor (OTP and recovery code), passkey and SAML SSO sign-in, sign-out, forgot password, sign-up wizard.
Requirements: FR-01, FR-10 to FR-16. Tasks: T1.1, T7.2, T7.3, T7.5.

## 1. Routing and guards

| Prototype hash | Page title (`P.x.title`) | Production route (CONVENTIONS §8) |
|---|---|---|
| `#login` | Sign in | `/(auth)/sign-in` |
| `#mfa` | Two-factor authentication | `/(auth)/two-factor` |
| `#signup` | Create organisation | `/(auth)/sign-up` |
| `#forgot` | Reset password | `/(auth)/forgot-password` |

- Auth routes: `login`, `signup`, `forgot`, `mfa`.
- No session + non-auth route → redirect to `login`. Empty hash → `overview` if signed in, else `login`.
- Session + auth route (except `mfa`) → redirect to `overview`.
- `mfa` with no pending user → redirect to `login`.
- After sign-in: go to `S.ui.afterLogin` if set, else `overview` (the prototype never sets `afterLogin`; return-to is a stub).
- Live data and sidebar refresh are paused while on auth routes.

## 2. Shared auth layout (`authWrap`)

Two-column grid (`.auth`), each column `minmax(0,1fr)`, full height, scrolls.

**Left: art panel** (`.auth-art`), background `#09090b`, text `#fafafa`, padding 40px, column with space-between. Hidden below 900 px (single column, form only).
- Background SVG (decorative, `aria-hidden`): 24px dot grid (`#27272a`), curved paths (`#3f3f46`, 1.5px) with animated dots (white, 2.4 s loop; the feedback path dot is `#60a5fa`, 4 s loop, dashed path).
- Diagram nodes: `Agent` (label in `#93c5fd`), `Webhook`, `Schedule` → `Gateway` (white filled box, bold dark text) → `Flow`, `Flow`. Dashed loop from lower Flow back into Gateway labelled `emits back to the bus` (`#60a5fa`).
- Top: brand row, `workflow` icon (lg) + `Weir` (600, 17px).
- Bottom: blockquote (18px): `Agents trigger processes. Processes run durably. Every step lands on an append-only ledger you can verify.` Footer (13.5px, `#a1a1aa`): `Event-driven automation for agentic teams`.

**Right: form panel** (`.auth-form`), centred, padding 40px 24px. Content box `.auth-box` max-width 380px (sign-up: 440px). `h1` 24px centred; `.sub` muted, centred, margin 6px 0 22px.

## 3. Sign in (`#login`)

Initial state: email = remembered email from local storage, else `morgan.west@nqg.example`; remember = on; password hidden. On mount, focus the password field.

| Region | Content (verbatim) |
|---|---|
| Heading | `Sign in to Weir` |
| Subtitle | `Use your work account to continue.` |
| Field 1 | Label `Work email`, `type=email`, `autocomplete=email` |
| Field 2 | Label `Password`, right-aligned link on the label row `Forgot password?` → forgot page. Input `autocomplete=current-password`, placeholder `At least 8 characters`. Inline icon button toggles visibility, `aria-label` `Show password` / `Hide password` (icon `eye` / `eye-off`); keeps typed value and focus. |
| Checkbox | `Keep me signed in on this device` (checked by default) |
| Submit | `Sign in` (block, large). Busy: spinner + `Signing in…`, disabled. |
| Divider | `or continue with` (line either side) |
| Alt buttons (2-col grid, outline) | `building-2` icon + `SAML SSO`; `fingerprint` icon + `Passkey` |
| Footer | `New to Weir?` link `Create an organisation` → sign-up |
| Info alert | Title `Prototype sign-in`, body `Any email and a password of 8 or more characters works. The next screen accepts any 6 digits.` (prototype only) |

Validation (client, `novalidate` form), errors inline under field, `aria-invalid`, `aria-describedby` on email error; focus first invalid field:
- Email regex `^[^@\s]+@[^@\s]+\.[^@\s]+$` fails → `Enter a valid work email address.`
- Password length < 8 → `Password must be at least 8 characters.`

Success: 700 ms busy, if remember is on store email locally, set pending user, go to two-factor screen. No wrong-credential path exists in the prototype.

### SAML SSO dialog (button `SAML SSO`)
- Title `Sign in with SAML SSO`. Description `Enter your organisation’s domain. We’ll redirect you to your identity provider.`
- Field `Organisation domain`, placeholder and default value `nqg.example`.
- Hint `Configured providers: Microsoft Entra ID (nqg.example).`
- Footer: `Cancel` (outline), `Continue` (submit).
- Domain without a `.` → error toast `Enter a domain` / `For example nqg.example`.
- Success: close dialog, toast `Redirected to Microsoft Entra ID` / `Identity confirmed for <domain>`, pending user `morgan.west@<domain>`, sign in after 500 ms. **Skips the two-factor screen.**

### Passkey (button `Passkey`)
- No ceremony shown. Toast `Passkey verified` / `Signed in with the passkey on this device.`, signs in as remembered email (or `morgan.west@nqg.example`) after 400 ms. **Skips the two-factor screen.**

## 4. Two-factor (`#mfa`)

| Region | Content |
|---|---|
| Icon | Large round avatar with `lock` icon, centred above heading |
| Heading | `Check your authenticator` |
| Subtitle | `Enter the 6-digit code for <pending email>.` (fallback `your account`) |
| OTP mode | Group `role=group` `aria-label="6-digit code"`, 6 inputs (44×48px, 20px text, gap 8px, centred), `inputmode=numeric`, `maxlength=1`, `aria-label="Digit N"`; first input `autocomplete=one-time-code`, others `off`. |
| Recovery mode | Field `Recovery code`, monospace, placeholder `xxxx-xxxx-xxxx`, `autocomplete=one-time-code` |
| Error | Centred under inputs |
| Checkbox | `Trust this device for 30 days` (checked by default) |
| Submit | `Verify`; busy: spinner + `Verifying…` |
| Footer row (small, muted, space-between) | Toggle `Use a recovery code` / `Use authenticator code`; link `Back to sign in` (clears pending user) |

OTP input behaviour:
- Focus first digit on mount (recovery field when in recovery mode).
- Non-digits stripped; keeps last typed digit; advances to next box.
- Backspace on an empty box moves to the previous box and clears it.
- Paste: digits only, first 6 distributed from box 1; focus moves to the next empty box (or last); 6 digits auto-submit.
- All 6 filled → auto-submit.
- Toggling mode clears the error.

Validation:
- OTP not exactly 6 digits → `Enter all 6 digits.`
- Recovery code with fewer than 12 characters after removing `-` → `Recovery codes have 12 characters.`
- Success after 600 ms → finish sign-in. Prototype accepts any code; trust checkbox value is not used.

### Finish sign-in
- Session = member matching the email (name, role) or, if none, a name derived from the email local part (title-cased, `.`/`_` to spaces) with role `Owner`.
- Toast (not after sign-up) `Welcome back, <first name>` / `Live events are streaming in from all three workspaces.`
- Navigate to Overview.

## 5. Sign out (user menu → `Sign out`)

Confirmation dialog: title `Sign out?`, description `You will need your password and authenticator code to sign back in.`, buttons `Cancel`, `Sign out` (not destructive styling). Confirm clears session and goes to sign-in.

User menu (sidebar footer, for reference): header = email; `Profile and security`, `Toggle light/dark theme`, `Keyboard shortcuts`, separator, `Sign out`. The Profile and security dialog shows Name (editable), Email (read only), Role, `Two-factor`: `Authenticator app` or `Off`, `Passkeys`: `1 registered` (static). No enrolment, passkey registration or session list exists anywhere in the prototype.

## 6. Forgot password (`#forgot`)

Request state:
- Heading `Reset your password`; subtitle `We’ll email you a link to set a new password.`
- Field `Work email` (`type=email`), prefilled with remembered email or empty.
- Submit `Send reset link` (block, large).
- Footer link `Back to sign in`.
- Invalid email → inline `Enter a valid email address.` (note: differs from sign-in copy).

Sent state (shown for any valid email, account existence never revealed):
- Icon avatar `mail-check`; heading `Check your email`.
- Body `If an account exists for <email>, a reset link is on its way. It expires in 30 minutes.`
- Button `Back to sign in` (outline, block); resets the page state.

There is no "set new password" landing page in the prototype.

## 7. Sign-up wizard (`#signup`)

Frame: progress bar of 4 segments (filled up to the current step, `aria-label="Step N of 4"`), caption `Step N of 4`. Headings and subtitles left-aligned on this page. Footer row: step 1 `Cancel` (ghost link to sign-in), later steps `Back` (outline); primary `Continue` (steps 1 to 3) or `Create organisation` (step 4). Errors inline; on error focus the first `aria-invalid=true` field. Back clears errors. Values persist between steps.

Defaults: region `uk`, size `51-200`, providers Anthropic on and others off, sample organisation on, terms off.

### Step 1: account
- `Create your account` / `You’ll be the owner of a new organisation.`
- `Full name` (`autocomplete=name`), `Work email` (`type=email`), `Password` (`autocomplete=new-password`).
- Password strength meter below the field (6px bar, label 90px right-aligned, `aria-live=polite`), live updated. Score 0 to 4, one point each: length ≥ 8; length ≥ 12; upper and lower case; digit and symbol. Labels: `Too short`, `Weak`, `Fair`, `Good`, `Strong` (empty when no password). Bar width = score × 25%. Colour: score < 2 bad (red), 2 warn (amber), ≥ 3 default.
- Checkbox: `I agree to the` link `terms` `and the data processing agreement`. Link opens dialog title `Terms and data processing`, body `Prototype placeholder. Your organisation’s data, prompts and ledger entries are processed in the region you choose, encrypted at rest with per-tenant keys, and never used to train models. Model providers are your own sub-processors under your keys.`, button `Close`.
- Errors: name < 2 chars → `Enter your full name.`; email regex fail → `Enter a valid work email.`; strength score < 2 → `Use at least 8 characters with a mix of letters, numbers or symbols.`; terms unchecked → `You need to accept the terms to continue.`

### Step 2: organisation
- `Your organisation` / `Each organisation is an isolated tenant with its own data, keys and billing.`
- `Organisation name`.
- `Workspace URL`: prefix addon `weirlabs.ai/` + slug input. Slug auto-derived from the name until the user edits the slug. Slugify: lower case, runs of non `[a-z0-9]` → `-`, trim leading/trailing `-`, max 30 chars (applied on every keystroke in the slug field too).
- Live slug status under the field: taken → `circle-x` icon + `weirlabs.ai/<slug> is taken` (error); < 3 chars → `At least 3 characters` (error); else `circle-check` + `Available` (success colour). Empty → nothing.
- `Data region` (radio cards, fieldset legend):
  | Value | Label | Description | Stored as |
  |---|---|---|---|
  | `uk` | United Kingdom | London. Data never leaves the UK. | `UK (London)` |
  | `eu` | European Union | Frankfurt, with EU model routing. | `EU (Frankfurt)` |
  | `us` | United States | Virginia. | `US (Virginia)` |
- `Company size` select: `1-10`, `11-50`, `51-200`, `201-1000`, `1000+`.
- Errors: org name < 2 chars → `Enter your organisation name.`; slug < 3 or taken → `Choose an available URL.`

### Step 3: model providers
- `Connect model providers` / `Bring your own keys. Agents can use any connected provider and you can switch per agent.`
- One card per provider with checkbox; when checked shows a small monospace key input, placeholder `<prefix>… (optional, add later)`, `aria-label="<Provider> API key"`:
  | Key | Label | Placeholder prefix |
  |---|---|---|
  | anthropic | Anthropic | `sk-ant-` |
  | openai | OpenAI | `sk-` |
  | google | Google Gemini | `AIza` |
  | mistral | Mistral | (none) |
- Hint `Keys are encrypted with a per-tenant key and never shown again.`
- No validation; keys optional. Azure OpenAI is not offered here.

### Step 4: invites
- `Invite your team` / `They’ll get an email to join <org name or "your organisation">.`
- Textarea `Email addresses`, 3 rows, placeholder `name@company.com, another@company.com`.
- Hint `Separate with commas or new lines. Everyone joins as Builder; change roles later.`
- Switch card: `Open the sample organisation first` / `Explore a live hospitality setup with agents, flows and events before building your own.` (on by default).
- Error: any token (split on whitespace/commas) failing the email regex → `Check <bad1>, <bad2>`.

### On `Create organisation`
1. Organisation `{ id: org_<slug>, name, plan: 'Trial', region: <stored label>, slug, created }`.
2. Workspace `{ id: ws_<slug>, name: 'Production', desc: 'Your first workspace' }`.
3. Workspace policies copied from the sample workspace `arvel`, `updated` now, `by` = user name.
4. Providers for all five (anthropic, openai, google, mistral, azure): `connected` with key hint `first6…last4` and region `EU data processing` when a key was entered for a checked provider, else `disconnected`.
5. Member: the user, role `Owner`, status `active`, `mfa: true`.
6. Each invite: member with name = email local part, role `Builder`, status `invited`, `mfa: false`. No ledger entries written.
7. Signs in directly (no two-factor step), no welcome-back toast. Lands on the sample org (`nqg` / `arvel`) if the sample switch is on, else the new org's Production workspace.
8. Toast `<org name> is ready` / sample on: `You are viewing the sample organisation. Switch to yours from the workspace menu.`; sample off: `Follow the checklist on Overview to build your first automation.`

## 8. Seed data relevant to auth

- Organisation `nqg`, `Northquay Group`, plan `Enterprise`, region `UK (London)`, slug `nqg` (the only taken slug).
- Workspaces: `arvel` Arvel Apartments (Serviced apartments, London), `ndk` Nordly Apartments (Serviced apartments, Copenhagen), `ngn` Northquay Global Network (Global relocation services).
- Members (org `nqg`):
  | ID | Name | Email | Role | Status | 2FA | Note |
  |---|---|---|---|---|---|---|
  | u1 | Morgan West | morgan.west@nqg.example | Owner | active | on | |
  | u2 | Priya Shah | priya.shah@nqg.example | Admin | active | on | |
  | u3 | Tom Hughes | tom.hughes@nqg.example | Approver | active | on | Duty manager, Arvel |
  | u4 | Sam Okafor | sam.okafor@nqg.example | Approver | active | on | Finance |
  | u5 | Lena Madsen | lena.madsen@nqg.example | Builder | active | off | |
  | u6 | Daniel Brooks | daniel.brooks@nqg.example | Viewer | invited | off | |
- SSO: Microsoft Entra ID for domain `nqg.example`. Settings > General offers `Microsoft Entra ID (SAML)`, `Google Workspace`, `Okta (SAML)`, `Not configured`, and checkbox `Require two-factor authentication for all members` (default on).
- Settings > Members row action `Reset two-factor`: confirm `Reset 2FA for <name>?` / `They must set up an authenticator at next sign-in.` / button `Reset`; toast `Two-factor reset`.

## 9. Accessibility and copy details
- Every field has a visible label; errors set `aria-invalid`; focus moves to the first invalid field.
- `lang="en-GB"`. Curly apostrophes in copy (`organisation’s`, `We’ll`, `You’ll`, `They’ll`). Ellipsis character in busy labels (`Signing in…`, `Verifying…`).
- Toasts live in a `role=status` `aria-live=polite` region.
