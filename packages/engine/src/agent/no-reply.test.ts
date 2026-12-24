// D-325: by email, an agent may decide the newest email needs no answer; nothing is sent.

import { isNoReply, NO_REPLY_MARK } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { messagingLines, NO_REPLY_LINE } from './guest-channel';
import { withoutNoReply } from './turn';

describe('no reply needed (D-325)', () => {
  it('recognises the mark with stray case, spaces or a full stop, and nothing else', () => {
    expect(isNoReply(NO_REPLY_MARK)).toBe(true);
    expect(isNoReply('  [No Reply]. ')).toBe(true);
    expect(isNoReply('[no reply] Thanks!')).toBe(false);
    expect(isNoReply('Thanks, [no reply]')).toBe(false);
    expect(isNoReply(null)).toBe(false);
  });

  it('offers the mark by email only', () => {
    expect(messagingLines({ channel: 'email', email: 'a@b.test' })).toContain(NO_REPLY_LINE);
    expect(messagingLines({ channel: 'email' })).toEqual([NO_REPLY_LINE]);
    expect(messagingLines({ channel: 'webchat' })).not.toContain(NO_REPLY_LINE);
    expect(messagingLines({ channel: 'whatsapp' })).not.toContain(NO_REPLY_LINE);
  });

  it('turns an answer that is the mark into a skipped turn with no reply', () => {
    const base = { retrieved: [], piiMasked: 0, agentVersion: 3 };
    expect(withoutNoReply({ ...base, action: 'answered', reply: '[no reply]' })).toMatchObject({
      action: 'skipped',
      reply: null,
      reason: 'The email needed no reply, so nothing was sent.',
    });
    const looked = withoutNoReply({ ...base, action: 'called_contract', reply: '[no reply]' });
    expect(looked).toMatchObject({ action: 'called_contract', reply: null });
    const answer = { ...base, action: 'answered' as const, reply: 'Hello' };
    expect(withoutNoReply(answer)).toBe(answer);
  });
});
