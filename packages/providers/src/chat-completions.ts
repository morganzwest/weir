// The Chat Completions wire format shared by OpenAI, Azure OpenAI and Mistral (D-118), and the
// OpenAI-style embeddings answer.
//
//   request   { model?, messages: [{ role: 'system' | 'user' | 'assistant', content }],
//               tools?: [{ type: 'function', function: { name, description, parameters } }],
//               response_format?: { type: 'json_schema', json_schema: { name, schema, strict } },
//               temperature?, max_completion_tokens | max_tokens }
//   answer    { choices: [{ message: { content, tool_calls?: [{ function: { name, arguments } }] },
//               finish_reason }], usage: { prompt_tokens, completion_tokens } }
//   errors    { error: { message, type, code } } (Mistral: { object: 'error', message, type, code })
//   stream    (D-271) `stream: true` (OpenAI and Azure add `stream_options.include_usage`), then
//             `data: { choices: [{ index, delta: { content?, tool_calls?: [{ index, id?,
//             function: { name?, arguments? } }] }, finish_reason }], usage? }` chunks (usage in a
//             last chunk with no choices, or Mistral's last chunk) and `data: [DONE]`; an error
//             part way through arrives as `data: { error }`.

import type { ProviderId } from '@weir/schemas';
import type {
  CompletionRequest,
  CompletionResult,
  EmbeddingResult,
  FinishReason,
  ToolCall,
} from './adapter';
import {
  type ErrorRefiner,
  eventJson,
  type HttpCall,
  isRecord,
  midStreamError,
  parseJsonText,
  type TextSink,
  unexpectedAnswer,
} from './base';
import { toolNames } from './tool-names';

export interface ChatBodyOptions {
  /** Azure names the deployment in the URL and takes no model in the body. */
  includeModel: boolean;
  tokenField: 'max_completion_tokens' | 'max_tokens';
  /** False for reasoning models that refuse any temperature but the default. */
  includeTemperature: boolean;
}

/** OpenAI reasoning models take no temperature (D-118). */
export const isReasoningModel = (model: string): boolean =>
  /^(gpt-5|o1|o3|o4)(\b|[-.])/.test(model);

export function chatRequestBody(
  provider: ProviderId,
  request: CompletionRequest,
  options: ChatBodyOptions,
): Record<string, unknown> {
  const names = toolNames(provider, request.tools);
  const messages = [
    ...(request.system ? [{ role: 'system', content: request.system }] : []),
    ...request.messages.map((m) => ({ role: m.role, content: m.content })),
  ];
  return {
    ...(options.includeModel ? { model: request.model } : {}),
    messages,
    ...(request.tools?.length
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: {
              name: names.toProvider(tool.name),
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        }
      : {}),
    ...(request.responseSchema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'output', schema: request.responseSchema, strict: false },
          },
        }
      : {}),
    ...(options.includeTemperature ? { temperature: request.temperature } : {}),
    [options.tokenField]: request.maxTokens,
  };
}

const FINISH: Readonly<Record<string, FinishReason>> = {
  stop: 'stop',
  length: 'length',
  model_length: 'length',
  tool_calls: 'tool_calls',
  function_call: 'tool_calls',
  content_filter: 'content_filter',
};

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** Message content as text: a string, or (Mistral) an array of `{ type: 'text', text }` chunks. */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((c): c is Record<string, unknown> => isRecord(c) && c.type === 'text')
    .map((c) => (typeof c.text === 'string' ? c.text : ''));
  return parts.length ? parts.join('') : undefined;
}

export function parseChatAnswer(
  provider: ProviderId,
  request: CompletionRequest,
  raw: unknown,
): Omit<CompletionResult, 'model'> {
  const names = toolNames(provider, request.tools);
  const choice = isRecord(raw) && Array.isArray(raw.choices) ? raw.choices[0] : undefined;
  if (!isRecord(raw) || !isRecord(choice) || !isRecord(choice.message)) {
    throw unexpectedAnswer(provider, 'complete');
  }
  const message = choice.message;
  const text = contentText(message.content);
  const toolCalls: ToolCall[] = [];
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const fn = isRecord(call) && isRecord(call.function) ? call.function : undefined;
    if (!fn || typeof fn.name !== 'string') throw unexpectedAnswer(provider, 'complete');
    // A tool the request did not offer keeps its raw name, which maps to no contract: the caller
    // blocks it and the paid usage is kept (D-127).
    const contract = names.toContract(fn.name) ?? fn.name;
    let args: unknown = fn.arguments ?? {};
    if (typeof args === 'string') {
      try {
        args = args.trim() === '' ? {} : (JSON.parse(args) as unknown);
      } catch {
        throw unexpectedAnswer(provider, 'complete');
      }
    }
    toolCalls.push({ name: contract, args });
  }
  const json = request.responseSchema ? parseJsonText(text) : undefined;
  const usage = isRecord(raw.usage) ? raw.usage : {};
  return {
    ...(text ? { text } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(json === undefined ? {} : { json }),
    usage: { in: count(usage.prompt_tokens), out: count(usage.completion_tokens) },
    finish: FINISH[String(choice.finish_reason)] ?? 'other',
    raw,
  };
}

