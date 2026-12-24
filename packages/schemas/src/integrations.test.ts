import { describe, expect, it } from 'vitest';
import {
  conversationChannel,
  createHubspotConnectionSchema,
  createTeamsTargetSchema,
  guestAttachmentsOf,
  type HubspotChannelAccount,
  hubspotAppSecretSchema,
  hubspotConversationId,
  hubspotInboxScope,
  hubspotReadsInbox,
  hubspotReadsNoInbox,
  hubspotSendAccounts,
  hubspotSendChannels,
  hubspotThreadOf,
  hubspotWebhookPath,
  parseTeamsWebhookUrl,
  readHubspotChannelAccounts,
  updateHubspotConnectionSchema,
} from './integrations';
import { notificationContent, notificationRecipientRoles } from './notification';
import { webchatInboundSchema } from './webchat';

describe('HubSpot conversations (D-218)', () => {
  it('names a thread per portal and reads it back', () => {
    const id = hubspotConversationId('20000002', '8812345678');
    expect(id).toBe('hubspot-20000002-8812345678');
    expect(hubspotThreadOf(id)).toEqual({ portalId: '20000002', threadId: '8812345678' });
    expect(hubspotThreadOf('play-abc12345')).toBeNull();
    expect(hubspotThreadOf('hubspot-abc-1')).toBeNull();
  });

  it('delivers hubspot- conversations through HubSpot and the rest through web chat', () => {
    expect(conversationChannel('hubspot-1-2')).toBe('hubspot');
    expect(conversationChannel('play-abc12345')).toBe('webchat');
    expect(conversationChannel('widget_conversation_1')).toBe('webchat');
  });

  it('keeps the hubspot- prefix away from web chat widgets', () => {
    const body = {
      messageId: 'm1',
      conversationId: 'hubspot-1-2345',
      message: 'Hello',
      guest: { name: 'Sam' },
    };
    expect(webchatInboundSchema.safeParse(body).success).toBe(false);
    expect(
      webchatInboundSchema.safeParse({ ...body, conversationId: 'widget-12345' }).success,
    ).toBe(true);
  });

  it('defaults a new connection to tickets on and hand-off on, with inboxes always chosen (D-356)', () => {
    const base = { token: 'pat-eu1-0123456789abcdef', replyAs: 'A-12345' };
    const parsed = createHubspotConnectionSchema.parse({ ...base, inboxIds: ['7'] });
    expect(parsed).toMatchObject({
      name: 'HubSpot',
      inboxIds: ['7'],
      allInboxes: false,
      tickets: true,
      handoff: true,
    });
    // Choosing no inbox never means every inbox: it is refused.
    const none = createHubspotConnectionSchema.safeParse(base);
    expect(none.success).toBe(false);
    expect(none.error?.issues[0]?.path).toEqual(['inboxIds']);
    expect(createHubspotConnectionSchema.safeParse({ ...base, allInboxes: true }).success).toBe(
      true,
    );
    expect(
      createHubspotConnectionSchema.safeParse({ token: 'pat-eu1-0123456789', replyAs: '12345' })
        .success,
    ).toBe(false);
    expect(
      createHubspotConnectionSchema.safeParse({ token: 'pat eu1 with spaces', replyAs: 'A-1' })
        .success,
    ).toBe(false);
  });
});

describe('Teams webhook URLs (D-219)', () => {
  it('accepts Workflows and Office 365 webhook hosts over https', () => {
    for (const url of [
      'https://prod-12.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=x',
      'https://default1234.ab.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?sig=x',
      'https://contoso.webhook.office.com/webhookb2/abc',
    ]) {
      expect(parseTeamsWebhookUrl(url)?.protocol).toBe('https:');
    }
  });

  it('refuses other hosts, plain http, credentials, odd ports and look-alikes', () => {
    for (const url of [
      'http://prod-12.westeurope.logic.azure.com/workflows/abc',
      'https://example.com/logic.azure.com',
      'https://logic.azure.com.evil.example/workflows',
      'https://evil-logic.azure.com.example.org/',
      'https://user:pass@prod-1.logic.azure.com/workflows',
      'https://prod-1.logic.azure.com:8443/workflows',
      'https://.logic.azure.com/',
      'not a url',
    ]) {
      expect(parseTeamsWebhookUrl(url)).toBeNull();
    }
  });

  it('keeps the chosen notices in the console order and needs at least one', () => {
    const parsed = createTeamsTargetSchema.parse({
      name: 'Approvals',
      url: 'https://prod-1.uksouth.logic.azure.com/workflows/abc',
      kinds: ['run_failed', 'approval_needed'],
    });
    expect(parsed.kinds).toEqual(['approval_needed', 'run_failed']);
    expect(
      createTeamsTargetSchema.safeParse({
        name: 'Approvals',
        url: 'https://prod-1.uksouth.logic.azure.com/workflows/abc',
        kinds: [],
      }).success,
    ).toBe(false);
  });
});

