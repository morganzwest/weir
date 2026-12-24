import { describe, expect, it } from 'vitest';
import { parseEventPayload, SEND_EVENT_COPY, sendEventFormSchema } from './send-event';

const valid = {
  name: 'guest.issue.report',
  payload: '{"unit":"Shoreditch 4.12"}',
  idempotencyKey: '',
};

function issues(input: unknown) {
  const result = sendEventFormSchema.safeParse(input);
  if (result.success) return {};
  return Object.fromEntries(result.error.issues.map((i) => [i.path.join('.'), i.message]));
}

describe('sendEventFormSchema', () => {
  it('parses the payload text into data and drops an empty idempotency key', () => {
    expect(sendEventFormSchema.parse(valid)).toEqual({
      name: 'guest.issue.report',
      data: { unit: 'Shoreditch 4.12' },
    });
  });

  it('trims the name and the idempotency key', () => {
    expect(
      sendEventFormSchema.parse({ ...valid, name: ' a.b ', idempotencyKey: ' AA-24811:early ' }),
    ).toEqual({ name: 'a.b', data: { unit: 'Shoreditch 4.12' }, idempotencyKey: 'AA-24811:early' });
  });

  it('uses the prototype message for a malformed name', () => {
    for (const name of ['', 'Guest.Issue', 'guest', 'guest..issue', 'guest issue.report']) {
      expect(issues({ ...valid, name }).name).toBe(
        'Event names are lower case, dot separated, e.g. guest.issue.report',
      );
    }
  });

  it('refuses names longer than the gateway allows', () => {
    expect(issues({ ...valid, name: `a.${'b'.repeat(199)}` }).name).toBe(
      SEND_EVENT_COPY.nameTooLong,
    );
  });

  it('reports the parser error for a payload that is not JSON', () => {
    expect(issues({ ...valid, payload: '{"a":' }).payload).toMatch(
      /^Payload is not valid JSON: .+/,
    );
  });

  it('requires the payload to be a JSON object', () => {
    for (const payload of ['[1,2]', '"text"', '42', 'null']) {
      expect(issues({ ...valid, payload }).payload).toBe('Payload must be a JSON object');
    }
  });

  it('applies the gateway rules to an idempotency key', () => {
    expect(issues({ ...valid, idempotencyKey: 'drv:mine' }).idempotencyKey).toBe(
      'Idempotency key must not start with "drv:"',
    );
    expect(issues({ ...valid, idempotencyKey: 'café' }).idempotencyKey).toBe(
      'Idempotency key must be printable ASCII',
    );
  });
});

describe('parseEventPayload', () => {
  it('returns the object or the error message', () => {
    expect(parseEventPayload('{"a":1}')).toEqual({ ok: true, data: { a: 1 } });
    expect(parseEventPayload('[]')).toEqual({ ok: false, error: 'Payload must be a JSON object' });
    expect(parseEventPayload('nope')).toMatchObject({ ok: false });
  });
});
