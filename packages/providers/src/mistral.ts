// Mistral adapter (FR-41, SPEC §7.4, D-118): the Chat Completions format at
// `POST https://api.mistral.ai/v1/chat/completions` (`max_tokens`, temperature always sent) and
// `POST /v1/embeddings` (`mistral-embed`, fixed 1024 dimensions, so `dimensions` is not sent).
// D-271: streaming adds `stream: true` (Mistral puts the usage on its last chunk and takes no
// `stream_options`) and reads the shared Chat Completions stream.

import type { CompletionRequest, ModelAdapter } from './adapter';
import { type AdapterOptions, defineAdapter } from './base';
import {
  chatCompletionsRefineError,
  chatRequestBody,
  parseChatAnswer,
  parseEmbeddingAnswer,
  streamChatAnswer,
} from './chat-completions';
import { ModelProviderError } from './errors';

export const MISTRAL_BASE_URL = 'https://api.mistral.ai/v1';
/** `mistral-embed` vectors have a fixed size; asking for another is refused before the call. */
export const MISTRAL_EMBED_DIMENSIONS = 1024;

export function mistralAdapter(options: AdapterOptions): ModelAdapter {
  const headers = { authorization: `Bearer ${options.apiKey}` };
  const body = (request: CompletionRequest) =>
    chatRequestBody('mistral', request, {
      includeModel: true,
      tokenField: 'max_tokens',
      includeTemperature: true,
    });
  return defineAdapter('mistral', options, {
    refineError: chatCompletionsRefineError,
    async complete(request, http) {
      const raw = await http.post(`${MISTRAL_BASE_URL}/chat/completions`, headers, body(request));
      return parseChatAnswer('mistral', request, raw);
    },
    stream: (request, http, onText) =>
      streamChatAnswer(
        'mistral',
        request,
        http,
        {
          url: `${MISTRAL_BASE_URL}/chat/completions`,
          headers,
          body: { ...body(request), stream: true },
        },
        chatCompletionsRefineError,
        onText,
      ),
    async embed(request, http) {
      if (request.dimensions !== undefined && request.dimensions !== MISTRAL_EMBED_DIMENSIONS) {
        throw new ModelProviderError('mistral', 'invalid_request', { operation: 'embed' });
      }
      const raw = await http.post(`${MISTRAL_BASE_URL}/embeddings`, headers, {
        model: request.model,
        input: request.input,
      });
      return parseEmbeddingAnswer('mistral', raw);
    },
  });
}