describe('approval decided notices (D-219)', () => {
  it('has no bell recipients and names the decision, the flow and who decided', () => {
    const notice = {
      kind: 'approval_decided',
      approvalId: 'apr_01jexample0000000000000000',
      title: 'Early check-in for 412',
      flowName: 'Early check-in',
      decision: 'rejected',
      decidedBy: 'Alex Morgan',
      test: false,
    } as const;
    expect(notificationRecipientRoles(notice)).toEqual([]);
    expect(notificationContent(notice)).toMatchObject({
      title: 'Rejected: Early check-in for 412',
      body: 'Early check-in · by Alex Morgan',
      href: 'approvals?approval=apr_01jexample0000000000000000',
    });
    expect(notificationContent({ ...notice, decision: 'approved', decidedBy: null }).body).toBe(
      'Early check-in · by an API key',
    );
  });
});

describe('HubSpot channel accounts (D-237)', () => {
  const account = (over: Partial<HubspotChannelAccount>): HubspotChannelAccount => ({
    id: '56',
    channelId: '1002',
    kind: 'email',
    name: 'stay@weir.example',
    inboxId: '7',
    active: true,
    ...over,
  });
  const accounts = [
    account({}),
    account({ id: '57', channelId: '1009', kind: 'sms', name: 'Front desk SMS' }),
    account({ id: '58', channelId: '1009', kind: 'sms', name: 'Old SMS', active: false }),
    account({ id: '59', channelId: '1007', kind: 'whatsapp', name: 'WhatsApp', inboxId: '8' }),
    account({ id: '55', channelId: '1000', kind: 'chat', name: 'Chat' }),
  ];

  it('reads stored accounts leniently, dropping what it cannot read', () => {
    expect(readHubspotChannelAccounts([accounts[0], { id: 'x' }, null])).toEqual([accounts[0]]);
    expect(readHubspotChannelAccounts({})).toEqual([]);
  });

  it('sends on the active accounts of the answered inboxes', () => {
    expect(hubspotSendChannels(accounts, 'all')).toEqual(['whatsapp', 'sms', 'email']);
    // D-356: a connection that reads no inbox sends on nothing.
    expect(hubspotSendChannels(accounts, [])).toEqual([]);
    expect(hubspotSendChannels(accounts, ['7'])).toEqual(['sms', 'email']);
    expect(hubspotSendAccounts(accounts, ['7'], 'sms').map((a) => a.id)).toEqual(['57']);
    expect(hubspotSendAccounts(accounts, ['9'], 'email')).toEqual([]);
  });
});

describe('HubSpot inbox scope (D-356)', () => {
  it('reads every inbox only when chosen, and no inbox when none are chosen', () => {
    expect(hubspotInboxScope({ allInboxes: true, inboxIds: [] })).toBe('all');
    expect(hubspotInboxScope({ allInboxes: false, inboxIds: ['7'] })).toEqual(['7']);
    expect(hubspotReadsInbox('all', '9')).toBe(true);
    expect(hubspotReadsInbox(['7'], '7')).toBe(true);
    expect(hubspotReadsInbox(['7'], '9')).toBe(false);
    expect(hubspotReadsInbox(['7'], null)).toBe(false);
    expect(hubspotReadsInbox([], '7')).toBe(false);
    expect(hubspotReadsNoInbox([])).toBe(true);
    expect(hubspotReadsNoInbox('all')).toBe(false);
  });
});

describe('HubSpot webhooks (D-238)', () => {
  it('needs the app secret to look like one, and names the endpoint', () => {
    expect(hubspotAppSecretSchema.safeParse('f3a9d2c1-0b5e-4f7a-9c8d-1e2f3a4b5c6d').success).toBe(
      true,
    );
    expect(hubspotAppSecretSchema.safeParse('short').success).toBe(false);
    expect(hubspotAppSecretSchema.safeParse('has spaces in the secret value').success).toBe(false);
    expect(updateHubspotConnectionSchema.safeParse({ webhooks: true }).success).toBe(true);
    expect(hubspotWebhookPath('hsc_1')).toBe('/v1/hooks/hubspot/hsc_1');
  });
});

describe('guest message attachments (D-239)', () => {
  it('lists names and types only, with a type for a file that has none', () => {
    expect(
      guestAttachmentsOf({
        attachments: [
          { name: ' leak.jpg ', type: 'image/jpeg', size: 1, fileId: '9', url: 'https://x' },
          { name: 'notes.pdf' },
          { name: '' },
          'nonsense',
        ],
      }),
    ).toEqual([
      { name: 'leak.jpg', type: 'image/jpeg' },
      { name: 'notes.pdf', type: 'file' },
    ]);
    expect(guestAttachmentsOf({})).toEqual([]);
  });
});
