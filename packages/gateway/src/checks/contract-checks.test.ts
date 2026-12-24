// FR-22 #2 Schema and #3 Permission (D-41, D-115), with a contract looked up in memory.

import type { ContractId } from '@weir/db';
import { contractJsonSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { contractSchemaHash } from '../contracts/validator';
import { checkContext, KEY, USER } from '../test-helpers';
import type { ApiKeyFacts, ContractFacts, OAuthGrantFacts } from '../types';
import { checkPermission } from './permission';
import { checkSchema } from './schema';

const CONTRACT_ID = 'ctr_01h455vb4pex5vsknk084sn02q' as ContractId;
const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const NAME = 'guest.checkin.early_request';
const schema = contractJsonSchema(NAME, [
  { name: 'reservationId', type: 'string', required: true, description: '' },
  { name: 'requestedTime', type: 'string', required: true, description: '', format: 'time' },
]);

function contract(patch: Partial<ContractFacts> = {}): ContractFacts {
  return {
    id: CONTRACT_ID,
    name: NAME,
    status: 'active',
    risk: 'medium',
    currentVersion: 3,
    requestedVersion: 3,
    version: {
      version: 3,
      jsonSchema: schema as unknown as Record<string, unknown>,
      schemaHash: contractSchemaHash(schema),
    },
    ...patch,
  };
}

const valid = { reservationId: 'AA-24811', requestedTime: '11:00' };
const agentSource = { kind: 'agent' as const, id: AGENT, label: 'Guest Experience' };
const apiSource = { kind: 'api' as const, id: KEY, label: 'API key cdt_abcdefgh' };

describe('Schema (FR-22 #2)', () => {
  it('passes events that are not contracts, with the prototype copy', () => {
    expect(checkSchema(checkContext({ name: 'guest.message.received' }))).toEqual({
      ok: true,
      d: 'Typed event, no contract attached',
    });
    expect(
      checkSchema(checkContext({ source: { kind: 'flow', id: 'flw_x', label: 'A flow' } })),
    ).toEqual({ ok: true, d: 'Internal event from a published flow' });
  });

  it('validates against the requested version', () => {
    expect(
      checkSchema(checkContext({ name: NAME, data: valid }, { contract: contract() })),
    ).toEqual({ ok: true, d: `Valid against ${NAME} v3` });
  });

  it('blocks invalid data with every message in the detail and the first in the reason', () => {
    expect(
      checkSchema(
        checkContext({ name: NAME, data: { requestedTime: '9am' } }, { contract: contract() }),
      ),
    ).toEqual({
      ok: false,
      d: 'reservationId is required; requestedTime must be HH:MM',
      reason: 'Schema validation failed: reservationId is required',
    });
  });

  it('blocks a pinned version that does not exist', () => {
    const missing = contract({ requestedVersion: 9, version: null });
    expect(checkSchema(checkContext({ name: NAME, data: valid }, { contract: missing }))).toEqual({
      ok: false,
      d: `${NAME} has no version 9`,
      reason: `Schema validation failed: ${NAME} has no version 9`,
    });
  });

  it('leaves deprecated contracts to the Permission check', () => {
    const deprecated = contract({ status: 'deprecated' });
    expect(checkSchema(checkContext({ name: NAME, data: {} }, { contract: deprecated }))).toEqual({
      ok: true,
      d: 'Not checked: the contract is deprecated',
    });
  });
});

function key(patch: Partial<ApiKeyFacts> = {}): ApiKeyFacts {
  return {
    scopes: ['events:write', 'contracts:call'],
    contractNames: null,
    status: 'active',
    expiresAt: null,
    ...patch,
  };
}

describe('Permission (FR-22 #3)', () => {
  it('refuses a deprecated contract for every source', async () => {
    const deprecated = contract({ status: 'deprecated' });
    expect(await checkPermission(checkContext({ name: NAME }, { contract: deprecated }))).toEqual({
      ok: false,
      d: `${NAME} is deprecated`,
      reason: `Permission denied: ${NAME} is deprecated`,
    });
  });

  it('lets an agent call a contract it is granted, and only that', async () => {
    const granted = await checkPermission(
      checkContext(
        { name: NAME, source: agentSource },
        {
          contract: contract(),
          facts: { agentHasContract: async (a, c) => a === AGENT && c === CONTRACT_ID },
        },
      ),
    );
    expect(granted).toEqual({ ok: true, d: `Guest Experience is granted ${NAME}` });

    const ungranted = await checkPermission(
      checkContext(
        { name: NAME, source: agentSource },
        { contract: contract(), facts: { agentHasContract: async () => false } },
      ),
    );
    expect(ungranted).toEqual({
      ok: false,
      d: `Guest Experience is not granted ${NAME}`,
      reason: `Permission denied: Guest Experience is not granted ${NAME}`,
    });
  });

  it('refuses an agent event that is not a contract', async () => {
    expect(
      await checkPermission(checkContext({ name: 'guest.reply.sent', source: agentSource })),
    ).toEqual({
      ok: false,
      d: 'Agents can only publish through contracts',
      reason: 'Agent tried to publish an event that is not a contract',
    });
  });

  it('needs contracts:call for contract events and events:write for the rest', async () => {
    const run = (k: ApiKeyFacts | null, withContract: boolean) =>
      checkPermission(
        checkContext(
          { name: withContract ? NAME : 'pms.booking.created', source: apiSource },
          {
            contract: withContract ? contract() : null,
            facts: { apiKey: async (id) => (id === KEY ? k : null) },
          },
        ),
      );
    expect(await run(key(), true)).toEqual({ ok: true, d: 'API key with contracts:call' });
    expect(await run(key(), false)).toEqual({ ok: true, d: 'API key with events:write' });
    expect(await run(key({ scopes: ['events:write'] }), true)).toMatchObject({
      ok: false,
      d: 'API key lacks the contracts:call scope',
    });
    expect(await run(key({ scopes: ['contracts:call'] }), false)).toMatchObject({
      ok: false,
      d: 'API key lacks the events:write scope',
    });
  });

  it('honours the key contract list (D-41) and the key lifecycle', async () => {
    const run = (k: ApiKeyFacts | null) =>
      checkPermission(
        checkContext(
          { name: NAME, source: apiSource },
          { contract: contract(), facts: { apiKey: async () => k } },
        ),
      );
    expect(await run(key({ contractNames: [NAME] }))).toMatchObject({ ok: true });
    expect(await run(key({ contractNames: ['billing.refund.request'] }))).toEqual({
      ok: false,
      d: `This API key may not call ${NAME}`,
      reason: `Permission denied: This API key may not call ${NAME}`,
    });
    expect(await run(null)).toMatchObject({ ok: false, d: 'The API key is no longer active' });
    expect(await run(key({ status: 'revoked' }))).toMatchObject({
      ok: false,
      d: 'The API key is no longer active',
    });
    expect(await run(key({ expiresAt: '2026-12-05T10:00:00.000Z' }))).toMatchObject({
      ok: false,
      d: 'The API key has expired',
    });
  });

  it('names MCP clients as such', async () => {
    const result = await checkPermission(
      checkContext(
        { name: NAME, source: { ...apiSource, kind: 'mcp' } },
        { contract: contract(), facts: { apiKey: async () => key() } },
      ),
    );
    expect(result).toEqual({ ok: true, d: 'MCP client token' });
  });

  it('lets an MCP client authorised through OAuth call contracts only while its grant is active (D-265)', async () => {
    const GRANT = 'ogr_01h455vb4pex5vsknk084sn02q';
    const grant = (patch: Partial<OAuthGrantFacts> = {}): OAuthGrantFacts => ({
      status: 'active',
      scopes: ['contracts:call'],
      userId: USER,
      ...patch,
    });
    const run = (g: OAuthGrantFacts | null, withContract = true) =>
      checkPermission(
        checkContext(
          {
            name: withContract ? NAME : 'pms.booking.created',
            source: { kind: 'mcp', id: GRANT, label: 'Claude for Sam' },
          },
          {
            contract: withContract ? contract() : null,
            facts: { oauthGrant: async (id) => (id === GRANT ? g : null) },
          },
        ),
      );
    expect(await run(grant())).toEqual({
      ok: true,
      d: 'MCP client authorised through OAuth, contracts:call',
    });
    expect(await run(grant(), false)).toMatchObject({
      ok: false,
      d: 'MCP clients authorised through OAuth can only call contracts',
    });
    expect(await run(grant({ status: 'revoked' }))).toMatchObject({
      ok: false,
      d: 'The MCP client’s access was revoked',
    });
    expect(await run(null)).toMatchObject({ ok: false, d: 'The MCP client’s access was revoked' });
    expect(await run(grant({ scopes: [] }))).toMatchObject({
      ok: false,
      d: 'The MCP client was not given the contracts:call scope',
    });
  });

  it('passes the other sources with the prototype copy', async () => {
    const cases = [
      [{ kind: 'human', id: 'usr_x', label: 'Sam' }, 'Signed-in console user'],
      [{ kind: 'flow', id: 'flw_x', label: 'Flow' }, 'Published flow, workspace scope'],
      [{ kind: 'webhook', id: 'whk_x', label: 'Hook' }, 'Signed webhook, HMAC verified'],
      [{ kind: 'channel', id: 'whk_x', label: 'Chat' }, 'Signed channel webhook'],
      // D-124: the playground sends as the signed-in person.
      [
        { kind: 'channel', id: 'usr_x', label: 'Web chat (playground)' },
        'Signed-in console user in the playground',
      ],
      [{ kind: 'schedule', label: 'Schedule' }, 'Platform scheduler'],
    ] as const;
    for (const [source, d] of cases) {
      expect(
        await checkPermission(checkContext({ name: NAME, source }, { contract: contract() })),
      ).toEqual({ ok: true, d });
    }
  });
});
