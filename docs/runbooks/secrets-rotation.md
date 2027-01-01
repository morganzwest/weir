# Runbook: rotating secrets

- **Task:** BUILD_PLAN T8.4 · **Requirements:** SEC-03, SEC-04, SEC-08
- **Who:** an operator with SSH or SSM access to the host. Steps marked **[owner credentials]** need the owner's cloud account (AWS console or CLI, DNS, registry) and cannot be done from CI.
- **When:** on the schedule below, at once when a secret may have leaked (a laptop lost, a log or screenshot with a value, a departing operator with access), and after any security incident.

Never paste a secret into a ticket, chat, commit, shell history or log. Generate it on the host, write it straight into the config store, and confirm by behaviour (the app starts, a sign-in works), not by printing it.

```bash
# A new random secret, 48 bytes base64url (no padding): fine for every variable below.
openssl rand -base64 48 | tr '+/' '-_' | tr -d '='
```

## 1. Inventory

| Secret | Where it lives | Used by | Schedule | Effect of rotating |
|---|---|---|---|---|
| KEK (`WEIR_KEK_*`: AWS KMS key, Vault transit key or local key file) | AWS KMS / OpenBao / `/opt/weir/secrets/kek` | web, api, engine (vault) | KMS: automatic yearly (no action). Key change: on compromise or provider move | None for users if done as in §3 |
| Organisation data keys (`org_data_keys`) | Postgres, wrapped by the KEK | vault | Yearly, or per organisation on request | None; new values use the new version |
| `BETTER_AUTH_SECRET` | `compose-env` (`/opt/weir/.env` or SSM `/weir/<env>/compose-env`) | web, api (session cookies, TOTP secret encryption, throttle keys) | On compromise only (see §4) | Everyone signs in again |
| `SANDBOX_SECRET` | `compose-env` | engine to sandbox | Yearly | A few seconds of code step retries |
| `ENGINE_CAPABILITY_SECRET` | `compose-env` | engine (signs `weir.fetch` capability tokens) | Yearly | In-flight code steps retry |
| Postgres passwords (`POSTGRES_SUPERUSER_PASSWORD`, `WEIR_OWNER_PASSWORD`, `WEIR_APP_PASSWORD`) | `compose-env` | postgres, migrate, every app | Yearly | Brief restart of the apps |
| `SMTP_URL` credentials | `app-env` / `compose-env` | web (sign-in and invitation email), engine (approval alert email) | With the email provider's policy | Emails queue during restart; alert emails are retried |
| VAPID key pair (`WEIR_VAPID_PUBLIC_KEY`, `WEIR_VAPID_PRIVATE_KEY`) | `app-env` | web (browser subscriptions), engine (signs browser alerts) | On compromise only (see §8) | Every browser alert subscription stops working; members turn browser alerts off and on again in each browser |
| `WEIR_HUBSPOT_CLIENT_SECRET` (optional; `docs/runbooks/hubspot-app.md`) | `app-env` | web, engine ("Connect with HubSpot" code exchange, token renewal and revocation), api (signatures of the app's webhooks and the Create Weir event workflow action) | On compromise only: rotate it in the HubSpot app's Auth tab, put the new value in `app-env` and deploy web, api and engine straight away | A renewal HubSpot refuses in between marks that OAuth connection "Needs attention" until someone connects it with HubSpot again. Calls HubSpot signed with the old secret are refused (401: webhook calls are dropped and workflow actions fail for the enrolled records), and polling still reads every message. Private app connections are not affected |
| WAL-G storage credentials (instance role on AWS; `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` elsewhere) | instance role / `compose-env` | postgres (backups) | Instance role: none. Static keys: 90 days | None if done as in §7 |
| Registry pull credential (`ghcr-pull` or ECR role) | SSM / `/opt/weir/config` | deploy script | 90 days for tokens | None |
| Tenant secrets: API keys, webhook signing secrets, SCIM tokens, provider keys, connection credentials, MCP connector credentials and sign-in tokens, MCP redaction keys, MCP OAuth tokens and client secrets, HubSpot tokens and client secrets | Postgres (hashed or vault-sealed) | tenants | Tenants rotate in the console | See §9 |

## 2. Before any rotation

1. Check the last restore drill passed (`docs/runbooks/restore.md`) and take a base backup:
   `systemctl start weir-walg-backup.service` (or, as root in `/opt/weir`,
   `docker compose --profile backup run --rm --no-deps walg`), or wait for the nightly one.
2. Note the current release: `cat /opt/weir/RELEASE`.
3. Announce a short window if the rotation signs people out (§4) or restarts apps.
4. Keep the old value available until step "verify" passes (in the config store's version history: SSM keeps parameter versions; for files, `cp -p .env .env.before-rotation` with mode 0600, deleted at the end).

## 3. KEK (key-encryption key)

The vault wraps every organisation's data keys with the KEK. Values sealed under data keys never need re-encrypting for a KEK change; only the data keys are re-wrapped.

**AWS KMS automatic rotation** (yearly, enabled by Terraform): nothing to do. KMS keeps old key material for decryption.

**Changing to a new KEK** (compromise, moving provider, moving from local file to KMS):

1. **[owner credentials]** Create the new key (KMS: `aws kms create-key`, or add it to Terraform and apply; Vault transit: `vault write -f transit/keys/<name>`). Grant the instance role `kms:Encrypt`, `kms:Decrypt`, `kms:GenerateDataKey` on it.
2. In `compose-env`, copy the current `WEIR_KEK_*` settings to `WEIR_KEK_PREVIOUS_*` (same suffixes), then set `WEIR_KEK_*` to the new key.
3. Deploy (restart web, api, engine): `weir-deploy <current tag> /opt/weir/releases/<current tag>`.
   New data keys are wrapped with the new KEK; old ones still unwrap through the previous one.
4. Re-wrap every organisation's data keys:
   from an operator checkout of the release tag, `pnpm vault:rewrap` with `DATABASE_URL` set to the
   owner URL through an SSH or SSM port forward to the host's Postgres, and the same `WEIR_KEK_*`
   and `WEIR_KEK_PREVIOUS_*` settings as the host (**[owner credentials]** for KMS access from the
   operator's machine). The images carry no pnpm, by design. It prints organisation IDs and counts
   only, and is safe to run again.
5. Verify: run it again and confirm `0` re-wrapped; open Settings > Model providers and Developers > Connections in the reference tenant and run "Test" on one of each (decrypts through the new KEK).
6. Remove `WEIR_KEK_PREVIOUS_*` and deploy again. Wait at least 5 minutes after step 4 first: processes cache unwrapped data keys for 5 minutes.
7. **[owner credentials]** Schedule deletion of the old KMS key (30-day waiting period) or disable the old transit key. Delete an old local key file with `shred -u`.

**Rotating organisation data keys** (yearly, or one organisation on request):
`pnpm vault:rewrap -- --rotate-data-keys` starts a new data key version for every organisation; new secrets use it and old values keep opening. Values move to the new version when they are next saved (rotate in the console). To crypto-shred an organisation that has left, delete its `org_data_keys` rows as part of the organisation deletion procedure.

## 4. `BETTER_AUTH_SECRET`

This signs session cookies and encrypts TOTP two-factor secrets. Replacing it outright would make every enrolled authenticator fail. Better Auth 1.7 supports versioned secrets: `BETTER_AUTH_SECRETS="<new version>:<new>,<old version>:<old>"`; the first entry signs and encrypts, older entries and `BETTER_AUTH_SECRET` (the "legacy" secret) still decrypt.

1. Generate the new secret. In `compose-env` set `BETTER_AUTH_SECRETS=2:<new>,1:<current value>` for both web and api (they verify the same cookies) and leave `BETTER_AUTH_SECRET` as it is.
2. Deploy. Everyone is signed out (cookies signed with the old secret are refused) and signs in again; two-factor codes keep working because TOTP secrets still decrypt with the old version.
3. Verify on staging first, then production: sign in with a password and TOTP account, a passkey account and an SSO account; open the live stream (the Events page updates).
4. The old secret must stay listed until every TOTP secret has been re-encrypted. Ask enrolled users to re-enrol (Profile and security > Two-factor > Set up again), or keep the old entry; it is only usable for decryption. Record the decision in the incident or change ticket.
5. When the secret leaked (rather than routine), also treat TOTP secrets as exposed: require every member to re-enrol two-factor (Settings > Members > "Reset two-factor" on each member) and then drop the old version from `BETTER_AUTH_SECRETS`.

## 5. `SANDBOX_SECRET` and `ENGINE_CAPABILITY_SECRET`

Both are shared between containers on one host, so they change together in one deploy.

1. Generate new values (at least the minimum length the config checks: 32 characters) and write them to `compose-env`.
2. Deploy: `weir-deploy <current tag> /opt/weir/releases/<current tag>`. Compose recreates engine and sandbox; a code step running during the restart fails with a retryable error and pg-boss retries it with the run's idempotency key (`runId:nodeId:firstAttempt`).
3. Verify: start a test run of any flow with a code step in the reference tenant and confirm it completes; the engine log must show no 401 answers from the sandbox.

## 6. Postgres role passwords

1. Generate new passwords. Connect as the superuser: `docker compose exec postgres psql -U postgres`.
2. `ALTER ROLE weir_app PASSWORD '<new>';` and likewise for `weir_owner` (type the value at a `\password weir_app` prompt instead, so it never appears in `psql` history).
3. Update `WEIR_APP_PASSWORD`, `WEIR_OWNER_PASSWORD` and the URLs built from them in `compose-env`, then deploy. Existing connections keep working until the apps restart; new ones use the new password.
4. Superuser: `\password postgres`, then update `POSTGRES_SUPERUSER_PASSWORD` (used only by the init scripts and the operator).
5. Verify: `/health` on web, api and engine through Caddy; the next deploy's migrate step connects as `weir_owner`.

## 7. Storage and registry credentials

- **AWS with instance roles:** nothing to rotate; credentials come from IMDSv2 and expire hourly.
- **Static S3-compatible keys** (R2, B2, Wasabi, Hetzner): **[owner credentials]** create a second key in the provider console scoped to the backup bucket, put it in `compose-env`, deploy, run `backup.sh` and confirm the new base backup appears, then delete the old key.
- **Registry token:** **[owner credentials]** create a new read-only token, update SSM `/weir/<env>/ghcr-pull` (or the file), run a deploy (it pulls), then revoke the old token.

## 8. VAPID keys (browser alerts)

Browser alerts (Web Push) are signed with a P-256 key pair. Browsers subscribe with the public key, so a subscription only works with the pair it was made with. Both keys are optional: without them Profile > Notifications hides browser alerts and the engine sends none.

**Create a pair** (first time, or to turn browser alerts on):

1. On a trusted machine with Node.js, run the command in `.env.example` (under "Browser alerts"). It prints `WEIR_VAPID_PUBLIC_KEY=` (87 characters, starting with `B`) and `WEIR_VAPID_PRIVATE_KEY=` (43 characters), both base64url. Do not run it where shell output is logged.
2. Add both lines to `app-env`, which the production compose file passes to web, api and engine. Web and the engine each need both keys: when either is missing or malformed, web hides browser alerts and the engine sends none. Keep a copy in the owner's password manager.
3. Deploy: `weir-deploy <current tag> /opt/weir/releases/<current tag>`.
4. Verify: open Profile > Notifications in the reference tenant. The **Browser** column and the **Browser alerts** card appear. Select **Turn on browser alerts**, then raise an approval in a test workspace with a live (not test) run and confirm the alert arrives. The engine log must not show "WEIR_VAPID_PUBLIC_KEY or WEIR_VAPID_PRIVATE_KEY is not set".

**Rotate the pair** only when the private key may have leaked. There is no overlap: subscriptions made with the old public key are refused by the push services once the engine signs with the new key.

1. Create and deploy a new pair as above.
2. Tell members that browser alerts stopped. In each browser, they open Profile > Notifications, select **Turn off on this device**, then **Turn on browser alerts**, so the browser subscribes with the new key. Devices nobody turns on again stay listed with an error such as "The push service refused the alert (HTTP 403)." until the member removes them. Email alerts and the bell are not affected.
3. Delete the old pair from the password manager and the config store's history where possible.

## 9. Tenant secrets (done by tenants in the console; operators only on request)

| Secret | How it rotates | Overlap |
|---|---|---|
| API keys | Developers > API keys: create a new key, move clients, revoke the old one | Both work until revoked |
| Webhook signing secrets | Developers > Webhooks > Rotate secret (`rotateWebhookSecret`) | None: the old secret fails with 401 at once, so update the sender straight after (a grace period is a v1.1 follow-up) |
| SCIM tokens | Settings, SCIM card > Rotate (`rotateScimToken`) | Overlapping validity so the IdP can be updated |
| Model provider keys | Settings > Model providers > Rotate (test call first) | Immediate switch after a successful test |
| Connection and MCP connector credentials | Developers > Connections > Rotate | Immediate; resealed with the active data key |
| MCP OAuth sign-ins | Weir refreshes the tokens itself. New client details: Developers > Connections > Edit > Replace credentials > Save and sign in. To withdraw Weir's access, the tenant revokes it at the server's authorisation server | A new sign-in replaces the old tokens at once; a withdrawn grant fails at the next refresh and the connection shows Reconnect |
| MCP redaction keys (`redaction_keys`) | Never rotated: a new key would change every hash, so hashes would stop matching. Sealed by the vault, so organisation data key and KEK rotation cover them | None |
| MCP OAuth access and refresh tokens (`wat_`, `wrt_`) | Rotate by themselves: access tokens last 1 hour, refresh tokens are replaced on every use. On a leak: Developers > MCP server > Authorised clients > Revoke, then the person allows the client again | None: the client's next request fails with 401. A replaced refresh token presented again revokes the grant by itself |
| MCP OAuth client secrets (`wcs_`) | Held by the client, not the tenant; they do not expire. A client gets a new one by registering again (`POST /oauth/register`) | None needed: a client secret alone gets no token without a person's consent (a code and its PKCE verifier) or a refresh token. If in doubt, revoke the client's authorisations as above |
| HubSpot private app tokens and instant delivery client secrets | Developers > Integrations > Edit: **Replace token**, or paste a new **Client secret** | Token: immediate. Client secret: none; until the new secret is pasted, HubSpot's calls are refused and messages arrive by the 5-minute check instead |
| HubSpot sign-ins from Connect with HubSpot | Renewed by Weir automatically; a refused one needs **Connect with HubSpot again** | None needed |

An operator must never see these values. If a tenant secret leaked through Weir itself, follow the incident process, rotate the platform secrets above that could have exposed it, and tell the tenant which secrets to rotate.

## 10. After every rotation

1. Delete backup copies of old values (`shred -u .env.before-rotation`); keep SSM parameter history (encrypted, access-logged).
2. Record the date, secret name (never the value), operator and reason in the change log.
3. If the rotation followed a leak: search access logs (Caddy, CloudTrail) for use of the old value between the leak and the rotation, and record the outcome. Caddy's logs have no headers or query strings, so look there by time, client address, host and path.
