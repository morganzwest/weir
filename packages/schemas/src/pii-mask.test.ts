import { describe, expect, it } from 'vitest';
import { createPiiMasker } from './pii-mask';

const FIELDS = ['name', 'guestName', 'email', 'phone'];
const DATA = {
  conversationId: 'conv-7',
  guestName: 'Maya Lindqvist',
  reservationId: 'AA-26001',
  contact: { email: 'maya@example.com', phone: '+44 7700 900123' },
  message: 'Can I check in at 11?',
};

describe('PII masker (FR-45, D-123)', () => {
  it('masks listed field values, their name parts, emails and phones, and counts them', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: DATA });
    const text =
      'Hi, this is maya lindqvist. Maya here again: write to maya@example.com or call +44 7700 900123. Mayan ruins are fine.';
    const masked = masker.mask(text);
    expect(masked).toBe(
      'Hi, this is [guestName]. [guestName.first] here again: write to [email] or call [phone]. Mayan ruins are fine.',
    );
    expect(masked).not.toMatch(/\bmaya\b|lindqvist|7700|example/i);
    expect(masker.maskedCount).toBe(4);
    expect(masker.unmask(masked)).toBe(
      'Hi, this is Maya Lindqvist. Maya here again: write to maya@example.com or call +44 7700 900123. Mayan ruins are fine.',
    );
  });

  it('lists the placeholders of a masked full name and its parts, so the model can use them', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: DATA });
    expect(masker.names).toEqual([
      { full: '[guestName]', first: '[guestName.first]', last: '[guestName.last]' },
    ]);
    expect(masker.unmask('[guestName.first] / [guestName.last]')).toBe('Maya / Lindqvist');
    const single = createPiiMasker({ enabled: true, fields: FIELDS, data: { guestName: 'Maya' } });
    expect(single.names).toEqual([]);
    expect(createPiiMasker({ enabled: false, fields: FIELDS, data: DATA }).names).toEqual([]);
  });

  it('leaves booking references visible but still masks phone numbers', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: {} });
    // The thread that led to this: the reference on its own line, then after a label.
    expect(masker.mask('There was no heating.\n\n20270115-00042\nNumber 21')).toBe(
      'There was no heating.\n\n20270115-00042\nNumber 21',
    );
    expect(masker.mask('Booking ref: 20270115-00042')).toBe('Booking ref: 20270115-00042');
    expect(masker.mask('Reservation #2207 114 993')).toBe('Reservation #2207 114 993');
    expect(masker.mask('Confirmation number 4471-0093-12')).toBe(
      'Confirmation number 4471-0093-12',
    );
    // Phones, including after the word "number", are still masked.
    expect(masker.mask('My number is 07700 900123')).toBe('My number is [phone]');
    const fresh = () => createPiiMasker({ enabled: true, fields: FIELDS, data: {} });
    expect(fresh().mask('Call +44 20 7946 0958 or 020-7946-0958')).toBe(
      'Call [phone] or [phone#2]',
    );
    // Eight digits that are not a date stay a phone.
    expect(fresh().mask('Ring 20261399-0015')).toBe('Ring [phone]');
  });

  it('masks emails and phones by pattern even when the event data does not hold them', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: {} });
    const masked = masker.mask('Mail sam@quayside.example or ring 020 7946 0958, room 12.');
    expect(masked).toBe('Mail [email] or ring [phone], room 12.');
    expect(masker.unmask(`Sure, I will email ${'[email]'}`)).toBe(
      'Sure, I will email sam@quayside.example',
    );
  });

  it('masks emails wherever they stand in a run of characters', () => {
    const mask = (text: string) =>
      createPiiMasker({ enabled: true, fields: FIELDS, data: {} }).mask(text);
    const run = 'x%-'.repeat(300);
    expect(mask(`${run}sam@quayside.example ${run}`)).toBe(`[email] ${run}`);
    expect(mask(`${run} åsa.o+x@quay-side.example.`)).toBe(`${run} [email].`);
    // Emails that touch are masked one by one.
    expect(mask('a@b.com_x@c.de-y@d.org')).toBe('[email][email#2][email#3]');
    expect(mask('a@@b.com, a@b, a@1.1, @c.com')).toBe('a@@b.com, a@b, a@1.1, @c.com');
  });

  it('stays quick on long text, and with known values longer than the text', () => {
    const size = 100_000;
    const emails = Array.from({ length: size / 10 }, (_, i) => `g${i}@b.co`).join(' ');
    const texts = ['a'.repeat(size), '%'.repeat(size), '1'.repeat(size), emails];
    for (const text of texts) {
      const masker = createPiiMasker({
        enabled: true,
        fields: FIELDS,
        data: { guestName: 'Ab '.repeat(size), message: text },
        detect: true,
      });
      const t0 = performance.now();
      const masked = masker.mask(`${text} sam@quayside.example`);
      // A few milliseconds; the limit leaves room for a slow machine.
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(masked).toMatch(/ \[email(?:#\d+)?\]$/);
      expect(masked).not.toContain('@');
    }
  });

  it('unmasks every string in tool arguments', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: DATA });
    masker.mask('Maya Lindqvist');
    expect(
      masker.unmaskValue({
        guestName: '[guestName]',
        notes: ['for [guestName.first]', 3],
        nested: { ok: true },
      }),
    ).toEqual({
      guestName: 'Maya Lindqvist',
      notes: ['for Maya', 3],
      nested: { ok: true },
    });
  });

  it('changes nothing when the policy turns masking off', () => {
    const masker = createPiiMasker({ enabled: false, fields: FIELDS, data: DATA });
    const text = 'Maya Lindqvist, maya@example.com';
    expect(masker.mask(text)).toBe(text);
    expect(masker.maskedCount).toBe(0);
  });

  it('also masks what the free-text detector finds when piiDetect is on (D-268)', () => {
    const data = {
      conversationId: 'conv-9',
      message: 'Hi, my name is Sarah Okonkwo. Please refund GB82 WEST 1234 5698 7654 32.',
    };
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data, detect: true });
    // A chunk masked before the message already knows the guest's name from the event data.
    expect(masker.mask('Okonkwo family rooms have a cot.')).toBe(
      '[person.last] family rooms have a cot.',
    );
    expect(masker.mask(data.message)).toBe('Hi, my name is [person]. Please refund [iban].');
    // A tool result: a card and an address it returned, and the guest's first name.
    const tool = masker.mask(
      '{"lead":"Sarah","card":"4111 1111 1111 1111","home":"27 Leman Street, London E1 8EP"}',
    );
    expect(tool).toBe(
      '{"lead":"[person.first]","card":"[card]","home":"[address], London [postcode]"}',
    );
    expect(masker.maskedCount).toBe(7);
    expect(masker.unmask('Refunded to [iban] for [person.first], posted to [address].')).toBe(
      'Refunded to GB82 WEST 1234 5698 7654 32 for Sarah, posted to 27 Leman Street.',
    );
    expect(masker.unmaskValue({ card: '[card]' })).toEqual({ card: '4111 1111 1111 1111' });
  });

  it('never masks an everyday word everywhere because it was a name once', () => {
    const masker = createPiiMasker({
      enabled: true,
      fields: [],
      data: { message: 'My name is Will.' },
      detect: true,
    });
    expect(masker.mask('My name is Will.')).toBe('My name is [person].');
    expect(masker.mask('Will the room be ready? I will wait.')).toBe(
      'Will the room be ready? I will wait.',
    );
  });

  it('detects nothing unless both redactPii and piiDetect are on', () => {
    const text = 'Card 4111 1111 1111 1111 for Sarah Okonkwo';
    expect(createPiiMasker({ enabled: false, fields: [], data: {}, detect: true }).mask(text)).toBe(
      text,
    );
    expect(createPiiMasker({ enabled: true, fields: [], data: {} }).mask(text)).toBe(text);
  });

  it('still masks emails and phones once detected names reach the placeholder cap (D-268)', () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    // 676 different surnames: each name takes [person#n] and [person.last#n], over 1,000 in all.
    const names = [...letters]
      .flatMap((a) => [...letters].map((b) => `Sarah Q${a}${b}`))
      .join(', ');
    const masker = createPiiMasker({
      enabled: true,
      fields: FIELDS,
      data: { message: names },
      detect: true,
    });
    expect(masker.mask('Write to sam@quayside.example or call +44 7700 900456.')).toBe(
      'Write to [email] or call [phone].',
    );
    // About 2 s alone (676 names); several times that when CI runs every package's tests at once.
  }, 30_000);

  it('gives a pattern match its own placeholder beside a listed field of that name', () => {
    const masker = createPiiMasker({ enabled: true, fields: FIELDS, data: DATA });
    expect(masker.mask('maya@example.com and sam@quayside.example')).toBe('[email] and [email#2]');
    expect(masker.unmask('[email] and [email#2]')).toBe(
      'maya@example.com and sam@quayside.example',
    );
  });

  it('ignores fields that are not listed and values too short to mask', () => {
    const masker = createPiiMasker({
      enabled: true,
      fields: ['guestName'],
      data: { guestName: 'J', reservationId: 'AA-26001' },
    });
    expect(masker.mask('J booked AA-26001')).toBe('J booked AA-26001');
  });
});
