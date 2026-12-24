// Weir's HubSpot app (D-313) against the real migrations and roles: app-level webhooks routed by
// portal to OAuth connections only, and the "Create Weir event" workflow action (accepted,
// refused, a retried callback, an unknown portal, a forged signature, two workspaces on one
// portal, the per-connection switch) and its workspace options. No call leaves the machine.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  type HubspotConnectionId,
  hubspotConnections,
  type JobQueue,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter } from '@weir/gateway';
import { hubspotSignatureV2, hubspotSignatureV3 } from '@weir/integrations';
import {
  HUBSPOT_WORKFLOW_COPY,
  hubspotRefreshTokenPurpose,
  hubspotTokenPurpose,
  QUEUE_NAMES,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { updateHubspotConnection } from './hubspot';
import {
  type HubspotAppCall,
  hubspotWorkflowWorkspaceOptions,
  receiveHubspotAppWebhook,
  runHubspotCreateEventAction,
} from './hubspot-app';

const { events } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const SECRET = 'weir-hubspot-app-client-secret-0001';
const NOW = new Date('2026-12-09T10:00:00.000Z');
const API = 'https://api.weir.example';
const HOOKS = 'https://hooks.weir.example';
const ACTION_PATH = '/v1/hooks/hubspot/actions/create-event';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `hubspot-app${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `HubSpot app ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const tenantOf = (created: SignUpCreated): TenantCtx => ({
  orgId: created.orgId,
  workspaceIds: [created.workspaceId],
  userId: created.userId,
  actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
});

/** A connection row as "Connect with HubSpot" (or a private app token) leaves it. */
async function connect(
  created: SignUpCreated,
  portalId: string,
  authKind: 'oauth' | 'private_app' = 'oauth',
): Promise<HubspotConnectionId> {
  const id = newId('hsc');
  const tokenEnc = await vault.encrypt(
    { orgId: created.orgId, purpose: hubspotTokenPurpose(id) },
    'access-token',
  );
  const oauth =
    authKind === 'oauth'
      ? {
          authKind,
          refreshTokenEnc: await vault.encrypt(
            { orgId: created.orgId, purpose: hubspotRefreshTokenPurpose(id) },
            'refresh-token',
          ),
          tokenExpiresAt: NOW.toISOString(),
          scopes: ['oauth', 'crm.objects.tickets.read'],
        }
      : {};
  await withTenant(tenantOf(created), (tx) =>
    tx.insert(hubspotConnections).values({
      id,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      name: 'Front desk HubSpot',
      portalId,
      uiDomain: 'app-eu1.hubspot.com',
      tokenEnc,
      replyAsActor: 'A-900',
      replyAsName: 'Guest team',
      // D-356: every inbox is chosen, never implied.
      allInboxes: true,
      messagesAfter: NOW.toISOString(),
      ticketsAfter: NOW.toISOString(),
      ...oauth,
    }),
  );
  return id;
}

function recordingQueue(): JobQueue & { sent: { queue: string; data: unknown }[] } {
  const sent: { queue: string; data: unknown }[] = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push({ queue, data });
      return String(sent.length);
    },
    async schedule(_tx, queue, data) {
      sent.push({ queue, data });
      return String(sent.length);
    },
    async cancelQueued() {
      return 0;
    },
  };
}

/** A call signed as HubSpot signs it (v3 by default). */
function signed(path: string, body: unknown, over: { v2?: boolean; secret?: string } = {}) {
  const raw = new TextEncoder().encode(JSON.stringify(body));
  const uri = `${HOOKS}${path}`;
  const timestamp = String(NOW.getTime() - 10_000);
  const secret = over.secret ?? SECRET;
  const headers = over.v2
    ? {
        v3: undefined,
        timestamp: undefined,
        legacy: hubspotSignatureV2(secret, 'POST', uri, raw),
        version: 'v2',
      }
    : {
        v3: hubspotSignatureV3(secret, 'POST', uri, raw, timestamp),
        timestamp,
        legacy: undefined,
        version: undefined,
      };
  return {
    method: 'POST',
    uris: [`${API}${path}`, uri],
    rawBody: raw,
    headers,
    now: NOW,
    clientSecret: SECRET,
  } satisfies HubspotAppCall;
}

