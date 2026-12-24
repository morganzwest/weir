import { describe, expect, it } from 'vitest';
import {
  existingAccountEmail,
  passwordChangedEmail,
  resetPasswordEmail,
  verificationEmail,
} from './email';

describe('email templates (D-67)', () => {
  it('puts the same link in the text and HTML parts', () => {
    const url = 'https://app.example.com/verify-email?token=abc.def';
    const message = verificationEmail({ to: 'a@x.test', name: 'Morgan', url });
    expect(message.subject).toBe('Confirm your email for Weir');
    expect(message.text).toContain(`\n${url}\n`);
    // A button-style call to action, then the raw URL, wrapped so it fits a phone.
    expect(message.html).toContain(`<a href="${url}" style="display:inline-block`);
    expect(message.html).toContain('>Verify email</a>');
    expect(message.html).toContain(`style="color:#545A68">${url}</a>`);
    expect(message.html).toContain('word-break:break-all;overflow-wrap:anywhere');
    expect(message.html).toContain(
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
    );
    expect(message.text).toContain('expires in 24 hours');
  });

  it('escapes names and links in HTML', () => {
    const message = resetPasswordEmail({
      to: 'a@x.test',
      name: '<script>alert(1)</script>',
      url: 'https://app.example.com/reset-password?token=a&b="c"',
    });
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;script&gt;');
    expect(message.html).toContain('token=a&amp;b=&quot;c&quot;');
    expect(message.text).toContain('expires in 30 minutes and works once');
  });

  it('has no tracking pixels or images', () => {
    const messages = [
      verificationEmail({ to: 'a@x.test', name: 'A', url: 'https://x.test/v' }),
      resetPasswordEmail({ to: 'a@x.test', name: 'A', url: 'https://x.test/r' }),
      passwordChangedEmail({ to: 'a@x.test', name: 'A', forgotUrl: 'https://x.test/f' }),
      existingAccountEmail({
        to: 'a@x.test',
        name: 'A',
        signInUrl: 'https://x.test/s',
        forgotUrl: 'https://x.test/f',
      }),
    ];
    for (const message of messages) {
      expect(message.html).not.toMatch(/<img/i);
      expect(message.html).toContain('lang="en-GB"');
      expect(message.text).not.toContain('—');
      // Every link is a labelled button under the Weir wordmark.
      expect(message.html).toMatch(/style="display:inline-block[^"]*">[A-Z][a-z ]+<\/a>/);
      expect(message.html).not.toContain('>Open link<');
      expect(message.html).toContain('role="img" aria-label="Weir"');
      expect(message.html).toContain('background:#16181D;color:#C6F432');
      expect(message.html).toContain('<a href="https://weir.morganwest.me"');
      // The plain-text part ends with the same sign-off and the website.
      expect(message.text.endsWith('\n\nWeir\nhttps://weir.morganwest.me\n')).toBe(true);
    }
  });
});
