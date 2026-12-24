// OpenAI adapter (FR-41, SPEC §7.4, D-118): Chat Completions `POST /v1/chat/completions` and
// `POST /v1/embeddings`, Bearer key. Every request uses `max_completion_tokens`; reasoning models
// (`gpt-5*`, `o1*`, `o3*`, `o4*`) get no temperature. D-271: streaming is the same request with
// `stream: true` and `stream_options.include_usage`, read by the shared Chat Completions stream.

import type { CompletionRequest, ModelAdapter } from './adapter';
import { type AdapterOptions, defineAdapter } from './base';
import {
  chatCompletionsRefineError,
  chatRequestBody,
  isReasoningModel,
  parseChatAnswer,
  parseEmbeddingAnswer,
  streamChatAnswer,
} from './chat-completions';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export function openaiAdapter(options: AdapterOptions): ModelAdapter {
  const headers = { authorization: `Bearer ${options.apiKey}` };
  const body = (request: CompletionRequest) =>
    chatRequestBody('openai', request, {
      includeModel: true,
      tokenField: 'max_completion_tokens',
      includeTemperature: !isReasoningModel(request.model),
    });
  return defineAdapter('openai', options, {
    refineError: chatCompletionsRefineError,
    async complete(request, http) {
      const raw = await http.post(`${OPENAI_BASE_URL}/chat/completions`, headers, body(request));
      return parseChatAnswer('openai', request, raw);
    },
    stream: (request, http, onText) =>
      streamChatAnswer(
        'openai',
        request,
        http,
        {
          url: `${OPENAI_BASE_URL}/chat/completions`,
          headers,
          body: { ...body(request), stream: true, stream_options: { include_usage: true } },
        },
        chatCompletionsRefineError,
        onText,
      ),
    async embed(request, http) {
      const raw = await http.post(`${OPENAI_BASE_URL}/embeddings`, headers, {
        model: request.model,
        input: request.input,
        encoding_format: 'float',
        ...(request.dimensions ? { dimensions: request.dimensions } : {}),
      });
      return parseEmbeddingAnswer('openai', raw);
    },
  });
}
