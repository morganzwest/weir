import { describe, expect, it } from 'vitest';
import {
  composeEmailMessage,
  EARLIER_EMAIL_HEADING,
  GUEST_QUERY_MAX_CHARS,
  guestKnowledgeQuery,
  guestSubjectOf,
  HISTORY_QUOTE_CHARS,
  historyText,
  newestEmailPart,
  splitEmailReply,
  stripEmailBanners,
} from './guest-email';

const BANNER =
  "You don't often get email from sam@example.com. Learn why this is important<https://aka.ms/LearnAboutSenderIdentification>";

const ORIGINAL = [
  BANNER,
  'Hi, please see below, can we check in at 1pm?',
  '',
  'Sam',
  '',
  '________________________________',
  'From: Arvel Stays <bookings@arvel.example>',
  'Sent: 8 December 2026 10:00',
  'To: Sam <sam@example.com>',
  'Subject: Check in details - Booking B7K2M4P9-001',
  '',
  'Your booking B7K2M4P9-001 at Quay House, flat 4, 12 to 14 December.',
].join('\r\n');

describe('guest email text (D-321)', () => {
  it('removes Outlook banners, straight or curly apostrophe', () => {
    expect(stripEmailBanners(`${BANNER}\nHello`)).toBe('Hello');
    expect(stripEmailBanners('You don’t often get email from x. Learn why\nHi')).toBe('Hi');
    expect(stripEmailBanners('Hello\nthere')).toBe('Hello\nthere');
  });

  it('splits the newest reply from quoted or forwarded history', () => {
    expect(splitEmailReply('Thanks!\n\nOn Mon 8 Dec, Arvel wrote:\n> Your code is 1234')).toEqual({
      newest: 'Thanks!',
      earlier: 'On Mon 8 Dec, Arvel wrote:\n> Your code is 1234',
    });
    expect(splitEmailReply('See below\n---------- Forwarded message ---------\nFrom: A')).toEqual({
      newest: 'See below',
      earlier: '---------- Forwarded message ---------\nFrom: A',
    });
    expect(splitEmailReply('Hi\nFrom: Arvel\nSent: today\nSubject: x').earlier).toBe(
      'From: Arvel\nSent: today\nSubject: x',
    );
    // A "From:" line that is not a header block stays in the reply.
    expect(splitEmailReply('From: the airport we will be late').earlier).toBeNull();
    expect(splitEmailReply('Just a message')).toEqual({ newest: 'Just a message', earlier: null });
  });

  it('puts the newest reply first and the quoted email after a heading', () => {
    const text = composeEmailMessage(
      'Hi, please see below, can we check in at 1pm?\n\nSam',
      ORIGINAL,
      4000,
    );
    expect(text.startsWith('Hi, please see below, can we check in at 1pm?\n\nSam\n\n')).toBe(true);
    expect(text).toContain(`${EARLIER_EMAIL_HEADING}\n________________________________\nFrom:`);
    expect(text).toContain('Booking B7K2M4P9-001');
    expect(text).not.toContain("don't often get email");
    expect(text).not.toContain('\r');
  });

  it('finds the newest reply itself when the cut text does not match', () => {
    const text = composeEmailMessage(null, ORIGINAL, 4000);
    expect(text.split(`\n\n${EARLIER_EMAIL_HEADING}\n`)[0]).toBe(
      'Hi, please see below, can we check in at 1pm?\n\nSam',
    );
    const other = composeEmailMessage('Something HubSpot cut differently', ORIGINAL, 4000);
    expect(other.startsWith('Something HubSpot cut differently\n\nEarlier')).toBe(true);
  });

  it('keeps the newest reply whole and cuts the earlier email to fit', () => {
    const long = `Newest words\n\nOn Monday, Arvel wrote:\n${'> quoted line\n'.repeat(400)}`;
    const text = composeEmailMessage('Newest words', long, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.startsWith('Newest words\n\nEarlier in this email thread:\nOn Monday')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
    // No room for the earlier email: the newest reply alone, cut.
    expect(composeEmailMessage('x'.repeat(600), `${'x'.repeat(600)}\n> old`, 500)).toHaveLength(
      500,
    );
    // Nothing earlier: just the reply.
    expect(composeEmailMessage('Only this', 'Only this', 4000)).toBe('Only this');
  });

  it('reads the newest part of a message for retrieval', () => {
    expect(newestEmailPart(`New\n\n${EARLIER_EMAIL_HEADING}\nOld`)).toBe('New');
    expect(newestEmailPart(`${BANNER}\nNew\n> Old`)).toBe('New');
    expect(newestEmailPart(`${EARLIER_EMAIL_HEADING}\nOnly old`)).toBe('Only old');
  });

  it('validates the subject of a guest message', () => {
    expect(guestSubjectOf({ subject: '  Fw: Booking B7K2M4P9-001 ' })).toBe(
      'Fw: Booking B7K2M4P9-001',
    );
    expect(guestSubjectOf({ subject: '   ' })).toBeNull();
    expect(guestSubjectOf({ subject: 42 })).toBeNull();
    expect(guestSubjectOf({ subject: 'x'.repeat(300) })).toHaveLength(200);
    expect(guestSubjectOf({})).toBeNull();
  });

  it('builds the knowledge query from the subject and the newest part of the message', () => {
    const message = composeEmailMessage(null, ORIGINAL, 4000);
    expect(
      guestKnowledgeQuery({ subject: 'Fw: RE: Check in details - Booking B7K2M4P9-001' }, message),
    ).toBe(
      'Check in details - Booking B7K2M4P9-001\nHi, please see below, can we check in at 1pm?\n\nSam',
    );
    expect(guestKnowledgeQuery({}, 'Is there parking?')).toBe('Is there parking?');
    expect(guestKnowledgeQuery({ subject: 'Parking' }, null)).toBe('Parking');
    expect(guestKnowledgeQuery({}, null)).toBe('');
    expect(guestKnowledgeQuery({}, 'y'.repeat(5000))).toHaveLength(GUEST_QUERY_MAX_CHARS);
  });
});

describe('historyText (D-325)', () => {
  it('keeps the newest reply and only the start of the email it quotes', () => {
    const quoted = `On Tue, 10 Nov 2026 at 10:03, Arvel <team@example.com> wrote:\n> ${'Earlier words. '.repeat(200)}`;
    const text = historyText(`Thanks, the heating works now.\n\n${quoted}`);
    expect(text.startsWith('Thanks, the heating works now.')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(
      'Thanks, the heating works now.'.length + 2 + HISTORY_QUOTE_CHARS,
    );
  });
  it('leaves a message with nothing quoted unchanged', () => {
    expect(historyText('Is parking available?')).toBe('Is parking available?');
  });
});
