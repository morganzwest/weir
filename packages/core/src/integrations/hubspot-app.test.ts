import { type HubspotConnectionId, newId, type OrgId, type WorkspaceId } from '@weir/db';
import { HUBSPOT_WORKFLOW_COPY } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { HUBSPOT_APP_WEBHOOK_FRESH_MS, hubspotInstantDelivery } from './hubspot';
import { hubspotCallbackKey, pickWorkflowConnection } from './hubspot-app';

const target = () => ({
  orgId: newId('org') as OrgId,
  workspaceId: newId('ws') as WorkspaceId,
  connectionId: newId('hsc') as HubspotConnectionId,
});

describe('HubSpot app routing (D-313)', () => {
  it('uses a plain callback ID as is and hashes anything else', () => {
    expect(hubspotCallbackKey('ap-102-4-77')).toBe('ap-102-4-77');
    const long = hubspotCallbackKey('x'.repeat(500));
    expect(long).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(hubspotCallbackKey('x'.repeat(500))).toBe(long);
    expect(hubspotCallbackKey('has space')).toMatch(/^sha256-/);
  });

  it('picks the only connection, the chosen workspace’s, or refuses', () => {
    const a = target();
    const b = target();
    expect(pickWorkflowConnection([], null)).toEqual({
      refused: HUBSPOT_WORKFLOW_COPY.notConnected,
    });
    expect(pickWorkflowConnection([a], null)).toEqual(a);
    expect(pickWorkflowConnection([a, b], null)).toEqual({
      refused: HUBSPOT_WORKFLOW_COPY.chooseWorkspace,
    });
    expect(pickWorkflowConnection([a, b], b.workspaceId)).toEqual(b);
    expect(pickWorkflowConnection([a], b.workspaceId)).toEqual({
      refused: HUBSPOT_WORKFLOW_COPY.workspaceUnknown,
    });
  });

  it('counts an OAuth connection the app called recently as instant delivery', () => {
    const now = new Date('2026-12-09T10:00:00.000Z');
    const recent = new Date(now.getTime() - 60_000).toISOString();
    const stale = new Date(now.getTime() - HUBSPOT_APP_WEBHOOK_FRESH_MS - 1).toISOString();
    const row = { webhooks: false, authKind: 'oauth', lastWebhookAt: recent };
    expect(hubspotInstantDelivery(row, now)).toBe(true);
    expect(hubspotInstantDelivery({ ...row, lastWebhookAt: stale }, now)).toBe(false);
    expect(hubspotInstantDelivery({ ...row, lastWebhookAt: null }, now)).toBe(false);
    expect(hubspotInstantDelivery({ ...row, authKind: 'private_app' }, now)).toBe(false);
    expect(hubspotInstantDelivery({ ...row, authKind: 'private_app', webhooks: true }, now)).toBe(
      true,
    );
  });
});
