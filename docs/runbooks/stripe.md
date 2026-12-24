# Runbook: Stripe connections

A workspace connects a Stripe account in Settings > Integrations with a restricted key. Weir
creates its own webhook endpoint in that account, so there is no Weir-wide Stripe app, secret or
environment variable to set up. This runbook covers what an operator checks before go-live, how to
diagnose a connection, and what to do when something goes wrong. No step here needs an agent to
touch the server, DNS or GitHub settings.

- **Who:** an operator with access to the console as Owner or Admin, the api logs and metrics, and
  (for the go-live checks) a Stripe account in test mode.
- **When:** once before the first customer connects live, then when a connection reports
  "Needs attention" or a customer says events stopped arriving.

## How it fits together

| Piece | Where |
|---|---|
| Connection rows | `stripe_connections`, `stripe_actions` (migration `0070_stripe.sql`, RLS forced) |
| Key and signing secret | Vault, purposes `stripe-key:<stc_…>` and `stripe-webhook:<stc_…>` |
| Webhook URL | `https://hooks.<domain>/v1/hooks/stripe/<stc_…>` (api, `routes/stripe-hooks.ts`) |
| Tenant lookup for webhooks | `stripe_webhook_tenant(text)`, `SECURITY DEFINER` |
| Events | `stripe.*`, source `channel`, principal `integration` / `stripe`, idempotency from Stripe's `evt_…` |
| Actions | Connector contracts `<prefix>.<action>`, run by the engine (`connectors/stripe-actions.ts`) |
| Egress | `https://api.stripe.com` only, API version `2025-03-31.basil`, redirects refused |

## Go-live checks in a Stripe test account

These confirm Stripe behaviours that the code assumes but the tests only fake. Run them once in
test mode, on production, before a customer connects a live key.

1. Create a restricted key with **Webhook Endpoints: Write** only. Connect it. Expect the
   connection to save and a new endpoint, described "Weir · <name>", under Developers > Webhooks
   in Stripe, pointing at the hooks host, with API version `2025-03-31.basil` and the seven event
   types.
   - Confirms: a restricted key with that one permission can list (`GET /v1/webhook_endpoints`)
     and create endpoints, and the create answer includes `secret`.
   - Note whether the card shows the account ID. If it doesn't, `GET /v1/account` is not readable
     with a restricted key; that is expected and harmless.
2. Connect a key with no permissions. Expect "The key cannot create webhook endpoints. …" (Stripe
   answers 403 with `type: invalid_request_error`; Weir maps the status, not the message).
3. Paste a secret key (`sk_test_…`). Expect it refused before anything reaches Stripe.
4. In Stripe, use **Send test webhook** for each event type, or run the Stripe CLI
   (`stripe trigger checkout.session.completed`, `payment_intent.succeeded`,
   `payment_intent.payment_failed`, `invoice.paid`, `refund.created`,
   `charge.dispute.created`). Expect a `stripe.*` event per trigger in the workspace's events,
   with amounts in pence and no card details. Resend one from the Stripe dashboard and expect no
   second Weir event.
   - Confirms: `refund.created` is delivered under the pinned API version (older versions sent
     only `charge.refunded`).
   - `invoice.overdue` can't be triggered on demand. Create a test invoice due in 1 day with
     `send` false, then advance a test clock, or wait for the day to pass.
5. Turn on each action and call it from a test flow (not a test run, which skips actions that
   change data):
   - **Create a payment link** for 100 pence. Open the URL. Repeat the same run step and expect the
     same link back (idempotency key without the attempt).
   - **Create and send an invoice** for a test email. Confirms that `invoiceitems` accepts `amount`
     under the pinned version and that the item lands on the new invoice
     (`pending_invoice_items_behavior: exclude` plus `invoice` on the item).
   - **Look up a payment** with a `pi_…` that came from an invoice. Confirms whether the payment
     intent still carries `invoice` under basil; if not, the lookup still works but `invoiceId` is
     empty on `stripe.payment.succeeded`.
   - **Refund a payment** for part of a test payment, then the rest, then once more. Expect the
     last call to fail with "Stripe says the payment is already refunded in full."
6. Pause the connection. Expect the endpoint disabled in Stripe. Resume, then Disconnect. Expect
   the endpoint deleted in Stripe.

## Diagnose a connection

- **Events stopped arriving.** On the card, check the status and "Last event". In Stripe, open the
  endpoint under Developers > Webhooks and read its recent deliveries:
  - 401 from Weir: the signature failed. Usually the endpoint's signing secret was rolled in
    Stripe. Weir can't learn the new secret: choose **Let Weir create it again** in the
    connection's webhook panel, or for an endpoint the customer added, **Replace the secret** with
    the new `whsec_…`.
  - 404 from Weir: the connection no longer exists. Delete the endpoint in Stripe.
  - 429 from Weir: the workspace is over its event rate limit. Stripe retries; raise the limit or
    reduce the events selected.
  - Endpoint disabled by Stripe after repeated failures: fix the cause, then re-enable it in
    Stripe or pause and resume the connection in Weir.
- **api metrics.** `weir_stripe_hook_rejected_total` (by `reason`: `not_found`, `missing`,
  `malformed`, `expired`, `mismatch`, `invalid`) and `weir_stripe_hook_received_total` (by
  `outcome`). A rise in `expired` means clock skew on the server or delayed delivery; check
  `timedatectl`.
- **api logs.** A refused signature logs `stripe webhook signature refused` with the connection ID
  and reason only. Bodies and secrets are never logged.
- **Actions fail with "Stripe refused the connection's key".** The key was deleted or rolled in
  Stripe. Use **Edit > Replace key** with a new key for the same account and mode.

## Endpoints the customer added

A connection can use an endpoint the customer adds in Stripe instead of Weir's: they chose **I'll
add it in Stripe** when connecting, or **Add it myself instead** in the webhook panel, and pasted
its signing secret. Then `endpoint_id` is null and `webhook_secret_enc` is set. Until the secret
is pasted, the connection's address answers 404 and no event arrives. Weir does not change such an
endpoint: when the customer changes the connection's events or pauses it, Weir drops the events it
no longer wants, and the customer changes the endpoint in Stripe. On Disconnect the console tells
them to delete it. If their key cannot create webhook endpoints (no Webhook Endpoints write),
this is the way to connect.

## When Disconnect could not delete the endpoint

The console says so. Ask the customer to delete the endpoint described "Weir · <name>" in Stripe
under Developers > Webhooks. Until then, Stripe keeps calling a URL that answers 404, and gives up
after its retry window.

## Rollback

The migration's header lists the rollback SQL. Before running it, disconnect every Stripe
connection in the console so Weir removes its endpoints from customers' accounts; dropping the
tables leaves those endpoints calling a 404.
