# ADR 0004: one organisation per install

- **Status:** Accepted.
- **Date:** 2026-12-24
- **Requirements:** FR-01 (sign-up), FR-12 to FR-14 (SSO, SCIM, invitations), SEC-01 (tenant isolation)
- **Decisions this builds on:** Better Auth's own sign-up route is closed; pre-authentication lookups go through SECURITY DEFINER functions; the fake model providers are refused in production

## Context

Weir is installed by the organisation that uses it. Sign-up was written for a hosted service, where anyone may create an organisation at any time. On a company's own server that would let any visitor create a second organisation. The owner decided: one organisation per install, the first person becomes its Owner, and everyone else joins by invitation, SSO or SCIM. Tenant isolation stays in the code.

Row level security shows the app's role (`weir_app`) only the organisation in `app.org_id`, so the app cannot see whether another organisation exists. Two people may also finish sign-up at the same moment.

## Options

| Option | For | Against |
|---|---|---|
| A. An install-wide settings table with a "claimed" flag | Room for more settings later | Needs a backfill, and can disagree with the organisations that actually exist (a restored backup, a seed) |
| B. A unique index that allows one row in `organisations` | The database enforces it everywhere | Breaks installs that already have several organisations, and most tests |
| **C. Two guarded functions that read `organisations`** | Always true to the data, no backfill, reveals one yes or no | Only `signUpOwner` is covered, so any new way to create an organisation must call it |

## Decision

Option C, in migration 0075.

- `install_has_organisation()` returns whether any organisation exists. The set-up and sign-in pages use it.
- `install_claim()` takes an install-wide lock held until the transaction ends, then answers the same question. `signUpOwner` calls it before it writes anything. A second sign-up waits for the first, then is refused, or succeeds if the first rolled back.
- Both are owned by `weir_owner` and return a boolean. The policy that lets them read `organisations` applies to `weir_owner` only.
- A refused set-up gets the same answer whether or not the email has an account.
- `WEIR_ORGANISATIONS=many` lifts the limit for test suites. With `NODE_ENV=production` it is refused unless `WEIR_ALLOW_MANY_ORGANISATIONS=true`, the same pattern as `WEIR_MODEL_PROVIDERS=fake`: the release gate tests production builds against a seeded database.
- `setup` becomes a reserved organisation address, because the first-run link is `/setup?token=...`.

### Who may set the install up

A server is on the network before anyone has set it up, so "the first visitor becomes Owner" would let a stranger claim it.

| Option | For | Against |
|---|---|---|
| A. The first visitor claims it | Nothing to configure | Anyone who finds a new server first owns it |
| B. Create the Owner in the installer, in the terminal | No open page at all | Passwords typed in a terminal, and no two-factor or passkey step |
| **C. A one-time link with a secret from the installer** | Proves the person can read the server's settings, works in a browser | The installer must make and print the secret |

Option C.

- The installer puts `WEIR_SETUP_TOKEN` (at least 32 characters, 64 in practice) in the console's environment and prints `/setup?token=...`. Without the right token the page has no form, and `setUpInstallAction` checks the token again.
- The token stays in the settings after set-up. It is refused as soon as an organisation exists, so the link works once.
- The Owner's email is stored as verified and they are signed in straight away. The link already proves who they are, and an install may have no email.
- The old four-step wizard is gone. Model providers and invitations are in the set-up guide. `/sign-up` redirects to `/setup`.

### Email is optional

`SMTP_URL` may be unset. Weir then sends no email: invitations give the inviter a link to pass on (shown once, because only its hash is stored), Members says that email is off, and the forgotten password page says that this server cannot send one. SSO, SCIM and passkeys do not need email.

## Consequences

- Without email nobody can reset a forgotten password themselves.

- Installs that already have several organisations keep working. Sign-up is closed on them.
- `pnpm db:seed` works on an empty database, or again on the one it seeded. On an install with a different organisation it stops with an explanation.
- If every organisation were deleted by hand, sign-up would open again.
- New code that creates an organisation must call `claimInstall()` first.
