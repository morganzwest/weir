// Weir CLI sessions (D-345, D-346): which scopes each role can use, and the ledger entries a CLI
// grant writes. The database paths run in oauth.int.test.ts.

import { WEIR_CLI_CLIENT_ID } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { cliScopesForRole } from './cli';
import { grantLedgerEntry } from './grants';

describe('cliScopesForRole', () => {
  it('gives each role only the scopes its permissions cover (D-346)', () => {
    expect(cliScopesForRole('viewer')).toEqual(['runs:read', 'ledger:read', 'flows:read']);
    expect(cliScopesForRole('approver')).toEqual([
      'runs:read',
      'approvals:write',
      'ledger:read',
      'flows:read',
    ]);
    expect(cliScopesForRole('builder')).toEqual([
      'events:write',
      'contracts:call',
      'runs:read',
      'runs:write',
      'ledger:read',
      'flows:read',
      'flows:write',
      'flows:publish',
    ]);
    expect(cliScopesForRole('admin')).toHaveLength(9);
    expect(cliScopesForRole('owner')).toHaveLength(9);
    expect(cliScopesForRole('nobody')).toEqual([]);
  });
});

describe('grantLedgerEntry for the Weir CLI', () => {
  const grant = {
    id: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4' as never,
    workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4' as never,
    clientId: WEIR_CLI_CLIENT_ID as never,
    clientName: 'Weir CLI',
    redirectUri: 'http://127.0.0.1:53119/callback',
    scopes: ['runs:read'],
  };
  const actor = { kind: 'user', id: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4', label: 'Sam' };

  it('writes cli_session.authorized with method, scopes, version and OS, never a host', () => {
    const entry = grantLedgerEntry('mcp_client.authorized', grant, actor, undefined, {
      os: 'macos',
      cliVersion: '0.1.0',
    });
    expect(entry).toMatchObject({
      type: 'cli_session.authorized',
      subject: { kind: 'cli_session', id: grant.id },
      payload: { method: 'browser', scopes: ['runs:read'], os: 'macos', cliVersion: '0.1.0' },
    });
    expect(JSON.stringify(entry)).not.toContain('127.0.0.1');
  });

  it('names a revocation by the CLI itself a logout', () => {
    const entry = grantLedgerEntry('mcp_client.revoked', grant, actor, 'client');
    expect(entry).toMatchObject({ type: 'cli_session.revoked', payload: { reason: 'logout' } });
  });
});
