# Runbook: Aircall connections

Workspaces connect Aircall in Settings > Integrations with an Aircall API ID and token. Unlike
HubSpot there is no Weir app to register: each connection is self-contained. Weir creates
one webhook per connection in the customer's Aircall company and deletes it on Remove, or the
customer adds the webhook in Aircall and pastes its token; then the webhook is theirs to
change and delete.

- **Who:** an operator with access to the api logs and metrics. Nothing here needs the server, DNS or
  GitHub settings; steps that do are marked **owner**.
- **Needs:** the hooks host (`https://hooks.<domain>`) reachable from the internet over https.
  Aircall has no fixed IP addresses, so the hooks host cannot be restricted to Aircall.
- **No new environment variables.** The webhook address is built from `WEIR_DOMAIN` (the hooks
  host) or `WEIR_API_PUBLIC_URL`, as for HubSpot webhooks. The production compose file
  passes `WEIR_DOMAIN` to the console (`web`) as well as the api. The vault seals the credentials
  with the usual key.

## What runs where

| Piece | Where | What it does |
|---|---|---|
| Connect, Edit, Remove | console server actions (`apps/console/src/actions/aircall.ts`) → core `createAircallConnection` and friends | Checks the key (`GET /v1/ping`, `GET /v1/company`), creates or deletes the webhook (`POST /v1/webhooks`, `DELETE /v1/webhooks/:id`), seals the key and the webhook token |
| Webhook endpoint | api, `POST /v1/hooks/aircall/{connectionId}` (`apps/api/src/routes/aircall-hooks.ts`) | Checks the token in constant time, publishes the event through the gateway, answers 200/400/401/404/429 |
| Actions | engine, `packages/engine/src/connectors/aircall-actions.ts` | Runs `aircall.*` contracts against `https://api.aircall.io` (no redirects, 30 s timeout) |

## Checks after a deploy

1. `curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{}' https://hooks.<domain>/v1/hooks/aircall/acn_01h455vb4pex5vsknk084sn02q`
   should print `404` (unknown connection). A `502` means Caddy cannot reach the api.
2. In a test workspace with a real Aircall account, connect, make a call to an Aircall number and
   hang up without answering. About 30 seconds later the connection shows "Last event" and the
   Events page shows `aircall.call.missed`.

## Symptoms and fixes

| Symptom | Likely cause | Fix |
|---|---|---|
| Connection shows "Aircall can only call a public https address", or the webhook panel warns the address is not public https | The console built a non-public hooks address (`WEIR_DOMAIN` missing from the `web` service, or a local URL) | **owner:** check `docker compose exec web printenv WEIR_DOMAIN` on the host; if empty, set it and redeploy. Then **Let Weir create it** in the connection's webhook panel |
| "Weir could not create its webhook in Aircall" | The company has 100 webhooks, or the key may not manage webhooks | The customer deletes unused webhooks in Aircall and chooses **Let Weir create it**, or chooses **Add it myself instead** and pastes the token Aircall shows |
| Webhook panel says "No webhook yet" | The customer chose to add the webhook in Aircall and has not pasted its token | The panel shows the address, the events and the steps. Until a token is saved, the address answers 404 |
| "No events yet" although calls happen | Aircall turned the webhook off after 50 failed deliveries (for example during an outage), or the customer deleted it in Aircall | **Let Weir create it** (it deletes and recreates Weir's), or for a webhook the customer added, they turn it back on in Aircall. Calls during the gap are not replayed |
| 401s for a webhook the customer added | The pasted token is not that webhook's token | **Replace the secret** in the webhook panel with the token Aircall shows for the webhook |
| `weir_aircall_hook_rejected_total{reason="mismatch"}` rising | A webhook token that no longer matches: an old webhook still points at the connection after the key was replaced, or someone is probing | The connection's own webhook is unaffected. If it persists, the customer deletes stray Weir webhooks in Aircall (Integrations & API > Webhooks) |
| `weir_aircall_hook_rejected_total{reason="not_found"}` rising | A connection was removed but Aircall still calls (the delete failed) | The customer deletes the webhook in Aircall; Remove said so when it happened |
| Actions fail with "The credentials of … can't be opened" | The vault key changed without re-encrypting, or the row is damaged | Replace the API key on the connection (Edit > Replace API key) |
| Actions fail with "Aircall asked Weir to slow down" | 120 requests a minute per company, shared with the customer's other apps | Retried automatically; reduce flow volume if it persists |

## Retry risk

Aircall takes no idempotency key. Notes carry a `Weir ref <hex>` marker and are checked before
posting; tags are checked and added as a union; contacts are searched by phone first; insight cards
are not retried when their answer was lost. A person who retries a whole run can still show an
insight card twice, and two runs at once can create two contacts for one new number.

## Rotating a customer's key

The customer generates a new key in Aircall, then **Edit > Replace API key** in Weir. Weir checks
the new key, deletes the old webhook first (with the new key, then the old one if that fails; if
both fail the old webhook keeps calling and is refused with `mismatch`) and creates a new one. Then the customer revokes the
old key in Aircall.

## Logs

The api logs `aircall webhook token refused` with `connectionId` and `reason` only. Nothing from
the body (numbers, names, the token) is ever logged. Console action failures log the action name
and the error's class name only.
