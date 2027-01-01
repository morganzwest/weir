import { describe, expect, it } from 'vitest';
import { cutText } from './stored-text';

describe('cutText (ADR 0008)', () => {
  it('keeps text within the limit, and cuts longer text to it', () => {
    expect(cutText('Hoxton 😀', 9)).toBe('Hoxton 😀');
    expect(cutText('Hoxton', 3)).toBe('Hox');
    expect(cutText('Hoxton', 0)).toBe('');
  });

  it('never cuts an emoji in two', () => {
    expect(cutText('ab😀c', 2)).toBe('ab');
    expect(cutText('ab😀c', 3)).toBe('ab');
    expect(cutText('ab😀c', 4)).toBe('ab😀');
  });

  it('leaves nothing that PostgreSQL refuses', () => {
    expect(cutText('a\u0000b', 10)).toBe('ab');
    expect(cutText('a\ud83db\ude00', 10)).toBe('a\ufffdb\ufffd');
  });
});
