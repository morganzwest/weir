# Phase 4 release gate: people and agents in the loop

BUILD_PLAN Phase 4 outcome: approvals, waits and agent-to-agent chains as in the prototype, and the
release-gate journeys 1 to 4 of SPEC §12 item 1 passing as Playwright tests against the
containerised stack.

## What is here

| Path | What it is |
|---|---|
| `../../scripts/gate.mjs` (`pnpm test:gate`) | The runner: a fresh `weir-gate` compose project (apps overlay + fake models + this overlay), `pnpm db:migrate`, `pnpm db:seed` with `WEIR_MODEL_PROVIDERS=fake`, then the gate suite. `--repeat N`, `--no-build`, `--reuse`, `--down`; Playwright arguments after a second `--`. |
| `docker-compose.gate.yml` | Overlay: Postgres on tmpfs (every start is a fresh database), `:gate` image tags (the dev images are never replaced), the partner stub, and the engine allowed to reach it and trusting its CA. |
| `partners/server.mjs` | HTTPS stand-in for the seeded "SMS gateway" and "Payments" connections, answering as `api.sms-gateway.example` and `api.payments.example` on the compose network. Honours `Idempotency-Key`; logs host, path and key, never bodies. |
| `make-certs.sh` | Throwaway CA and certificate for those two names (in `.certs/`, gitignored). The runner makes them when missing. |
| `apps/console/e2e-gate/*.gate.ts` | The four journeys; `apps/console/playwright.gate.config.ts` runs them one after another with no retries. |

The stack uses its own host ports so it can run next to the dev stack: web
http://127.0.0.1:3300, api 3301, engine 3302, Postgres 5442, Mailpit http://127.0.0.1:8035,
Jaeger 16696. Sign in as `morgan.west@nqg.example` / `weir-demo-password` (owner) or
`tom.hughes@nqg.example` (approver).

## Run it

```sh
pnpm test:gate                      # build, fresh stack, migrate, seed, journeys 1 to 4
pnpm test:gate -- --repeat 3        # the release bar: three green runs in a row
pnpm test:gate -- --reuse -- -g "journey 3"   # one journey against the stack that is up
pnpm test:gate -- --down            # stop it (nothing is left on disk)
```

Needs Docker, `sh` and `openssl` (Git Bash on Windows), and the repository installed
(`pnpm i --frozen-lockfile`) for the migration, the seed and Playwright.

## The journeys

1. **Sign-in with two-factor** (FR-10). A new owner signs up and verifies the email
   (Mailpit), sets up an authenticator from the account menu (password, QR and key, first code,
   ten recovery codes, "I've saved these codes"), signs out, and signs in with the password and a
   TOTP code; a wrong code is refused; a recovery code works once and a used one is refused. Axe on
   the code screen in light and dark at 1440 px and 360 px.
2. **Playground early check-in with approval and reply** (FR-73, FR-80..84). The guest asks to
   arrive before noon; Guest Experience calls `guest.checkin.early_request`; the policy step
   decides `approve_with_fee` (the prototype's heuristic in the fake model), so "Duty
   manager sign-off" parks the run. Tom Hughes approves it in the Approvals inbox; the run resumes
   and hands back to Guest Experience; the guest gets the fee reply in the conversation.
3. **Maintenance chain with await reply** (FR-23, FR-61, T4.3). "Maintenance triage" emits
   `maintenance.dispatch.requested` and waits; "Contractor dispatch" books the contractor through
   the SMS gateway (the stub) and emits `maintenance.dispatch.confirmed`, which resumes triage in
   the publish transaction; the guest is told the work order reference.
4. **Refund with rejection** (FR-80..84). "Finance approval" parks the refund; the inbox
   refuses a rejection without a reason, then records it with one (hashed on the ledger, never
   copied); "Tell guest refund is declined" runs, nothing reaches the payment provider, and the
   guest is told.

Journeys 3 and 4 use a new custom Playground guest (a fresh reservation number); journey 2 uses
the sample guest Amelia Hart (AA-24811), because "Update arrival time" changes a reservation the
PMS stub must know, and asks for a different morning time every minute. So the flows' idempotency
settings never skip a run when the suite is repeated on the same stack.