let portalSeq = 880_000;
const nextPortal = () => {
  portalSeq += 1;
  return String(portalSeq);
};

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('app-level webhooks (D-313)', () => {
  it('queues each portal’s work for its OAuth connections only and records the call', async () => {
    const acme = await signUp();
    const bravo = await signUp();
    const portal = nextPortal();
    const acmeHub = await connect(acme, portal);
    const bravoHub = await connect(bravo, portal);
    // A private app connection of the same portal keeps its own webhooks (D-238).
    const other = await signUp();
    await connect(other, portal, 'private_app');
    const queue = recordingQueue();
    const body = [
      {
        subscriptionType: 'conversation.newMessage',
        portalId: Number(portal),
        objectId: 88,
        messageType: 'MESSAGE',
      },
      {
        subscriptionType: 'object.creation',
        objectTypeId: '0-5',
        portalId: Number(portal),
        objectId: 601,
      },
      { subscriptionType: 'conversation.newMessage', portalId: 999_999_999, objectId: 1 },
    ];
    const result = await receiveHubspotAppWebhook({
      ...signed('/v1/hooks/hubspot/app', body),
      queue,
    });
    expect(result).toEqual({ kind: 'accepted', connections: 2, threads: 2, tickets: 2 });
    const jobs = queue.sent.map((j) => ({ queue: j.queue, ...(j.data as object) }));
    expect(jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          queue: QUEUE_NAMES.hubspotSync,
          connectionId: acmeHub,
          threadId: '88',
        }),
        expect.objectContaining({ connectionId: acmeHub, ticketId: '601' }),
        expect.objectContaining({ connectionId: bravoHub, orgId: bravo.orgId, threadId: '88' }),
        expect.objectContaining({ connectionId: bravoHub, ticketId: '601' }),
      ]),
    );
    expect(jobs).toHaveLength(4);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ at: hubspotConnections.lastWebhookAt })
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, acmeHub)),
    );
    expect(row?.at).toBe(NOW.toISOString());
  });

  it('refuses a forged or v2-signed call and queues nothing; unknown portals are fine', async () => {
    const queue = recordingQueue();
    const body = [
      {
        subscriptionType: 'conversation.newMessage',
        portalId: 1,
        objectId: 2,
        messageType: 'MESSAGE',
      },
    ];
    expect(
      await receiveHubspotAppWebhook({
        ...signed('/v1/hooks/hubspot/app', body, { secret: 'not-the-app-secret' }),
        queue,
      }),
    ).toEqual({ kind: 'unauthorized', reason: 'mismatch' });
    expect(
      await receiveHubspotAppWebhook({
        ...signed('/v1/hooks/hubspot/app', body, { v2: true }),
        queue,
      }),
    ).toEqual({ kind: 'unauthorized', reason: 'missing' });
    expect(
      await receiveHubspotAppWebhook({
        ...signed('/v1/hooks/hubspot/app', { not: 'a list' }),
        queue,
      }),
    ).toEqual({ kind: 'invalid' });
    expect(
      await receiveHubspotAppWebhook({ ...signed('/v1/hooks/hubspot/app', body), queue }),
    ).toEqual({ kind: 'accepted', connections: 0, threads: 0, tickets: 0 });
    expect(queue.sent).toEqual([]);
  });
});

