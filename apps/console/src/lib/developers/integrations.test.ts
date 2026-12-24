import type { HubspotActionView, HubspotConnectionView, TeamsTargetView } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  hubspotActionBlocked,
  hubspotActionScopes,
  hubspotChanges,
  hubspotDisconnectDescription,
  hubspotInstallNotice,
  hubspotStatusBadge,
  hubspotWebhookUrl,
  INTEGRATIONS_COPY,
  inboxSummary,
  noticeLabels,
  sendChannelSummary,
  splitErrors,
  teamsChanges,
  teamsStatusBadge,
  toggleKind,
} from './integrations';

const action: HubspotActionView = {
  name: 'create_ticket',
  title: 'Create ticket',
  description: 'Creates a HubSpot ticket.',
  enabled: false,
  contractName: null,
  contractId: null,
  risk: 'medium',
  suggestedRisk: 'medium',
  riskOverride: null,
  requireApproval: false,
  scopes: ['crm.objects.contacts.write', 'tickets'],
  missingScopes: [],
};

const connection: HubspotConnectionView = {
  id: 'hsc_01jzzzzzzzzzzzzzzzzzzzzzzz',
  name: 'HubSpot',
  authKind: 'private_app',
  scopes: [],
  actionPrefix: null,
  actions: [action],
  portalId: '12345678',
  uiDomain: 'app-eu1.hubspot.com',
  replyAs: 'A-111',
  replyAsName: 'Front desk',
  inboxIds: ['10', '20'],
  allInboxes: false,
  tickets: true,
  handoff: true,
  status: 'active',
  lastPolledAt: null,
  lastError: null,
  createdAt: '2026-12-08T09:00:00.000Z',
  channelAccounts: [
    { id: '56', channelId: '1002', kind: 'email', name: 'Stay', inboxId: '10', active: true },
    { id: '57', channelId: '1009', kind: 'sms', name: 'Desk', inboxId: '20', active: true },
    { id: '58', channelId: '1007', kind: 'whatsapp', name: 'WA', inboxId: '30', active: true },
  ],
  webhooks: false,
  lastWebhookAt: null,
  workflowActions: true,
  lastWorkflowActionAt: null,
};

const target: TeamsTargetView = {
  id: 'ntt_01jzzzzzzzzzzzzzzzzzzzzzzz',
  name: 'Approvers',
  urlHost: 'prod-12.westeurope.logic.azure.com',
  kinds: ['approval_needed', 'approval_decided'],
  status: 'active',
  lastDeliveredAt: null,
  lastError: null,
  createdAt: '2026-12-08T09:00:00.000Z',
};

describe('status words (icon + word, D-218, D-219)', () => {
  it('reads a failed HubSpot connection as needing attention', () => {
    expect(hubspotStatusBadge('active')).toEqual({ status: 'active', label: 'Active' });
    expect(hubspotStatusBadge('paused')).toEqual({ status: 'paused', label: 'Paused' });
    expect(hubspotStatusBadge('failed')).toEqual({ status: 'failed', label: 'Needs attention' });
  });

  it('reads Teams channels as active or paused', () => {
    expect(teamsStatusBadge('active').label).toBe('Active');
    expect(teamsStatusBadge('paused')).toEqual({ status: 'paused', label: 'Paused' });
  });
});

describe('summaries', () => {
  it('says every inbox only when chosen, and no inbox when none are (D-356)', () => {
    expect(inboxSummary({ allInboxes: true, inboxIds: [] })).toBe('Every inbox');
    expect(inboxSummary({ allInboxes: false, inboxIds: [] })).toBe('No inbox yet');
    expect(inboxSummary({ allInboxes: false, inboxIds: ['1'] })).toBe('1 inbox');
    expect(inboxSummary({ allInboxes: false, inboxIds: ['1', '2', '3'] })).toBe('3 inboxes');
  });

  it('lists notices in the form’s order whatever order they are stored in', () => {
    expect(noticeLabels(['run_failed', 'approval_needed'])).toEqual([
      'Approval needed',
      'Run failed',
    ]);
  });

  it('adds and removes a notice keeping the form’s order', () => {
    expect(toggleKind(['run_failed'], 'approval_needed', true)).toEqual([
      'approval_needed',
      'run_failed',
    ]);
    expect(toggleKind(['approval_needed', 'run_failed'], 'run_failed', false)).toEqual([
      'approval_needed',
    ]);
  });
});

