// Sample payloads for the send dialog's "Insert sample" (prototype main-pages.md §2): the first
// sample guest (Amelia Hart, AA-24811, Shoreditch 4.12) for the prototype's event names, and
// `{ "example": true }` for any other name.

const GUEST = { name: 'Amelia Hart', reservationId: 'AA-24811', unit: 'Shoreditch 4.12' };
const CONVERSATION = 'conv_console_1';
const DAY_MS = 86_400_000;

const arrivalDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Default event name for the dialog: the first known name, else `custom.event`. */
export function defaultEventName(knownNames: readonly string[]): string {
  return knownNames[0] ?? 'custom.event';
}

export function samplePayload(name: string, now: Date = new Date()): Record<string, unknown> {
  switch (name) {
    case 'guest.checkin.early_request':
      return {
        reservationId: GUEST.reservationId,
        guestName: GUEST.name,
        requestedTime: '12:30',
        reason: 'Arriving on an early train',
        conversationId: CONVERSATION,
      };
    case 'guest.issue.report':
      return {
        reservationId: GUEST.reservationId,
        unit: GUEST.unit,
        category: 'heating',
        description: 'Radiator in the lounge is cold',
        conversationId: CONVERSATION,
      };
    case 'billing.refund.request':
      return {
        reservationId: GUEST.reservationId,
        amount: 160,
        currency: 'GBP',
        reason: 'Left one night early',
        conversationId: CONVERSATION,
      };
    case 'guest.message.received':
      return {
        conversationId: CONVERSATION,
        channel: 'Web chat',
        guestName: GUEST.name,
        reservationId: GUEST.reservationId,
        unit: GUEST.unit,
        message: 'Hi, can we check in early at 12:30?',
      };
    case 'pms.booking.created':
      return {
        reservationId: 'AA-25901',
        guestName: GUEST.name,
        unit: GUEST.unit,
        arrival: arrivalDate.format(new Date(now.getTime() + 7 * DAY_MS)),
        nights: 4,
        channel: 'Direct',
      };
    default:
      return { example: true };
  }
}

/** The sample as the dialog shows it: pretty JSON, two-space indent. */
export function samplePayloadText(name: string, now?: Date): string {
  return JSON.stringify(samplePayload(name, now), null, 2);
}