describe('"Create Weir event" workflow action (D-313)', () => {
  const router = createFlowRouter({ queue: recordingQueue() });
  const deps = { clock: { now: () => NOW }, gateway: { router } };
  const request = (portal: string, inputs: Record<string, unknown>, callbackId = 'ap-1-2-3') => ({
    callbackId,
    origin: { portalId: Number(portal), actionDefinitionId: 5, actionDefinitionVersion: 1 },
    context: { source: 'WORKFLOWS', workflowId: 4242 },
    object: {
      objectId: 501,
      objectType: 'CONTACT',
      properties: { email: 'sam@weir.example', firstname: 'Sam' },
    },
    inputFields: inputs,
  });
  const eventsOf = (created: SignUpCreated, name: string) =>
    withTenant(tenantOf(created), (tx) =>
      tx
        .select()
        .from(events)
        .where(and(eq(events.workspaceId, created.workspaceId), eq(events.name, name))),
    );

  it('publishes the event once through the gateway, however often HubSpot retries', async () => {
    const acme = await signUp();
    const portal = nextPortal();
    const hub = await connect(acme, portal);
    const body = request(portal, {
      event_type: 'guest.checkin.early_request',
      details: '{"arrival":"11:00"}',
    });
    const first = await runHubspotCreateEventAction(signed(ACTION_PATH, body), deps);
    expect(first.kind).toBe('answer');
    if (first.kind !== 'answer') return;
    expect(first.response.outputFields).toMatchObject({
      weir_status: 'accepted',
      hs_execution_state: 'SUCCESS',
      weir_message: HUBSPOT_WORKFLOW_COPY.accepted,
    });
    // A retry (v2-signed this time) answers with the same event and publishes nothing new.
    const again = await runHubspotCreateEventAction(signed(ACTION_PATH, body, { v2: true }), deps);
    expect(again).toEqual(first);

    const stored = await eventsOf(acme, 'guest.checkin.early_request');
    expect(stored).toHaveLength(1);
    const [event] = stored;
    expect(event?.id).toBe(first.response.outputFields.weir_event_id);
    expect(event?.status).toBe('accepted');
    expect(event?.source).toEqual({
      kind: 'channel',
      id: hub,
      label: 'HubSpot workflows · Front desk HubSpot',
    });
    expect(event?.data).toEqual({
      details: { arrival: '11:00' },
      hubspot: {
        portalId: portal,
        workflowId: '4242',
        objectId: '501',
        objectType: 'CONTACT',
        properties: { email: 'sam@weir.example', firstname: 'Sam' },
      },
    });
    expect(event?.idempotencyKey).toBe(`drv:channel:${hub}:hubspot-workflow-${portal}:ap-1-2-3`);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ at: hubspotConnections.lastWorkflowActionAt })
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, hub)),
    );
    expect(row?.at).toBe(NOW.toISOString());
  });

  it('answers a refusal with FAIL_CONTINUE and the reason, never an error', async () => {
    const acme = await signUp();
    const portal = nextPortal();
    await connect(acme, portal);
    const blocking = {
      ...deps,
      gateway: {
        router,
        checks: [
          [
            'Schema',
            () => ({
              ok: false,
              d: 'nights must be a number',
              reason: 'Schema validation failed: nights must be a number',
            }),
          ],
        ] as const,
      },
    };
    const result = await runHubspotCreateEventAction(
      signed(ACTION_PATH, request(portal, { event_type: 'stay.extended' }, 'ap-9')),
      blocking,
    );
    expect(result).toMatchObject({
      kind: 'answer',
      response: {
        outputFields: {
          weir_status: 'refused',
          hs_execution_state: 'FAIL_CONTINUE',
          weir_message: 'Weir refused the event. Schema validation failed: nights must be a number',
        },
      },
    });
    const stored = await eventsOf(acme, 'stay.extended');
    expect(stored.map((e) => e.status)).toEqual(['blocked']);

    // A malformed event type is refused before anything is stored.
    const badName = await runHubspotCreateEventAction(
      signed(ACTION_PATH, request(portal, { event_type: 'Early Check-in' }, 'ap-10')),
      deps,
    );
    expect(badName).toMatchObject({
      kind: 'answer',
      response: {
        outputFields: { weir_status: 'refused', weir_message: HUBSPOT_WORKFLOW_COPY.eventType },
      },
    });
  });

  it('refuses unknown portals, private app connections, forged calls and a switched-off connection', async () => {
    const refusedWith = (message: string) => ({
      kind: 'answer',
      response: {
        outputFields: {
          weir_event_id: '',
          weir_status: 'refused',
          weir_message: message,
          hs_execution_state: 'FAIL_CONTINUE',
        },
      },
    });
    const unknown = nextPortal();
    expect(
      await runHubspotCreateEventAction(
        signed(ACTION_PATH, request(unknown, { event_type: 'a.b' })),
        deps,
      ),
    ).toEqual(refusedWith(HUBSPOT_WORKFLOW_COPY.notConnected));

    const privateApp = await signUp();
    const privatePortal = nextPortal();
    await connect(privateApp, privatePortal, 'private_app');
    expect(
      await runHubspotCreateEventAction(
        signed(ACTION_PATH, request(privatePortal, { event_type: 'a.b' })),
        deps,
      ),
    ).toEqual(refusedWith(HUBSPOT_WORKFLOW_COPY.notConnected));

    const acme = await signUp();
    const portal = nextPortal();
    const hub = await connect(acme, portal);
    expect(
      await runHubspotCreateEventAction(
        signed(ACTION_PATH, request(portal, { event_type: 'a.b' }), { secret: 'forged-secret' }),
        deps,
      ),
    ).toEqual({ kind: 'unauthorized', reason: 'mismatch' });
    expect(
      await runHubspotCreateEventAction({ ...signed(ACTION_PATH, { callbackId: 'x' }) }, deps),
    ).toEqual({ kind: 'invalid' });

    await withTenant(tenantOf(acme), (tx) =>
      tx
        .update(hubspotConnections)
        .set({ workflowActions: false })
        .where(eq(hubspotConnections.id, hub)),
    );
    expect(
      await runHubspotCreateEventAction(
        signed(ACTION_PATH, request(portal, { event_type: 'a.b' }, 'ap-off')),
        deps,
      ),
    ).toEqual(refusedWith(HUBSPOT_WORKFLOW_COPY.turnedOff));
    expect(await eventsOf(acme, 'a.b')).toEqual([]);
  });

  it('never reaches a workspace that did not connect the calling portal (SEC-01)', async () => {
    const acme = await signUp();
    const bravo = await signUp();
    const acmePortal = nextPortal();
    await connect(acme, acmePortal);
    await connect(bravo, nextPortal());
    // Acme's portal names Bravo's workspace: refused, and nothing is stored in either tenant.
    const crossed = await runHubspotCreateEventAction(
      signed(
        ACTION_PATH,
        request(
          acmePortal,
          { event_type: 'guest.crossed', weir_workspace: bravo.workspaceId },
          'ap-x',
        ),
      ),
      deps,
    );
    expect(crossed).toMatchObject({
      response: { outputFields: { weir_message: HUBSPOT_WORKFLOW_COPY.workspaceUnknown } },
    });
    expect(await eventsOf(bravo, 'guest.crossed')).toEqual([]);
    expect(await eventsOf(acme, 'guest.crossed')).toEqual([]);
    // The options of Acme's portal list Acme's workspace only.
    const options = await hubspotWorkflowWorkspaceOptions(
      signed(`${ACTION_PATH}/workspaces`, { origin: { portalId: Number(acmePortal) } }),
    );
    expect(options).toMatchObject({ kind: 'options', options: [{ value: acme.workspaceId }] });
  });

  it('needs the Weir workspace when a portal is connected in two, and lists them by name', async () => {
    const acme = await signUp();
    const bravo = await signUp();
    const portal = nextPortal();
    await connect(acme, portal);
    await connect(bravo, portal);
    const ambiguous = await runHubspotCreateEventAction(
      signed(ACTION_PATH, request(portal, { event_type: 'guest.vip' }, 'ap-20')),
      deps,
    );
    expect(ambiguous).toMatchObject({
      response: { outputFields: { weir_message: HUBSPOT_WORKFLOW_COPY.chooseWorkspace } },
    });
    const wrong = await runHubspotCreateEventAction(
      signed(
        ACTION_PATH,
        request(portal, { event_type: 'guest.vip', weir_workspace: newId('ws') }, 'ap-21'),
      ),
      deps,
    );
    expect(wrong).toMatchObject({
      response: { outputFields: { weir_message: HUBSPOT_WORKFLOW_COPY.workspaceUnknown } },
    });
    const chosen = await runHubspotCreateEventAction(
      signed(
        ACTION_PATH,
        request(portal, { event_type: 'guest.vip', weir_workspace: bravo.workspaceId }, 'ap-22'),
      ),
      deps,
    );
    expect(chosen).toMatchObject({ response: { outputFields: { weir_status: 'accepted' } } });
    expect(await eventsOf(bravo, 'guest.vip')).toHaveLength(1);
    expect(await eventsOf(acme, 'guest.vip')).toHaveLength(0);

    const options = await hubspotWorkflowWorkspaceOptions(
      signed(`${ACTION_PATH}/workspaces`, {
        origin: { portalId: Number(portal) },
        inputFieldName: 'weir_workspace',
        fetchOptions: {},
      }),
    );
    expect(options.kind).toBe('options');
    if (options.kind !== 'options') return;
    expect(options.options.map((o) => o.value)).toEqual([acme.workspaceId, bravo.workspaceId]);
    expect(options.options[1]?.description).toBe(`HubSpot app ${counter}`);
    const forged = await hubspotWorkflowWorkspaceOptions(
      signed(
        `${ACTION_PATH}/workspaces`,
        { origin: { portalId: Number(portal) } },
        {
          secret: 'forged-secret',
        },
      ),
    );
    expect(forged).toEqual({ kind: 'unauthorized', reason: 'mismatch' });
  });
});

describe('the workflow action switch (D-313)', () => {
  it('lets an admin turn it off on an OAuth connection, recorded on the ledger', async () => {
    const acme = await signUp();
    const hub = await connect(acme, nextPortal());
    const actor = { tenant: tenantOf(acme), role: 'owner' };
    const view = await updateHubspotConnection(
      actor,
      acme.workspaceId,
      hub,
      { workflowActions: false },
      { vault, now: () => NOW },
    );
    expect(view.workflowActions).toBe(false);
    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.type, 'integration.updated')),
    );
    expect(entries.at(-1)?.payload).toEqual({ kind: 'hubspot', changed: ['workflowActions'] });

    // A private app connection never receives the app's calls, so the switch is refused.
    const privateHub = await connect(acme, nextPortal(), 'private_app');
    await expect(
      updateHubspotConnection(
        actor,
        acme.workspaceId,
        privateHub,
        { workflowActions: false },
        { vault, now: () => NOW },
      ),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});
