import type { HubspotConnectionId, UserId, WebhookId } from '@weir/db';
import { describe, expect, it } from 'vitest';
import { checkContext, KEY, OTHER_WS, USER, WS } from '../test-helpers';
import type { Principal } from '../types';
import { checkAuthentication } from './authentication';

const WHK = 'whk_01h455vb4pex5vsknk084sn02q' as WebhookId;
const FLOW = 'flw_01h455vb4pex5vsknk084sn02q';
const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const OTHER_USER = 'usr_01h455vb4pex5vsknk084sn02r' as UserId;

const verdict = (source: object, principal: Principal | null, userId: UserId = USER) =>
  checkAuthentication(
    checkContext({ source: source as never, principal }, { userId: userId as never }),
  );

describe('Authentication check (FR-22 #1, D-78)', () => {
  it('passes a console user acting as themselves', () => {
    expect(
      verdict({ kind: 'human', id: USER, label: 'Sam' }, { kind: 'session', userId: USER }),
    ).toEqual({
      ok: true,
      d: 'Signed-in console user',
    });
  });

  it('fails without credentials', () => {
    expect(verdict({ kind: 'human', id: USER, label: 'Sam' }, null)).toEqual({
      ok: false,
      d: 'No credentials were presented',
      reason: 'Authentication failed: No credentials were presented',
    });
  });

  it('refuses a console session labelled as an agent (D-07)', () => {
    const result = verdict(
      { kind: 'agent', id: AGENT, label: 'Guest' },
      { kind: 'session', userId: USER },
    );
    expect(result).toMatchObject({ ok: false, d: 'Credentials do not match the agent source' });
  });

  it('refuses a session publishing as another user', () => {
    expect(
      verdict({ kind: 'human', id: OTHER_USER, label: 'Ann' }, { kind: 'session', userId: USER }),
    ).toMatchObject({ ok: false, d: 'Credentials belong to a different user' });
    expect(
      verdict(
        { kind: 'human', id: USER, label: 'Sam' },
        { kind: 'session', userId: USER },
        OTHER_USER,
      ),
    ).toMatchObject({ ok: false, d: 'Credentials belong to a different user' });
  });

  it('binds API and MCP keys to their source, key and workspace', () => {
    const key = (via: 'api' | 'mcp', workspaceId = WS): Principal => ({
      kind: 'api_key',
      keyId: KEY,
      workspaceId,
      via,
    });
    expect(verdict({ kind: 'api', id: KEY, label: 'PMS' }, key('api'))).toEqual({
      ok: true,
      d: 'API key',
    });
    expect(verdict({ kind: 'mcp', id: KEY, label: 'Claude' }, key('mcp'))).toEqual({
      ok: true,
      d: 'MCP client token',
    });
    expect(verdict({ kind: 'mcp', id: KEY, label: 'PMS' }, key('api'))).toMatchObject({
      ok: false,
      d: 'Credentials do not match the mcp source',
    });
    expect(verdict({ kind: 'api', id: KEY, label: 'PMS' }, key('api', OTHER_WS))).toMatchObject({
      ok: false,
      d: 'Credentials are for another workspace',
    });
    expect(
      verdict({ kind: 'api', id: 'key_01h455vb4pex5vsknk084sn02r', label: 'PMS' }, key('api')),
    ).toMatchObject({ ok: false, d: 'Credentials belong to a different API key' });
  });

  it('binds an MCP client authorised through OAuth to its grant, person and workspace (D-265)', () => {
    const GRANT = 'ogr_01h455vb4pex5vsknk084sn02q';
    const oauth = (patch: Partial<Extract<Principal, { kind: 'oauth' }>> = {}): Principal => ({
      kind: 'oauth',
      grantId: GRANT as never,
      userId: USER,
      workspaceId: WS,
      ...patch,
    });
    const source = { kind: 'mcp', id: GRANT, label: 'Claude for Sam' };
    expect(verdict(source, oauth())).toEqual({
      ok: true,
      d: 'MCP client authorised by a person through OAuth',
    });
    expect(verdict(source, oauth({ workspaceId: OTHER_WS }))).toMatchObject({
      ok: false,
      d: 'Credentials are for another workspace',
    });
    expect(verdict({ ...source, id: 'ogr_01h455vb4pex5vsknk084sn02r' }, oauth())).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different API key',
    });
    expect(verdict(source, oauth(), OTHER_USER)).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different user',
    });
    // D-345: a Weir CLI session publishes as an API source, bound the same way.
    expect(verdict({ ...source, kind: 'api' }, oauth())).toEqual({
      ok: true,
      d: 'Weir CLI signed in by a person through OAuth',
    });
    expect(verdict({ ...source, kind: 'api' }, oauth(), OTHER_USER)).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different user',
    });
  });

  it('needs a verified signature for webhook and channel sources', () => {
    const hook = (signatureVerified: boolean): Principal => ({
      kind: 'webhook',
      webhookId: WHK,
      workspaceId: WS,
      signatureVerified,
    });
    expect(verdict({ kind: 'webhook', id: WHK, label: 'PMS' }, hook(true))).toEqual({
      ok: true,
      d: 'Signed webhook, HMAC verified',
    });
    expect(verdict({ kind: 'channel', id: WHK, label: 'WhatsApp' }, hook(true))).toEqual({
      ok: true,
      d: 'Signed channel webhook',
    });
    expect(verdict({ kind: 'webhook', id: WHK, label: 'PMS' }, hook(false))).toMatchObject({
      ok: false,
      d: 'Webhook signature was not verified',
    });
  });

  it('binds a playground channel source to the signed-in person who typed (D-124)', () => {
    const session: Principal = { kind: 'session', userId: USER };
    const playground = { kind: 'channel', id: USER, label: 'Web chat (playground)' };
    expect(verdict(playground, session)).toEqual({
      ok: true,
      d: 'Signed-in console user in the playground',
    });
    // Another person's ID, or a session of another user than the request's.
    expect(verdict({ ...playground, id: OTHER_USER }, session)).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different user',
    });
    expect(verdict(playground, session, OTHER_USER)).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different user',
    });
    // A session can never pose as a signed channel endpoint or a plain webhook.
    expect(verdict({ kind: 'channel', id: WHK, label: 'Chat' }, session)).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different user',
    });
    expect(verdict({ kind: 'webhook', id: USER, label: 'PMS' }, session)).toMatchObject({
      ok: false,
      d: 'Credentials do not match the webhook source',
    });
  });

  it('binds internal identities to the flow, agent or scheduler they name', () => {
    const internal = (service: 'flow' | 'agent' | 'scheduler', id: string): Principal => ({
      kind: 'internal',
      service,
      id,
      workspaceId: WS,
    });
    expect(verdict({ kind: 'flow', id: FLOW, label: 'Check-in' }, internal('flow', FLOW))).toEqual({
      ok: true,
      d: 'Published flow, workspace scope',
    });
    expect(verdict({ kind: 'agent', id: AGENT, label: 'Guest' }, internal('agent', AGENT))).toEqual(
      {
        ok: true,
        d: 'Agent runtime',
      },
    );
    expect(
      verdict({ kind: 'schedule', label: 'Daily digest' }, internal('scheduler', FLOW)),
    ).toEqual({
      ok: true,
      d: 'Platform scheduler',
    });
    expect(
      verdict({ kind: 'agent', id: AGENT, label: 'Guest' }, internal('flow', AGENT)),
    ).toMatchObject({
      ok: false,
      d: 'Credentials do not match the agent source',
    });
    expect(
      verdict({ kind: 'flow', id: FLOW, label: 'Check-in' }, internal('flow', 'flw_other')),
    ).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different flow',
    });
    expect(verdict({ kind: 'agent', label: 'Guest' }, internal('agent', AGENT))).toMatchObject({
      ok: false,
      d: 'Credentials belong to a different agent',
    });
  });

  describe('HubSpot connections (D-218)', () => {
    const HSC = 'hsc_01h455vb4pex5vsknk084sn02q' as HubspotConnectionId;
    const source = { kind: 'channel', id: HSC, label: 'HubSpot' };
    const principal = (over: Partial<Extract<Principal, { kind: 'integration' }>> = {}) =>
      ({
        kind: 'integration',
        integration: 'hubspot',
        connectionId: HSC,
        workspaceId: WS,
        ...over,
      }) as Principal;

    it('passes a connection publishing as itself', () => {
      expect(verdict(source, principal())).toEqual({
        ok: true,
        d: 'HubSpot private app, polled by Weir',
      });
    });

    it('refuses another connection, another workspace and a non-channel source', () => {
      expect(
        verdict(source, principal({ connectionId: 'hsc_01h455vb4pex5vsknk084sn02r' as never })),
      ).toMatchObject({ ok: false, d: 'Credentials belong to a different webhook' });
      expect(verdict(source, principal({ workspaceId: OTHER_WS }))).toMatchObject({
        ok: false,
        d: 'Credentials are for another workspace',
      });
      expect(verdict({ kind: 'webhook', id: HSC, label: 'HubSpot' }, principal())).toMatchObject({
        ok: false,
      });
    });
  });

  describe('Stripe connections (D-350)', () => {
    const STC = 'stc_01h455vb4pex5vsknk084sn02q';
    const source = { kind: 'channel', id: STC, label: 'Stripe · Payments' };
    const principal = (over: Record<string, unknown> = {}) =>
      ({
        kind: 'integration',
        integration: 'stripe',
        connectionId: STC,
        workspaceId: WS,
        ...over,
      }) as Principal;

    it('passes a connection publishing its own verified webhook call', () => {
      expect(verdict(source, principal())).toEqual({
        ok: true,
        d: 'Stripe webhook, signature verified',
      });
    });

    it('refuses another connection and another workspace', () => {
      expect(
        verdict(source, principal({ connectionId: 'stc_01h455vb4pex5vsknk084sn02r' })),
      ).toMatchObject({ ok: false, d: 'Credentials belong to a different webhook' });
      expect(verdict(source, principal({ workspaceId: OTHER_WS }))).toMatchObject({ ok: false });
    });
  });

  describe('Aircall connections (D-351)', () => {
    const ACN = 'acn_01h455vb4pex5vsknk084sn02q';
    const source = { kind: 'channel', id: ACN, label: 'Aircall · Reservations' };
    const principal = (over: Record<string, unknown> = {}) =>
      ({
        kind: 'integration',
        integration: 'aircall',
        connectionId: ACN,
        workspaceId: WS,
        ...over,
      }) as unknown as Principal;

    it('passes a connection publishing as itself', () => {
      expect(verdict(source, principal())).toEqual({
        ok: true,
        d: 'Aircall webhook, token verified',
      });
    });

    it('refuses a HubSpot ID claiming to be Aircall, and another workspace', () => {
      const hsc = 'hsc_01h455vb4pex5vsknk084sn02q';
      expect(verdict({ ...source, id: hsc }, principal({ connectionId: hsc }))).toMatchObject({
        ok: false,
        d: 'Credentials belong to a different webhook',
      });
      expect(verdict(source, principal({ workspaceId: OTHER_WS }))).toMatchObject({
        ok: false,
        d: 'Credentials are for another workspace',
      });
    });
  });
});
