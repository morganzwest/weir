// The prototype's Developers keys (sim-engine §8.7, D-136) for Arvel Apartments, created through
// the key service so each has its `key.created` entry: "Guest chat widget", "PMS webhook relay",
// "Reporting export" and the revoked "Old staging key". Their secrets are shown nowhere: the seed
// drops them, as a console user who never copied them would (the demo traffic keys are separate,
// traffic-credentials.ts). Safe to run again: keys are matched by name, whatever their status.

import { apiKeys, type WorkspaceId, withTenant } from '@weir/db';
import type { ApiKeyScope } from '@weir/schemas';
import { and, eq } from 'drizzle-orm';
import { type ApiKeyManager, createApiKey, revokeApiKey } from '../api-keys/manage';

interface SampleApiKey {
  name: string;
  scopes: ApiKeyScope[];
  expiresInDays: 30 | 90 | 365 | null;
  revoked: boolean;
}

const SAMPLE_API_KEYS: readonly SampleApiKey[] = [
  { name: 'Guest chat widget', scopes: ['events:write'], expiresInDays: 365, revoked: false },
  {
    name: 'PMS webhook relay',
    scopes: ['events:write', 'contracts:call'],
    expiresInDays: 365,
    revoked: false,
  },
  {
    name: 'Reporting export',
    scopes: ['ledger:read', 'runs:read'],
    expiresInDays: 90,
    revoked: false,
  },
  { name: 'Old staging key', scopes: ['events:write'], expiresInDays: 30, revoked: true },
];

export interface SeededApiKey {
  name: string;
  id: string;
  created: boolean;
}

/** Creates the sample keys missing from `workspaceId` and revokes the one the prototype shows revoked. */
export async function seedSampleApiKeys(
  manager: ApiKeyManager,
  workspaceId: WorkspaceId,
): Promise<SeededApiKey[]> {
  const existing = await withTenant(manager.tenant, (tx) =>
    tx
      .select({ id: apiKeys.id, name: apiKeys.name })
      .from(apiKeys)
      .where(and(eq(apiKeys.workspaceId, workspaceId))),
  );
  const seeded: SeededApiKey[] = [];
  for (const sample of SAMPLE_API_KEYS) {
    const found = existing.find((k) => k.name === sample.name);
    if (found) {
      seeded.push({ name: sample.name, id: found.id, created: false });
      continue;
    }
    const { key } = await createApiKey(manager, workspaceId, {
      name: sample.name,
      scopes: sample.scopes,
      expiresInDays: sample.expiresInDays,
    });
    if (sample.revoked) await revokeApiKey(manager, workspaceId, key.id);
    seeded.push({ name: sample.name, id: key.id, created: true });
  }
  return seeded;
}
