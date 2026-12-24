import { agentTestCaseInputSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  emptyTestForm,
  parseArgumentLines,
  testFormErrors,
  testFormFromCase,
  testFormToInput,
} from './test-form';

// D-287: the test case dialog edits a test as lines and seconds, and saves the service's input.

describe('test case form', () => {
  it('turns lines, seconds and JSON into the service input', () => {
    const result = testFormToInput({
      ...emptyTestForm(),
      name: 'Early check-in request',
      message: 'Could I check in at 11:00?',
      channel: 'email',
      subject: 'Arrival',
      guestName: 'Amelia Hart',
      history: [
        { from: 'guest', text: ' Hello ' },
        { from: 'agent', text: '   ' },
      ],
      eventData: '{"nights": 2}',
      action: 'contract',
      contract: 'guest.checkin.early_request',
      includes: '11:00\n\n team ',
      excludes: 'guaranteed',
      arguments: 'requestedTime = 11:00\nguest.name=Amelia Hart\nconversationId',
      maxLatencySeconds: '7,5',
      judge: 'Thanks the guest',
    });
    expect(result).toEqual({
      ok: true,
      input: {
        name: 'Early check-in request',
        message: 'Could I check in at 11:00?',
        channel: 'email',
        subject: 'Arrival',
        guest: { name: 'Amelia Hart' },
        eventData: { nights: 2 },
        history: [{ from: 'guest', text: 'Hello' }],
        allowReadOnlyTools: false,
        expect: {
          action: 'contract',
          contract: 'guest.checkin.early_request',
          replyIncludes: ['11:00', 'team'],
          replyExcludes: ['guaranteed'],
          arguments: [
            { field: 'requestedTime', value: '11:00' },
            { field: 'guest.name', value: 'Amelia Hart' },
            { field: 'conversationId', value: '' },
          ],
          maxLatencyMs: 7_500,
          judge: 'Thanks the guest',
        },
      },
    });
  });

  it('reads a saved test back into the same values', () => {
    const values = {
      ...emptyTestForm(),
      name: 'Early check-in request',
      message: 'Could I check in at 11:00?',
      reservationId: 'AA-24811',
      eventData: '{\n  "nights": 2\n}',
      action: 'contract' as const,
      contract: 'guest.checkin.early_request',
      includes: '11:00',
      arguments: 'requestedTime = 11:00\nconversationId',
      maxLatencySeconds: '7.5',
    };
    const result = testFormToInput(values);
    if (!result.ok) throw new Error('expected a valid form');
    expect(testFormFromCase(agentTestCaseInputSchema.parse(result.input))).toEqual(values);
  });

  it('gives field errors in the form’s terms', () => {
    const result = testFormToInput({
      ...emptyTestForm(),
      name: 'ab',
      eventData: '[1]',
      action: 'contract',
      maxLatencySeconds: 'soon',
      includes: 'x'.repeat(201),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual([
      'contract',
      'eventData',
      'includes',
      'maxLatencySeconds',
      'message',
      'name',
    ]);
    expect(result.errors.contract).toBe('Choose the contract the agent should call.');
  });

  it('saves the pretend time to the minute, and reads it back (D-316)', () => {
    const base = { ...emptyTestForm(), name: 'Out of hours', message: 'Wi-Fi is down' };
    const result = testFormToInput({ ...base, at: '2026-12-12T23:30:00' });
    expect(result.ok && result.input.at).toBe('2026-12-12T23:30');
    const none = testFormToInput(base);
    expect(none.ok && 'at' in none.input).toBe(false);
    const saved = agentTestCaseInputSchema.parse({
      name: 'Out of hours',
      message: 'Wi-Fi is down',
      at: '2026-12-12T23:30',
      expect: {},
    });
    expect(testFormFromCase(saved).at).toBe('2026-12-12T23:30');
  });

  it('drops argument checks unless the agent should call a contract', () => {
    const result = testFormToInput({
      ...emptyTestForm(),
      name: 'Hello',
      message: 'Hello',
      action: 'reply',
      contract: 'guest.checkin.early_request',
      arguments: 'requestedTime = 11:00',
    });
    expect(result.ok && result.input.expect).toMatchObject({ action: 'reply', arguments: [] });
    expect(result.ok && 'contract' in result.input.expect).toBe(false);
  });

  it('maps the service’s field errors to form fields', () => {
    expect(
      testFormErrors({
        'test.name': 'This agent already has a test with that name.',
        'test.expect.replyIncludes.0': 'Enter a phrase',
        'test.guest.email': 'Invalid email',
        other: 'ignored',
      }),
    ).toEqual({
      name: 'This agent already has a test with that name.',
      includes: 'Enter a phrase',
      email: 'Invalid email',
    });
    expect(parseArgumentLines(' a = b = c \n\n')).toEqual([{ field: 'a', value: 'b = c' }]);
  });
});
