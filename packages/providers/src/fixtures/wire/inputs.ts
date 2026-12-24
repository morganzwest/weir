// Shared inputs for the recorded wire fixtures (fixtures/wire/<provider>.json): the same guest
// questions are sent to every provider, so each fixture shows that provider's documented request
// for them and a hand-built answer in its documented response format (D-118).

import type { CompletionRequest, EmbeddingRequest, ToolDef } from '../../adapter';

export const FIXTURE_KEY = 'sk-fixture-key-0123456789abcdef';

const SYSTEM = 'You are the guest assistant for Quayside Apartments. Answer briefly.';

export const EARLY_CHECKIN: ToolDef = {
  name: 'booking.early_checkin.request',
  description: 'Ask housekeeping to approve an early check-in.',
  parameters: {
    type: 'object',
    properties: {
      bookingRef: { type: 'string' },
      arrivalTime: { type: 'string', pattern: '^[0-9]{2}:[0-9]{2}$' },
    },
    required: ['bookingRef', 'arrivalTime'],
    additionalProperties: false,
  },
};

export const REFUND_DECISION = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['approve', 'reject', 'escalate'] },
    reason: { type: 'string' },
  },
  required: ['decision', 'reason'],
};

export type CompletionInput = 'text' | 'toolCall' | 'json';

export function completionInput(
  input: CompletionInput,
  model: string,
  signal: AbortSignal = new AbortController().signal,
): CompletionRequest {
  switch (input) {
    case 'text':
      return {
        model,
        system: SYSTEM,
        messages: [{ role: 'user', content: 'What time is check-in?' }],
        temperature: 0.2,
        maxTokens: 512,
        signal,
      };
    case 'toolCall':
      return {
        model,
        system: SYSTEM,
        messages: [
          { role: 'user', content: 'Hi, I land early. Can I check in at 10:00?' },
          { role: 'assistant', content: 'I can ask housekeeping. What is your booking reference?' },
          { role: 'user', content: 'It is NQG-1042.' },
        ],
        tools: [EARLY_CHECKIN],
        temperature: 0.2,
        maxTokens: 512,
        signal,
      };
    case 'json':
      return {
        model,
        system: 'Decide whether to approve the refund under the refund policy.',
        messages: [{ role: 'user', content: 'Refund request: £80 for a broken kettle.' }],
        responseSchema: REFUND_DECISION,
        temperature: 0,
        maxTokens: 256,
        signal,
      };
  }
}

export function embeddingInput(
  model: string,
  dimensions: number | undefined,
  signal: AbortSignal = new AbortController().signal,
): EmbeddingRequest {
  return {
    model,
    input: ['Check-in is from 15:00.', 'Late check-out until 13:00 is £20.'],
    ...(dimensions === undefined ? {} : { dimensions }),
    signal,
  };
}
