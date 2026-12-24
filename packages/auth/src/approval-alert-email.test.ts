import { describe, expect, it } from 'vitest';
import { approvalAlertEmail } from './email';

describe('approval alert email (D-281)', () => {
  const input = {
    to: 'sam@example.test',
    name: 'Sam',
    heading: 'Approval needed',
    lead: 'An approval you can decide is waiting.',
    title: 'Refund <b>£40</b> for Ana',
    flowName: 'Refunds',
    sla: '4 hours, due 14:00 on 8 Dec 2026 (Europe/London)',
    url: 'https://app.example.com/acme/ws_01/approvals?approval=apr_01',
  };

  it('says the title, the flow, the SLA and links to the approval, nothing more', () => {
    const message = approvalAlertEmail(input);
    expect(message.subject).toBe('Approval needed · Refunds');
    expect(message.text).toContain('Approval: Refund <b>£40</b> for Ana');
    expect(message.text).toContain('Flow: Refunds');
    expect(message.text).toContain('SLA: 4 hours, due 14:00 on 8 Dec 2026 (Europe/London)');
    expect(message.text).toContain(`\n${input.url}\n`);
    expect(message.html).toContain('>Open in Weir</a>');
    // Escaped in HTML: a title rendered from event data cannot inject markup.
    expect(message.html).toContain('Refund &lt;b&gt;£40&lt;/b&gt; for Ana');
    expect(message.html).not.toContain('<b>£40');
  });

  it('says where to look when there is no console address', () => {
    const message = approvalAlertEmail({ ...input, url: null });
    expect(message.text).toContain('Open the approvals inbox in Weir to decide.');
    expect(message.html).not.toContain('Open in Weir</a>');
  });
});
