// Credentials for the demo traffic generator (infra/demo/traffic.mjs, D-136). The generator only
// talks to the public API and the signed web chat endpoints, so it needs, per workspace, an API
// key and the channel's signing secret. `pnpm db:seed -- --traffic` keeps them sealed in a
// dev-only file (infra/compose/secrets/demo-traffic.json, gitignored like the dev key, D-140):
//
// - the "Demo traffic" key of each workspace (events:write, contracts:call, 30 days) is reused
//   while the file's secret still authenticates; otherwise the old "Demo traffic" keys are revoked
//   and a new one is created (an API key secret cannot be recovered, FR-110);
// - web chat secrets are opened from their sealed form with the vault, read through the same
//   pre-authentication lookup the api uses to verify deliveries (D-124).
//
// The file holds secrets, so it is sealed (AES-256-GCM under its own key file,
// infra/compose/secrets/demo-traffic.key, D-140), written 0600 and never in production unless
// asked for. The generator opens it with the same few lines of node:crypto.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { apiKeys, findWebhookBySlug, type WebhookId, type WorkspaceId, withTenant } from '@weir/db';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { authenticateApiKey } from '../api-keys/authenticate';
import { type ApiKeyManager, createApiKey, revokeApiKey } from '../api-keys/manage';
import { webhookSecretPurpose } from '../channels/webchat';
import { SAMPLE_WORKSPACES, type SampleWorkspace } from '../flows/sample-flows';

/** Name of the generator's key in each workspace. */
const TRAFFIC_KEY_NAME = 'Demo traffic';

interface WorkspaceCredentials {
  workspaceId: string;
  apiKeyId: string;
  apiKey: string;
  /** The web chat channel's address and signing secret, where the workspace has one. */
  webchat: { slug: string; secret: string } | null;
}

/** What the file holds. Version 1. */
export interface TrafficCredentials {
  version: 1;
  orgSlug: string;
  workspaces: Record<SampleWorkspace, WorkspaceCredentials>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function workspaceCredentials(value: unknown): WorkspaceCredentials | null {
  if (!isRecord(value)) return null;
  const { workspaceId, apiKeyId, apiKey, webchat } = value;
  if (!isText(workspaceId) || !isText(apiKeyId) || !isText(apiKey)) return null;
  if (webchat === null) return { workspaceId, apiKeyId, apiKey, webchat: null };
  if (!isRecord(webchat) || !isText(webchat.slug) || !isText(webchat.secret)) return null;
  return { workspaceId, apiKeyId, apiKey, webchat: { slug: webchat.slug, secret: webchat.secret } };
}

/** Parses the file's JSON, or null when it is missing, unreadable or another shape. */
export function parseTrafficCredentials(text: string | null): TrafficCredentials | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== 1 || !isText(value.orgSlug)) return null;
  if (!isRecord(value.workspaces)) return null;
  const workspaces = {} as Record<SampleWorkspace, WorkspaceCredentials>;
  for (const key of SAMPLE_WORKSPACES) {
    const parsed = workspaceCredentials(value.workspaces[key]);
    if (!parsed) return null;
    workspaces[key] = parsed;
  }
  return { version: 1, orgSlug: value.orgSlug, workspaces };
}

/** The sealed file's marker, version and associated data (D-140). */
const SEALED_KIND = 'weir-demo-traffic';
const SEALED_VERSION = 2;
const SEALED_AAD = Buffer.from(`${SEALED_KIND}:${SEALED_VERSION}`, 'utf8');
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A new sealing key, as the key file holds it (base64 of 32 random bytes and a newline). */
export function newTrafficKey(): string {
  return `${randomBytes(KEY_BYTES).toString('base64')}\n`;
}

/** The 32-byte sealing key from the key file's content (base64), or null when it is not one. */
export function parseTrafficKey(content: string): Uint8Array | null {
  const text = content.trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) return null;
  const key = Buffer.from(text, 'base64');
  return key.byteLength === KEY_BYTES ? Uint8Array.from(key) : null;
}