/** OpenAI-style `{ data: [{ index, embedding }], usage: { prompt_tokens } }`. */
export function parseEmbeddingAnswer(
  provider: ProviderId,
  raw: unknown,
): Pick<EmbeddingResult, 'vectors' | 'usage'> {
  if (!isRecord(raw) || !Array.isArray(raw.data)) throw unexpectedAnswer(provider, 'embed');
  const rows = raw.data.filter(isRecord);
  const vectors: number[][] = [];
  for (const row of [...rows].sort((a, b) => count(a.index) - count(b.index))) {
    if (!Array.isArray(row.embedding)) throw unexpectedAnswer(provider, 'embed');
    vectors.push(row.embedding as number[]);
  }
  const usage = isRecord(raw.usage) ? raw.usage : {};
  return { vectors, usage: { in: count(usage.prompt_tokens), estimated: false } };
}

/** `insufficient_quota` is a 429 that will not clear by waiting (D-118). */
export const chatCompletionsRefineError: ErrorRefiner = (status, body) => {
  const error = isRecord(body) && isRecord(body.error) ? body.error : isRecord(body) ? body : {};
  const code = error.code ?? error.type;
  if (code === 'insufficient_quota') return { kind: 'rate_limit', retryable: false };
  if (status === 400 && (code === 'invalid_api_key' || code === 'invalid_key')) {
    return { kind: 'auth' };
  }
  return undefined;
};

/** A tool call being assembled from stream fragments. */
interface StreamToolCall {
  id: unknown;
  name: string;
  arguments: string;
}

/**
 * D-271: a Chat Completions stream, assembled into the answer `complete` would have read and parsed
 * by `parseChatAnswer`. Text deltas go on as they arrive; tool call arguments are joined by index.
 * A stream with no finish reason is unreadable (`unknown`, retryable).
 */
export async function streamChatAnswer(
  provider: ProviderId,
  request: CompletionRequest,
  http: HttpCall,
  call: { url: string; headers: Record<string, string>; body: Record<string, unknown> },
  refine: ErrorRefiner,
  onText: TextSink,
): Promise<Omit<CompletionResult, 'model'>> {
  let text = '';
  const calls = new Map<number, StreamToolCall>();
  let finish: unknown = null;
  let usage: unknown;
  for await (const event of http.events(call.url, call.headers, call.body)) {
    if (event.data.trim() === '[DONE]') break;
    const chunk = eventJson(provider, event.data);
    if (!isRecord(chunk)) throw unexpectedAnswer(provider, 'complete');
    if (chunk.error !== undefined || chunk.object === 'error') {
      throw midStreamError(provider, refine, chunk);
    }
    if (isRecord(chunk.usage)) usage = chunk.usage;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    // Only the first choice is read, as in `parseChatAnswer` (`n` is never sent).
    const choice = choices.find((c) => isRecord(c) && count(c.index) === 0);
    if (!isRecord(choice)) continue;
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      finish = choice.finish_reason;
    }
    const delta = isRecord(choice.delta) ? choice.delta : {};
    const piece = contentText(delta.content);
    if (piece) {
      text += piece;
      onText(piece);
    }
    const fragments = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const [position, fragment] of fragments.entries()) {
      if (!isRecord(fragment)) continue;
      const index = typeof fragment.index === 'number' ? fragment.index : position;
      const fn = isRecord(fragment.function) ? fragment.function : {};
      const current = calls.get(index) ?? { id: fragment.id, name: '', arguments: '' };
      if (typeof fn.name === 'string' && fn.name) current.name ||= fn.name;
      if (typeof fn.arguments === 'string') current.arguments += fn.arguments;
      else if (isRecord(fn.arguments)) current.arguments += JSON.stringify(fn.arguments);
      calls.set(index, current);
    }
  }
  if (finish === null) throw unexpectedAnswer(provider, 'complete');
  const toolCalls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, c]) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.arguments },
    }));
  return parseChatAnswer(provider, request, {
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text === '' ? null : text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finish,
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  });
}
