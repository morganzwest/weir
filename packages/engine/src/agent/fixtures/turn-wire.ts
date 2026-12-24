// Recorded provider answers for agent turns (T3.8 tests, D-118, D-123): one early check-in tool call
// per provider, built by hand in each provider's documented response format (Anthropic Messages,
// OpenAI and Azure OpenAI Chat Completions, Gemini generateContent, Mistral chat completions), as
// in packages/providers/src/fixtures/wire. The arguments use the turn's placeholders, as a model
// that only ever saw masked text would write them.

import type { ProviderId } from '@weir/schemas';

/** The provider's name for the contract `guest.checkin.early_request` (dots to underscores). */
export const CHECKIN_TOOL = 'guest_checkin_early_request';

const MASKED_ARGS = {
  reservationId: 'AA-24811',
  guestName: '[guestName]',
  requestedTime: '11:00',
  reason: 'Flight lands early',
  conversationId: 'conv-amelia',
} as const;

const REPLY_LINE = "Thanks [guestName.first], I've asked the team about 11:00.";

const chatCompletion = (model: string, extra: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-T38turn0000000000000000001',
  object: 'chat.completion',
  created: 1764936000,
  model,
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: REPLY_LINE,
        refusal: null,
        tool_calls: [
          {
            id: 'call_T38turnEarlyCheckin0001',
            type: 'function',
            function: { name: CHECKIN_TOOL, arguments: JSON.stringify(MASKED_ARGS) },
          },
        ],
      },
      finish_reason: 'tool_calls',
      logprobs: null,
    },
  ],
  usage: { prompt_tokens: 640, completion_tokens: 72, total_tokens: 712 },
  ...extra,
});

export interface TurnWireCase {
  provider: ProviderId;
  model: string;
  endpoint?: string;
  /** The URL the adapter must call. */
  url: string;
  response: unknown;
  usage: { in: number; out: number };
}

export const TURN_WIRE: readonly TurnWireCase[] = [
  {
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    url: 'https://api.anthropic.com/v1/messages',
    response: {
      id: 'msg_01T38TurnEarlyCheckin0001',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [
        { type: 'text', text: REPLY_LINE },
        {
          type: 'tool_use',
          id: 'toolu_01T38TurnEarlyCheckin01',
          name: CHECKIN_TOOL,
          input: MASKED_ARGS,
        },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: 640,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 72,
      },
    },
    usage: { in: 640, out: 72 },
  },
  {
    provider: 'openai',
    model: 'gpt-5-mini',
    url: 'https://api.openai.com/v1/chat/completions',
    response: chatCompletion('gpt-5-mini-2025-08-07'),
    usage: { in: 640, out: 72 },
  },
  {
    provider: 'google',
    model: 'gemini-2.5-flash',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    response: {
      candidates: [
        {
          content: {
            parts: [
              { text: REPLY_LINE },
              {
                functionCall: { name: CHECKIN_TOOL, args: MASKED_ARGS },
                thoughtSignature: 'CiQBVKhcT38turn',
              },
            ],
            role: 'model',
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 640,
        candidatesTokenCount: 72,
        totalTokenCount: 712,
      },
      modelVersion: 'gemini-2.5-flash',
      responseId: 'T38turnEarlyCheckin0001',
    },
    usage: { in: 640, out: 72 },
  },
  {
    provider: 'mistral',
    model: 'mistral-small',
    url: 'https://api.mistral.ai/v1/chat/completions',
    response: {
      id: 'cmpl-t38turnearlycheckin000000000001',
      object: 'chat.completion',
      created: 1764936000,
      model: 'mistral-small',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: REPLY_LINE,
            prefix: false,
            tool_calls: [
              {
                id: 'T38turn01',
                type: 'function',
                index: 0,
                function: { name: CHECKIN_TOOL, arguments: JSON.stringify(MASKED_ARGS) },
              },
            ],
          },
          finish_reason: 'tool_calls',
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 640, completion_tokens: 72, total_tokens: 712 },
    },
    usage: { in: 640, out: 72 },
  },
  {
    provider: 'azure',
    model: 'gpt-5',
    endpoint: 'https://weir-example.openai.azure.com',
    url: 'https://weir-example.openai.azure.com/openai/deployments/gpt-5/chat/completions?api-version=2024-10-21',
    response: chatCompletion('gpt-5-2025-08-07', {
      prompt_filter_results: [
        {
          prompt_index: 0,
          content_filter_results: {
            hate: { filtered: false, severity: 'safe' },
            self_harm: { filtered: false, severity: 'safe' },
            sexual: { filtered: false, severity: 'safe' },
            violence: { filtered: false, severity: 'safe' },
          },
        },
      ],
    }),
    usage: { in: 640, out: 72 },
  },
];
