// Azure OpenAI adapter (FR-41, SPEC §7.4, D-117, D-118): the Chat Completions format at
// `{endpoint}/openai/deployments/{deployment}/chat/completions?api-version=2024-10-21` and
// `.../embeddings`, `api-key` header. The model name is the deployment name; the endpoint is the
// organisation's resource endpoint, accepted only on Azure's own hosts (`parseAzureEndpoint`), so
// the key can never be sent anywhere else. D-271: streaming adds `stream: true` and
// `stream_options.include_usage` (GA in 2024-10-21) and reads the shared Chat Completions stream.

import { parseAzureEndpoint } from '@weir/schemas';
import type { CompletionRequest, ModelAdapter } from './adapter';
import { type AdapterOptions, defineAdapter, modelPath } from './base';
import {
  chatCompletionsRefineError,
  chatRequestBody,
  isReasoningModel,
  parseChatAnswer,
  parseEmbeddingAnswer,
  streamChatAnswer,
} from './chat-completions';
import { ModelProviderError, type ProviderOperation } from './errors';
import { AZURE_API_VERSION } from './key-test';

export function azureAdapter(options: AdapterOptions): ModelAdapter {
  const headers = { 'api-key': options.apiKey };
  const deploymentUrl = (deployment: string, path: string, operation: ProviderOperation) => {
    const endpoint = options.endpoint ? parseAzureEndpoint(options.endpoint) : null;
    if (!endpoint) throw new ModelProviderError('azure', 'invalid_request', { operation });
    return `${endpoint}/openai/deployments/${modelPath('azure', deployment, operation)}/${path}?api-version=${AZURE_API_VERSION}`;
  };
  const body = (request: CompletionRequest) =>
    chatRequestBody('azure', request, {
      includeModel: false,
      tokenField: 'max_completion_tokens',
      includeTemperature: !isReasoningModel(request.model),
    });
  return defineAdapter('azure', options, {
    refineError: chatCompletionsRefineError,
    async complete(request, http) {
      const raw = await http.post(
        deploymentUrl(request.model, 'chat/completions', 'complete'),
        headers,
        body(request),
      );
      return parseChatAnswer('azure', request, raw);
    },
    stream: (request, http, onText) =>
      streamChatAnswer(
        'azure',
        request,
        http,
        {
          url: deploymentUrl(request.model, 'chat/completions', 'complete'),
          headers,
          body: { ...body(request), stream: true, stream_options: { include_usage: true } },
        },
        chatCompletionsRefineError,
        onText,
      ),
    async embed(request, http) {
      const raw = await http.post(deploymentUrl(request.model, 'embeddings', 'embed'), headers, {
        input: request.input,
        encoding_format: 'float',
        ...(request.dimensions ? { dimensions: request.dimensions } : {}),
      });
      return parseEmbeddingAnswer('azure', raw);
    },
  });
}
