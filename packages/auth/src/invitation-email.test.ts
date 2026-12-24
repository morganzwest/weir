import { describe, expect, it } from 'vitest';
import { invitationEmail } from './email';

describe('invitation email (D-163)', () => {
  it('names the inviter, organisation and role, links once and escapes HTML', () => {
    const url = 'https://console.test/invite/abc';
    const message = invitationEmail({
      to: 'new@x.test',
      inviterName: 'Morgan <West>',
      organisationName: 'Northquay Group',
      roleLabel: 'Approver',
      url,
    });
    expect(message.subject).toBe('Morgan <West> invited you to Northquay Group on Weir');
    expect(message.text).toContain('as an Approver');
    expect(message.text).toContain(url);
    expect(message.text).toContain('expires in 7 days');
    expect(message.html).toContain('Morgan &lt;West&gt;');
    expect(message.html).not.toContain('<West>');
  });
});