describe('hubspotChanges', () => {
  const same = {
    name: 'HubSpot',
    replyAs: 'A-111',
    inboxIds: ['20', '10'],
    tickets: true,
    handoff: true,
  };

  it('sends nothing when nothing changed (inbox order does not count)', () => {
    expect(hubspotChanges(connection, same)).toEqual({});
  });

  it('sends only the fields that changed, the name trimmed', () => {
    expect(
      hubspotChanges(connection, {
        ...same,
        name: '  Help desk ',
        inboxIds: ['10'],
        handoff: false,
      }),
    ).toEqual({ name: 'Help desk', inboxIds: ['10'], handoff: false });
  });

  it('sends every inbox as its own choice, and the chosen inboxes when it is turned off (D-356)', () => {
    expect(hubspotChanges(connection, { ...same, allInboxes: true })).toEqual({
      allInboxes: true,
    });
    const all = { ...connection, allInboxes: true, inboxIds: [] };
    expect(hubspotChanges(all, { ...same, inboxIds: [], allInboxes: true })).toEqual({});
    expect(hubspotChanges(all, { ...same, inboxIds: ['10'], allInboxes: false })).toEqual({
      allInboxes: false,
      inboxIds: ['10'],
    });
  });

  it('leaves reply-as and inboxes alone when they could not be read', () => {
    expect(hubspotChanges(connection, { name: 'HubSpot', tickets: false, handoff: true })).toEqual({
      tickets: false,
    });
  });

  it('sends a pasted token, trimmed', () => {
    expect(hubspotChanges(connection, { ...same, token: ' pat-eu1-abc ' })).toEqual({
      token: 'pat-eu1-abc',
    });
  });

  it('turns instant delivery on with a pasted secret, and off without one (D-238)', () => {
    expect(
      hubspotChanges(connection, { ...same, webhooks: true, appSecret: ' secret-value-1234 ' }),
    ).toEqual({ webhooks: true, appSecret: 'secret-value-1234' });
    expect(hubspotChanges(connection, { ...same, webhooks: false, appSecret: 'x' })).toEqual({});
    const on = { ...connection, webhooks: true };
    expect(hubspotChanges(on, { ...same, webhooks: true, appSecret: '  ' })).toEqual({});
    expect(hubspotChanges(on, { ...same, webhooks: false, appSecret: 'kept' })).toEqual({
      webhooks: false,
    });
  });

  it('sends the workflow action switch only when it changed (D-313)', () => {
    expect(hubspotChanges(connection, { ...same, workflowActions: true })).toEqual({});
    expect(hubspotChanges(connection, { ...same, workflowActions: false })).toEqual({
      workflowActions: false,
    });
  });
});

describe('channels and webhooks (D-237, D-238)', () => {
  it('lists what message steps can send through the answered inboxes', () => {
    expect(sendChannelSummary(connection)).toBe('Sends SMS and email');
    expect(sendChannelSummary({ ...connection, allInboxes: true, inboxIds: [] })).toBe(
      'Sends WhatsApp, SMS and email',
    );
    // D-356: a connection that reads no inbox sends nothing.
    expect(sendChannelSummary({ ...connection, inboxIds: [] })).toBe(
      INTEGRATIONS_COPY.hubspot.noSendChannels,
    );
    expect(sendChannelSummary({ ...connection, inboxIds: ['99'] })).toBe(
      INTEGRATIONS_COPY.hubspot.noSendChannels,
    );
  });

  it('builds the webhook URL on the hooks host', () => {
    expect(hubspotWebhookUrl('https://hooks.weir.example/', connection.id)).toBe(
      `https://hooks.weir.example/v1/hooks/hubspot/${connection.id}`,
    );
  });
});

