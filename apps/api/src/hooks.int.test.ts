// Signed web chat deliveries end to end (T3.10, SPEC FR-46, FR-113, SEC-08, D-124): the api with
// the real core services, gateway, vault and Postgres. A signed message becomes an accepted
// guest.message.received that queues the subscribed agent's turn; a reply stored for the turn is
// read back through the signed replies endpoint; a bad signature stores nothing.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  closeDatabase,
  createWebchatChannel,
  type SignUpCreated,
  secretsVaultFromEnv,
  signUpOwner,
  signWebhookBody,
} from '@weir/core';
import { signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from './server';

const migrateScript = fileURLToPath(
  new URL('../../../packages/db/scripts/migrate.ts', import.meta.url),
);

async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', migrateScript], {
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

const logger = createLogger({ serviceName: 'weir-api-int-test', level: 'warn' });

describe('web chat hooks against Postgres', () => {
  let db: TestPostgres;
  let app: FastifyInstance;
  let owner: SignUpCreated;
  let secret: string;

  beforeAll(async () => {
    db = await startPostgres({ migrate });
    process.env.DATABASE_URL = db.appUrl;
    process.env.DATABASE_OWNER_URL = db.ownerUrl;
    const kek = join(mkdtempSync(join(tmpdir(), 'weir-hooks-')), 'kek');
    writeFileSync(kek, randomBytes(32));
    process.env.WEIR_KEK_LOCAL_FILE = kek;
    const result = await signUpOwner(
      signUpSchema.parse({
        name: 'Morgan West',
        email: 'hooks@arvel.example',
        password: 'correct horse battery staple',
        organisationName: 'Arvel Hotels',
        terms: true,
      }),
      { hashPassword: async (password) => `test-hash:${password.length}` },
    );
    if (result.kind !== 'created') throw new Error('sign-up failed');
    owner = result;
    const manager = {
      tenant: {
        orgId: owner.orgId,
        workspaceIds: [owner.workspaceId],
        userId: owner.userId,
        actor: { kind: 'user' as const, id: owner.userId, label: 'Morgan West' },
      },
      role: 'owner',
    };
    secret = (
      await createWebchatChannel(
        manager,
        owner.workspaceId,
        { name: 'Website chat', slug: 'website-chat' },
        { vault: secretsVaultFromEnv(process.env) },
      )
    ).secret;
    // A subscribed agent, so the message queues a turn (FR-23); written as the owner role.
    const scope = `'${owner.orgId}', '${owner.workspaceId}'`;
    await db.psql(
      `insert into agents (id, org_id, workspace_id, name, purpose, provider, model, system_prompt,
         temperature, max_tokens, daily_budget_pence)
       values ('ag_01kbqz3t5ee8j9w0r5w1y2z3a4', ${scope}, 'Guest Experience', 'Guests', 'anthropic',
         'claude-sonnet-5-5', 'You are the guest agent.', 0.3, 2000, 1000);
       insert into agent_subscriptions (agent_id, event_name, org_id, workspace_id)
       values ('ag_01kbqz3t5ee8j9w0r5w1y2z3a4', 'guest.message.received', ${scope});`,
    );
    app = await buildServer({ logger });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await closeDatabase();
    await db?.stop();
  });

  const post = (path: string, body: object, key = secret) => {
    const payload = JSON.stringify(body);
    return app.inject({
      method: 'POST',
      url: `/v1/hooks/${owner.workspaceId}/website-chat${path}`,
      headers: {
        'content-type': 'application/json',
        'weir-signature': signWebhookBody(key, payload, Math.floor(Date.now() / 1000)),
      },
      payload,
    });
  };

  const message = {
    messageId: 'm-1',
    conversationId: 'web-conv-0001',
    message: 'Can we check in early at 12:30?',
    guest: { name: 'Amelia Hart', reservationId: 'AA-24811', unit: 'Shoreditch 4.12' },
  };

  it('publishes a signed message, queues the agent turn and serves the reply', async () => {
    const res = await post('', message);
    expect(res.statusCode).toBe(202);
    const { eventId } = res.json() as { eventId: string };
    const event = JSON.parse(
      await db.psql(
        `select row_to_json(e) from (select name, status, source, meta from events where id = '${eventId}') e`,
      ),
    );
    expect(event).toMatchObject({
      name: 'guest.message.received',
      status: 'accepted',
      source: { kind: 'channel', label: 'Website chat' },
      meta: { conversationId: 'web-conv-0001' },
    });
    const turns = (await db.psql(`select id from agent_turns where event_id = '${eventId}'`))
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    expect(turns).toHaveLength(1);
    const turnId = turns[0];

    const again = await post('', message);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ eventId, duplicate: true });

    await db.psql(
      `insert into conversation_messages (id, org_id, workspace_id, conversation_id, channel,
         direction, body, turn_id, idempotency_key, sent_at)
       values ('msg_01kbqz3t5ee8j9w0r5w1y2z3a4', '${owner.orgId}', '${owner.workspaceId}',
         'web-conv-0001', 'webchat', 'outbound', 'Thanks Amelia!', '${turnId}', 'turn:${turnId}', now())`,
    );
    const replies = await post('/replies', { conversationId: 'web-conv-0001' });
    expect(replies.statusCode).toBe(200);
    expect(replies.json()).toMatchObject({ messages: [{ text: 'Thanks Amelia!' }] });
  });

  it('refuses a wrong signature with 401 and stores nothing', async () => {
    const count = 'select count(*) from events';
    const before = await db.psql(count);
    const res = await post('', { ...message, messageId: 'm-2' }, 'whsec_wrong');
    expect(res.statusCode).toBe(401);
    expect(await db.psql(count)).toBe(before);
  });
});
