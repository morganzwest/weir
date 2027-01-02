import { describe, expect, it } from 'vitest';
import { scrubLogMessage } from './auth';

describe('scrubLogMessage', () => {
  it('replaces every email address in a log line', () => {
    expect(scrubLogMessage('User sam@quayside.example not found')).toBe('User [email] not found');
    expect(scrubLogMessage('"a@b.com",<c.d+e@f.org> and a@b@c')).toBe(
      '"[email]",<[email]> and [email]@c',
    );
    expect(scrubLogMessage('No address here: @ a@ @b')).toBe('No address here: @ a@ @b');
  });

  it('stays quick on a long message without breaks', () => {
    const long = 'a'.repeat(100_000);
    const t0 = performance.now();
    expect(scrubLogMessage(`Invalid: ${long}`)).toBe(`Invalid: ${long}`);
    expect(scrubLogMessage(`Invalid: ${long}@b.com x`)).toBe('Invalid: [email] x');
    // A few milliseconds; the limit leaves room for a slow machine.
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
