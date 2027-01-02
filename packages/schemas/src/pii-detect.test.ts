import { describe, expect, it } from 'vitest';
import { CLEAN_GUEST_MESSAGES, PII_GUEST_MESSAGES } from './fixtures/guest-messages';
import { detectPii, ibanValid, luhnValid } from './pii-detect';

const kinds = (text: string) => detectPii(text).map((f) => [f.kind, f.value]);

describe('free-text personal data detector (D-268)', () => {
  it('finds no personal data in realistic guest messages that carry none', () => {
    const falsePositives = CLEAN_GUEST_MESSAGES.flatMap((text) =>
      detectPii(text).map((f) => `${f.kind}: ${f.value} in "${text}"`),
    );
    // The measured rate on the fixture: zero false positives across every clean message.
    expect(falsePositives).toEqual([]);
    expect(CLEAN_GUEST_MESSAGES.length).toBeGreaterThanOrEqual(60);
  });

  it('finds every expected name, address, date of birth, ID, card and IBAN', () => {
    const missed: string[] = [];
    for (const example of PII_GUEST_MESSAGES) {
      const found = detectPii(example.text);
      for (const want of example.expect) {
        if (!found.some((f) => f.kind === want.kind && f.value === want.value)) {
          missed.push(`${want.kind}: ${want.value} in "${example.text}"`);
        }
      }
    }
    expect(missed).toEqual([]);
  });

  it('keeps latency low: the whole fixture in a few milliseconds', () => {
    const texts = [...CLEAN_GUEST_MESSAGES, ...PII_GUEST_MESSAGES.map((e) => e.text)];
    detectPii(texts.join('\n')); // warm up the patterns
    const rounds = 20;
    const started = performance.now();
    for (let i = 0; i < rounds; i += 1) for (const text of texts) detectPii(text);
    const perMessageMs = (performance.now() - started) / (rounds * texts.length);
    expect(perMessageMs).toBeLessThan(1);
    // A long tool result stays linear.
    const long = `${'Room 12 is free on 10 December. '.repeat(500)}Sarah Hart`;
    const t0 = performance.now();
    expect(kinds(long)).toEqual([['person', 'Sarah Hart']]);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('stays quick on long text without breaks', () => {
    const size = 100_000;
    const texts = [
      'a'.repeat(size),
      '%'.repeat(size),
      '1'.repeat(size),
      `a${'-'.repeat(size)}b`,
      `${'a'.repeat(size)}@${'b.'.repeat(size / 2)}`,
      'E1 8EP '.repeat(size / 10),
    ];
    for (const text of texts) {
      const t0 = performance.now();
      const found = kinds(`${text} Sarah Hart`);
      // A few milliseconds; the limit leaves room for a slow machine.
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(found.at(-1)).toEqual(['person', 'Sarah Hart']);
    }
  });

  it('validates numbers: Luhn for cards, mod 97 for IBANs', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(ibanValid('GB82WEST12345698765432')).toBe(true);
    expect(ibanValid('GB82WEST12345698765433')).toBe(false);
    expect(ibanValid('XX82WEST12345698765432')).toBe(false);
    // Long digit runs that fail the checks are left alone.
    expect(kinds('Order 4111 1111 1111 1112 and GB82 WEST 1234 5698 7654 33')).toEqual([]);
    // Timestamps and references do not start like a card.
    expect(kinds('Event at 1796764263733, ref 0045 1234 5678 9012')).toEqual([]);
  });

  it('tells given names from places and everyday words', () => {
    expect(kinds('Take the Elizabeth line to Charlotte Street, then walk past St John')).toEqual(
      [],
    );
    expect(kinds('Will you be there in May? Grace said Victoria Station is closed.')).toEqual([]);
    expect(kinds('Hi Sarah, thanks! Tell Tom Hart I said hello.')).toEqual([
      ['person', 'Sarah'],
      ['person', 'Tom Hart'],
    ]);
    expect(kinds("Ask Sarah--- or Tom'-' today")).toEqual([
      ['person', 'Sarah'],
      ['person', 'Tom'],
    ]);
    expect(kinds('My name is Will Turner')).toEqual([['person', 'Will Turner']]);
    expect(kinds('Mr. Okafor and Ms Ng arrive at 3pm')).toEqual([
      ['person', 'Okafor'],
      ['person', 'Ng'],
    ]);
    expect(kinds('Thanks,\nJordan')).toEqual([['person', 'Jordan']]);
    expect(kinds('Thanks, Jordan will call you back')).toEqual([]);
  });

  it('finds birth dates by context or age only, never stay dates', () => {
    expect(kinds('Arriving 14/12/2026, leaving 2026-12-18')).toEqual([]);
    expect(kinds('D.O.B. 3.4.87')).toEqual([['dateOfBirth', '3.4.87']]);
    expect(kinds('Guest born 1 Jan 1999 needs a cot?')).toEqual([['dateOfBirth', '1 Jan 1999']]);
  });

  it('does not search inside emails, links or placeholders', () => {
    expect(kinds('Write to Sarah.Jones@example.com or see https://example.com/Sarah')).toEqual([]);
    // Emails that touch, and an email at the end of a long run of characters.
    expect(kinds('sam@example.com_Sarah@example.com-Tom@example.org, Sarah')).toEqual([
      ['person', 'Sarah'],
    ]);
    expect(kinds(`${'x.'.repeat(500)}Sarah@example.com and Tom`)).toEqual([['person', 'Tom']]);
    expect(kinds('[guestName.first] is in [person#2] at [address]')).toEqual([]);
  });

  it('prefers the validated kind where findings overlap', () => {
    expect(kinds('Driving licence MORGA753116SM9IJ')).toEqual([['idNumber', 'MORGA753116SM9IJ']]);
    expect(kinds('Booking reference id no. 12345678 for room 4')).toEqual([]);
  });
});