/** The file's text: the credentials sealed with AES-256-GCM under `key` (D-140). */
export function sealTrafficCredentials(credentials: TrafficCredentials, key: Uint8Array): string {
  if (key.byteLength !== KEY_BYTES) throw new Error('The demo traffic key must be 32 bytes.');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(SEALED_AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  const sealed = {
    kind: SEALED_KIND,
    version: SEALED_VERSION,
    alg: 'A256GCM',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return `${JSON.stringify(sealed, null, 2)}\n`;
}

/**
 * The credentials in a sealed file, or null when it is missing, unsealed (an older plaintext
 * file), sealed under another key, tampered with or another shape. A null makes the seed issue
 * new keys and revoke the old ones.
 */
export function openTrafficCredentials(
  text: string | null,
  key: Uint8Array,
): TrafficCredentials | null {
  if (!text || key.byteLength !== KEY_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.kind !== SEALED_KIND || value.version !== SEALED_VERSION) {
    return null;
  }
  const { iv, tag, data } = value;
  if (!isText(iv) || !isText(tag) || !isText(data)) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(SEALED_AAD);
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
    return parseTrafficCredentials(plain.toString('utf8'));
  } catch {
    return null;
  }
}

export interface TrafficCredentialInput {
  manager: ApiKeyManager;
  orgSlug: string;
  workspaces: Record<SampleWorkspace, WorkspaceId>;
  /** The web chat channel of each workspace that has one. */
  webchats: Partial<Record<SampleWorkspace, { id: WebhookId; slug: string }>>;
  /** What the file held before, if anything. */
  current: TrafficCredentials | null;
  vault: Vault;
  now?: () => Date;
}

/** Whether `secret` still authenticates as key `keyId` of `workspaceId`. */
async function stillValid(
  secret: string,
  keyId: string,
  workspaceId: WorkspaceId,
  now: () => Date,
): Promise<boolean> {
  const result = await authenticateApiKey(secret, { now });
  return result.ok && result.key.id === keyId && result.key.workspaceId === workspaceId;
}

async function ensureKey(
  input: TrafficCredentialInput,
  workspaceId: WorkspaceId,
  current: WorkspaceCredentials | undefined,
  now: () => Date,
): Promise<{ apiKeyId: string; apiKey: string; created: boolean }> {
  if (
    current &&
    current.workspaceId === workspaceId &&
    (await stillValid(current.apiKey, current.apiKeyId, workspaceId, now))
  ) {
    return { apiKeyId: current.apiKeyId, apiKey: current.apiKey, created: false };
  }
  const stale = await withTenant(input.manager.tenant, (tx) =>
    tx
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.workspaceId, workspaceId),
          eq(apiKeys.name, TRAFFIC_KEY_NAME),
          eq(apiKeys.status, 'active'),
        ),
      ),
  );
  for (const key of stale) await revokeApiKey(input.manager, workspaceId, key.id, { now });
  const { key, secret } = await createApiKey(
    input.manager,
    workspaceId,
    { name: TRAFFIC_KEY_NAME, scopes: ['events:write', 'contracts:call'], expiresInDays: 30 },
    { now },
  );
  return { apiKeyId: key.id, apiKey: secret, created: true };
}

/**
 * The generator's credentials for every workspace, reusing what still works. `keysCreated` counts
 * the keys made on this run.
 */
export async function ensureTrafficCredentials(
  input: TrafficCredentialInput,
): Promise<{ credentials: TrafficCredentials; keysCreated: number }> {
  const now = input.now ?? (() => new Date());
  let keysCreated = 0;
  const workspaces = {} as Record<SampleWorkspace, WorkspaceCredentials>;
  for (const key of SAMPLE_WORKSPACES) {
    const workspaceId = input.workspaces[key];
    const apiKey = await ensureKey(input, workspaceId, input.current?.workspaces[key], now);
    if (apiKey.created) keysCreated += 1;
    const channel = input.webchats[key];
    let webchat: WorkspaceCredentials['webchat'] = null;
    if (channel) {
      // The sealed secret is readable only through the pre-authentication lookup (D-124).
      const row = await findWebhookBySlug(workspaceId, channel.slug);
      if (row?.id !== channel.id || row.orgId !== input.manager.tenant.orgId) {
        throw new Error('The web chat channel is not visible.');
      }
      const secret = await input.vault.decrypt(
        { orgId: input.manager.tenant.orgId, purpose: webhookSecretPurpose(channel.id) },
        row.secretEnc,
      );
      webchat = { slug: channel.slug, secret };
    }
    workspaces[key] = { workspaceId, apiKeyId: apiKey.apiKeyId, apiKey: apiKey.apiKey, webchat };
  }
  return {
    credentials: { version: 1, orgSlug: input.orgSlug, workspaces },
    keysCreated,
  };
}
