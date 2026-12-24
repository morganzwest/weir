# Runbook: Weir's HubSpot app

"Connect with HubSpot" in Developers > Integrations uses one HubSpot app per Weir deployment. The
app is a project on HubSpot's developer platform (legacy apps can no longer be created). It gives
every installed HubSpot account three things:

- **OAuth install** ("Connect with HubSpot") with the scopes Weir needs.
- **App-level webhooks**: HubSpot calls Weir when a conversation gets a new message or a
  ticket is created, for every installed account, so those connections get instant delivery
  without pasting anything.
- **The "Create Weir event" workflow action**: a HubSpot workflow raises a Weir event for
  each enrolled record.

Without the app the button is hidden and workspaces connect HubSpot with private app tokens only,
which keep working either way (with their own per-connection webhooks). Steps marked
**owner** need the owner's HubSpot developer account or the deployment's config store; no agent may
do them.

- **Who:** the owner, with a HubSpot developer account, the HubSpot CLI (`hs`, version 7.6.0 or
  later) and write access to the config store (`/opt/weir/config` or SSM `/weir/<env>/`).
- **When:** once per deployment (one app for staging, one for production), and again when the
  console's or the hooks host's public address changes.
- **Reads the client ID and secret:** the console (starts the sign-in, exchanges the code, revokes
  on Disconnect), the engine (renews tokens) and the api (checks the signature of every webhook
  and workflow action call).

## The project in the repository

`apps/hubspot-weir/` is the production app (console `https://app.weir.morganwest.me`, hooks
`https://hooks.weir.morganwest.me`), made with `hs project create` (platform version
`2026.03`). It has no `package.json`, so pnpm, turbo and knip ignore it. Leave HubSpot's own
`AGENTS.md`, `CLAUDE.md` and `HUBSPOT_PROJECTS.md` as they are.

| File | What it sets |
|---|---|
| `hsproject.json` | Project name `hubspot-weir`, `srcDir` `src`, platform version |
| `src/app/app-hsmeta.json` | The app (`uid` `weir_app`): name, `distribution: marketplace`, OAuth redirect URLs, required and optional scopes, support details |
| `src/app/webhooks/webhooks-hsmeta.json` | Webhook target `https://hooks.<domain>/v1/hooks/hubspot/app`; subscriptions to ticket creation (`crmObjects`, `object.creation` of `ticket`) and new conversation messages (`hubEvents`, `conversation.newMessage`) |
| `src/app/workflow-actions/create-weir-event-hsmeta.json` | The "Create Weir event" action: `actionUrl` `https://hooks.<domain>/v1/hooks/hubspot/actions/create-event`, inputs **Event type** (required), **Details** and **Weir workspace** (options from `…/create-event/workspaces`), outputs `weir_event_id`, `weir_status`, `weir_message` |

**Scopes.** HubSpot refuses an install when the app's required scopes differ from what Weir asks
for, so the app must list exactly these as required: `oauth`, `conversations.read`,
`conversations.write`, `crm.objects.tickets.read`, `crm.objects.contacts.read`,
`crm.objects.owners.read`. No workflow scope: the Create Weir event action is defined by the
project and HubSpot calls it; Weir never calls HubSpot's workflows API (HubSpot has also replaced
`automation` with `workflows.all.*` scopes). If a later upload demands a scope for the action, add
only `workflows.all.read` and update `HUBSPOT_OAUTH_SCOPES`. Optional (CRM actions):
`crm.objects.contacts.write`, `crm.objects.companies.write`, `crm.objects.deals.write`,
`crm.objects.tickets.write`, `crm.schemas.tickets.read`, `crm.schemas.tickets.write`. HubSpot no
longer accepts the old `tickets` scope in new apps ("has been replaced by more specific scopes");
accounts that granted it before keep their ticket actions.
`packages/schemas/src/hubspot-app.test.ts` fails if the project's scopes, paths or field names stop
matching Weir's.

**Another deployment** (staging, or a self-hosted Weir): copy `apps/hubspot-weir/` to a folder of
its own outside the repository, change the project `name` in `hsproject.json`, and in the three
`-hsmeta.json` files replace `https://app.weir.morganwest.me` with that console's address and
`https://hooks.weir.morganwest.me` with its hooks host (`https://hooks.<domain>`; HubSpot calls https
only). Keep the paths, `uid`s, scopes and field names unchanged.

**Distribution.** `marketplace` lets any HubSpot account install the app through Weir's own install
URL ("Connect with HubSpot"); a HubSpot Marketplace listing is optional. Assumption to confirm in
the developer account: HubSpot may limit installs, or ask for a review, before the app is listed.
`private` would allow only allow-listed accounts; use it for staging if HubSpot asks.

## 1. Upload the project (owner)

From the repository root:

```sh
cd apps/hubspot-weir
hs account auth            # once: sign in to the HubSpot developer account
hs project upload          # builds and deploys the app, its webhooks and the workflow action
hs project open            # opens the project in HubSpot
```

`hs project dev` is for HubSpot's local development of UI extensions; Weir needs none, so upload is
enough. Every change to the `-hsmeta.json` files needs another `hs project upload`.

## 2. Copy the client ID and secret (owner)