describe('teamsChanges', () => {
  it('sends nothing when nothing changed', () => {
    expect(
      teamsChanges(target, { name: 'Approvers', kinds: ['approval_decided', 'approval_needed'] }),
    ).toEqual({});
  });

  it('sends a new name, URL and notices', () => {
    expect(
      teamsChanges(target, {
        name: 'Ops',
        url: ' https://prod-1.westeurope.logic.azure.com/workflows/x ',
        kinds: ['run_failed'],
      }),
    ).toEqual({
      name: 'Ops',
      url: 'https://prod-1.westeurope.logic.azure.com/workflows/x',
      kinds: ['run_failed'],
    });
  });
});

describe('splitErrors', () => {
  it('keeps the fields the form shows and sends the rest to the form alert', () => {
    expect(
      splitErrors(
        { error: 'Fix the fields', fields: { name: 'Too short', status: 'Bad status' } },
        ['name'],
      ),
    ).toEqual({ fields: { name: 'Too short' }, form: 'Bad status' });
  });

  it('falls back to the error when no field is named', () => {
    expect(splitErrors({ error: 'Already connected' }, ['name'])).toEqual({
      fields: {},
      form: 'Already connected',
    });
  });
});

describe('Connect with HubSpot and CRM actions (D-242, D-243)', () => {
  it('reads what the callback came back with', () => {
    const id = 'hsc_01jzzzzzzzzzzzzzzzzzzzzzzz';
    expect(hubspotInstallNotice({ hubspot: 'connected', connection: id })).toEqual({
      kind: 'connected',
      connectionId: id,
    });
    expect(hubspotInstallNotice({ hubspot: 'reconnected', connection: 'nope' })).toEqual({
      kind: 'reconnected',
      connectionId: null,
    });
    expect(hubspotInstallNotice({ hubspot: 'failed', reason: 'denied' })).toEqual({
      kind: 'failed',
      message: 'HubSpot was not connected because access was not allowed.',
    });
    // Unknown reasons say the generic words, never the query string's.
    expect(hubspotInstallNotice({ hubspot: 'failed', reason: '<b>hi</b>' })).toEqual({
      kind: 'failed',
      message: 'HubSpot did not finish connecting. Try again.',
    });
    expect(hubspotInstallNotice({ hubspot: ['connected', 'failed'] })).toBeNull();
    expect(hubspotInstallNotice({})).toBeNull();
  });

  it('says what Disconnect does for each kind of connection', () => {
    expect(hubspotDisconnectDescription(connection)).not.toMatch(/CRM actions|forget/);
    const oauth = {
      ...connection,
      authKind: 'oauth' as const,
      actions: [{ ...action, enabled: true, contractName: 'hubspot.create_ticket' }],
    };
    const text = hubspotDisconnectDescription(oauth);
    expect(text).toContain('Its CRM actions stop working');
    expect(text).toContain('HubSpot is asked to forget Weir’s access.');
    expect(text).not.toMatch(/—/);
  });

  it('lists the scopes an action needs, and why it cannot be turned on', () => {
    expect(hubspotActionScopes(action)).toBe('Needs crm.objects.contacts.write and tickets');
    expect(hubspotActionBlocked(action)).toBeNull();
    const missing = { ...action, missingScopes: ['tickets'] };
    expect(hubspotActionBlocked(missing)).toBe(
      'HubSpot did not allow tickets. Connect with HubSpot again and allow it.',
    );
    // Already on: it can still be turned off.
    expect(hubspotActionBlocked({ ...missing, enabled: true })).toBeNull();
  });
});

describe('copy', () => {
  it('uses no em dashes (UI copy rule)', () => {
    expect(JSON.stringify(INTEGRATIONS_COPY)).not.toMatch(/—/);
  });
});
