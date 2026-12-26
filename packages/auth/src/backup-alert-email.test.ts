import { describe, expect, it } from 'vitest';
import { backupAlertEmail } from './email';

describe('backup alert email (ADR 0006)', () => {
  it('says what is wrong and ends with the command to run, escaped in HTML', () => {
    const message = backupAlertEmail({
      to: 'sam@example.test',
      subject: 'Weir backups are not working',
      paragraphs: ['It failed: <b>no space</b>.', 'Run this on the server:'],
      command: 'sudo weirctl doctor',
    });
    expect(message.to).toBe('sam@example.test');
    expect(message.subject).toBe('Weir backups are not working');
    expect(message.text).toContain('Run this on the server:\n\nsudo weirctl doctor\n');
    expect(message.html).toMatch(/<code [^>]*>sudo weirctl doctor<\/code>/);
    expect(message.html).toContain('It failed: &lt;b&gt;no space&lt;/b&gt;.');
  });

  it('has no command when backups work again', () => {
    const message = backupAlertEmail({
      to: 'sam@example.test',
      subject: 'Weir backups are working again',
      paragraphs: ['They work again.'],
      command: null,
    });
    expect(message.html).not.toContain('<code');
  });
});
