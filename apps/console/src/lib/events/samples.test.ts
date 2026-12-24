import { describe, expect, it } from 'vitest';
import { defaultEventName, samplePayload, samplePayloadText } from './samples';

describe('send dialog samples (prototype main-pages.md §2)', () => {
  it('defaults to the first known name, else custom.event', () => {
    expect(defaultEventName(['guest.issue.report', 'a.b'])).toBe('guest.issue.report');
    expect(defaultEventName([])).toBe('custom.event');
  });

  it('has the prototype samples for the sample guest', () => {
    expect(samplePayload('guest.checkin.early_request')).toEqual({
      reservationId: 'AA-24811',
      guestName: 'Amelia Hart',
      requestedTime: '12:30',
      reason: 'Arriving on an early train',
      conversationId: 'conv_console_1',
    });
    expect(samplePayload('billing.refund.request')).toMatchObject({ amount: 160, currency: 'GBP' });
    expect(samplePayload('guest.message.received')).toMatchObject({
      message: 'Hi, can we check in early at 12:30?',
    });
  });

  it('dates the booking sample seven days ahead', () => {
    expect(samplePayload('pms.booking.created', new Date('2026-12-05T10:00:00Z'))).toMatchObject({
      reservationId: 'AA-25901',
      arrival: '12 Dec 2026',
      nights: 4,
    });
  });

  it('falls back to { example: true } and pretty prints', () => {
    expect(samplePayloadText('custom.event')).toBe('{\n  "example": true\n}');
  });
});
