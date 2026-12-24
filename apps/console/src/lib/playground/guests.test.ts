import { describe, expect, it } from 'vitest';
import {
  activeGuest,
  CUSTOM_GUEST,
  DEFAULT_GUEST_CHOICE,
  guestLabel,
  PLAYGROUND_GUESTS,
  PLAYGROUND_SUGGESTIONS,
  parseGuestChoice,
} from './guests';

// Prototype agents-pages §2.3 and §7, D-124.

describe('Playground guests', () => {
  it('lists the ten Arvel guests and five suggestions, Amelia Hart first', () => {
    expect(PLAYGROUND_GUESTS).toHaveLength(10);
    expect(guestLabel(PLAYGROUND_GUESTS[0] ?? { name: '' })).toBe(
      'Amelia Hart · AA-24811 · Shoreditch 4.12',
    );
    expect(PLAYGROUND_SUGGESTIONS[0]).toBe('Can we check in early at 12:30?');
    expect(PLAYGROUND_SUGGESTIONS).toHaveLength(5);
  });

  it('reads stored choices and falls back to the first guest', () => {
    expect(parseGuestChoice(null)).toEqual(DEFAULT_GUEST_CHOICE);
    expect(parseGuestChoice('not json')).toEqual(DEFAULT_GUEST_CHOICE);
    expect(parseGuestChoice('{"selected":"AA-00000"}').selected).toBe('AA-24811');
    expect(
      parseGuestChoice(JSON.stringify({ selected: 'AA-24830', custom: { name: 'X' } })),
    ).toEqual({ selected: 'AA-24830', custom: { name: 'X', reservationId: '', unit: '' } });
  });

  it('sends as the chosen sample guest or the custom guest', () => {
    expect(activeGuest({ ...DEFAULT_GUEST_CHOICE, selected: 'AA-24847' })).toEqual({
      name: 'Sofia Russo',
      reservationId: 'AA-24847',
      unit: 'Old Street 6.01',
    });
    expect(
      activeGuest({
        selected: CUSTOM_GUEST,
        custom: { name: ' Sam Taylor ', reservationId: '', unit: 'Hoxton 9.99' },
      }),
    ).toEqual({ name: 'Sam Taylor', unit: 'Hoxton 9.99' });
    expect(activeGuest({ selected: CUSTOM_GUEST, custom: { name: '' } })).toEqual({
      name: 'Guest',
    });
  });
});