1. In the project, open the app (`weir_app`) and its **Auth** tab.
2. Copy the client ID and client secret into the owner's password manager. Never paste the secret
   into a ticket, chat, commit or shell history.

## 3. Configure the deployment (owner)

Production and staging pass application settings to the containers through `app-env`
(`/opt/weir/app.env`, which `docker-compose.yml` gives to web, api and engine). `compose-env`
(`/opt/weir/.env`) only fills in the compose file, so settings placed there do not reach the apps.

1. Add to `app-env`:
   ```sh
   WEIR_HUBSPOT_CLIENT_ID=<client ID>
   WEIR_HUBSPOT_CLIENT_SECRET=<client secret>
   # The address the redirect URL was registered with, so the console builds the same URL.
   WEIR_CONSOLE_URL=https://app.$DOMAIN
   ```
2. Upload it as in `docs/runbooks/cut-over.md` section 2 (SecureString with the storage key), then
   deploy web, api and engine. They read the values at start. Without the secret the api answers
   404 on the app's three routes.

Local development: put `WEIR_HUBSPOT_CLIENT_ID` and `WEIR_HUBSPOT_CLIENT_SECRET` in the
repository's `.env` (see `.env.example`); the dev compose file passes them to the console, the api
and the engine. The production app lists `http://localhost:3000/api/integrations/hubspot/callback`
as a second redirect URL, so the install can work against a local console served as
`http://localhost:3000` (set `WEIR_CONSOLE_URL` and `BETTER_AUTH_URL` to that address, so the
session cookie and the redirect agree); otherwise test with a private app token. HubSpot's webhooks and
workflow actions only reach a public https address, so test those with a staging app whose hooks
host points at a tunnel, never with the production secret on a laptop.

## 4. Check it (owner)

1. In a test workspace, open Developers > Integrations. The HubSpot card shows **Connect with
   HubSpot** beside **Use a private app token**. If it shows only **Connect HubSpot**, the console
   did not get the client ID, the secret or a console address.
2. Choose **Connect with HubSpot** and approve the app for a test HubSpot account (a developer test
   account works). The page comes back with "HubSpot connected"; the connection says **Connected
   with HubSpot** and "Instant delivery through the Weir app · No call from the Weir app yet".
3. Send a chat message in the test account. Within seconds the card says "Last call from HubSpot
   …" and the message appears as a `guest.message.received` event. If not: the api logs `hubspot
   app signature refused` with the reason only (wrong secret, or a clock more than 5 minutes off),
   and `weir_hubspot_hook_rejected_total` counts refusals. Polling still reads every message.
4. In HubSpot, create a workflow, add **Create Weir event**, set **Event type** (for example
   `guest.checkin.early_request`) and enrol a record. The event appears in Weir with the source
   "HubSpot workflows · <connection name>", and the workflow history shows `weir_status`
   `accepted`. A refused event shows `refused` and Weir's reason, and the workflow continues.
5. Disconnect the test connection. The toast says "HubSpot was asked to forget Weir's access"
   when the revoke reached HubSpot.

"HubSpot did not finish connecting" means the code exchange failed: check the client secret and
that the redirect URL matches exactly. The console logs `hubspot install failed` with the
organisation ID and the error's name only.

## 5. Changes after go-live

- **Accounts connected before the app-level webhooks** granted the old scope list (`tickets`). If HubSpot asks them
  to approve the new list, someone chooses **Connect with HubSpot again**; until then their channel
  and CRM actions keep working (`tickets` still counts for every ticket scope).
- **A portal connected in more than one workspace:** the workflow needs **Weir workspace** set;
  otherwise each run is refused with "This HubSpot account is connected to more than one Weir
  workspace…".
- **Stop workflows creating events** for one connection: Edit, turn off "Allow HubSpot workflows
  to create Weir events".

## 6. Rotate or remove

- **Rotate the client secret** (on compromise only): `docs/runbooks/secrets-rotation.md`. Rotate
  it on the app's Auth tab and deploy web, api and engine straight away. Calls signed with the old
  secret are refused in between (webhooks are dropped, polling reads the messages; workflow
  actions fail for the enrolled records), and a renewal HubSpot refuses marks that connection
  "Needs attention" until someone chooses Connect with HubSpot again.
- **Remove the app:** tell the workspaces first. Connections made with Connect with HubSpot fail
  at their next renewal with "Weir cannot renew its access to HubSpot because the HubSpot app is
  not set up on this server…", so each needs a private app token pasted in Edit ("Use a private app
  token instead") before the variables are removed. Workflows using Create Weir event stop working.

## To confirm in a real HubSpot account

- Whether workflow action and options calls are signed v3 (`X-HubSpot-Signature-v3`) or v2
  (`X-HubSpot-Signature` with `X-HubSpot-Signature-Version: v2`); Weir accepts both there.
- The subscription name for conversation messages under `hubEvents` (`conversation.newMessage` is
  used; HubSpot's pages show `conversation.*`). If `hs project upload` refuses it, use the name it
  suggests and check that events still carry `subscriptionType: conversation.newMessage`.
- The shape of the options request (`origin.portalId`, `fetchOptions.q`); if HubSpot sends
  something else, the **Weir workspace** list stays empty, so a portal connected in more than one
  workspace cannot use the action until the options route is adjusted.
- Whether `marketplace` distribution installs in customer accounts before a listing review.
