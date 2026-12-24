// Anthropic Messages API adapter (FR-41, SPEC §7.4, D-118): `POST /v1/messages` with
// `anthropic-version: 2023-06-01`. Tools are contract tools; a structured answer is a call to
// `weir_output` whose input schema is the response schema. Anthropic offers no embeddings, so
// this adapter has no `embed`.
//
// D-208: the Claude 5.5 models refuse a non-default `temperature` and a forced `tool_choice`
// (`any` or a named tool) with a 400, so neither is sent: the output tool is offered with
// `tool_choice: auto` and the system prompt asks for it.
//
//   request   { model, max_tokens, system?, messages, tools?, tool_choice? }
//   answer    { content: [{ type: 'text', text } | { type: 'tool_use', id, name, input }],
//               stop_reason, usage: { input_tokens, output_tokens, cache_*_input_tokens? } }
//   errors    { type: 'error', error: { type: 'overloaded_error' | 'rate_limit_error' | ... } }
//
// D-271: streaming sends `stream: true` and reads the documented events (`message_start`,
// `content_block_start`, `content_block_delta` with `text_delta` or `input_json_delta`,
// `content_block_stop`, `message_delta` with the stop reason and output tokens, `message_stop`,
// `ping`, `error`). Text deltas go on as they arrive; the blocks are assembled into the answer the
// call would have returned whole and read by the same parser. A stream that ends before
// `message_stop` is unreadable (`unknown`, retryable).

import type {
  CompletionRequest,
  CompletionResult,
  FinishReason,
  ModelAdapter,
  ToolCall,
} from './adapter';
import {
  type AdapterOptions,
  defineAdapter,
  type ErrorRefiner,
  eventJson,
  type HttpCall,
  isRecord,
  midStreamError,
  type TextSink,
  unexpectedAnswer,
} from './base';
import { ANTHROPIC_VERSION } from './key-test';
import { OUTPUT_TOOL_NAME, toolNames } from './tool-names';

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';

const OUTPUT_TOOL_DESCRIPTION =
  'Return your final answer by calling this tool with arguments that follow its schema.';

/** Appended to the system prompt when a structured answer is asked for (D-208). */
const OUTPUT_INSTRUCTION = `Give your final answer by calling the ${OUTPUT_TOOL_NAME} tool. Do not answer in plain text.`;

/** Anthropic tool input schemas must be objects; any other schema is wrapped in `{ value }`. */
function outputSchema(schema: Record<string, unknown>): {
  schema: Record<string, unknown>;
  wrapped: boolean;
} {
  if (schema.type === 'object') return { schema, wrapped: false };
  return {
    schema: { type: 'object', properties: { value: schema }, required: ['value'] },
    wrapped: true,
  };
}

const FINISH: Readonly<Record<string, FinishReason>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

function anthropicRequestBody(request: CompletionRequest): Record<string, unknown> {
  const names = toolNames('anthropic', request.tools);
  const tools: Record<string, unknown>[] = (request.tools ?? []).map((tool) => ({
    name: names.toProvider(tool.name),
    description: tool.description,
    input_schema: tool.parameters,
  }));
  let toolChoice: Record<string, unknown> | undefined;
  if (request.responseSchema) {
    tools.push({
      name: OUTPUT_TOOL_NAME,
      description: OUTPUT_TOOL_DESCRIPTION,
      input_schema: outputSchema(request.responseSchema).schema,
    });
    // D-208: forced tool choice is refused by the Claude 5.5 models.
    toolChoice = { type: 'auto' };
  }
  const system = request.responseSchema
    ? [request.system, OUTPUT_INSTRUCTION].filter(Boolean).join('\n\n')
    : request.system;
  // D-325: cache points after the tools (the same on every call of an agent), the system prompt
  // and the conversation so far, so the calls of a turn's tool loop and later turns with the same
  // tools read them from the prompt cache. The provider ignores points below its minimum length.
  const lastTool = tools.at(-1);
  if (lastTool) lastTool.cache_control = { type: 'ephemeral' };
  const messages: Record<string, unknown>[] = request.messages.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  const lastMessage = messages.at(-1);
  if (lastMessage && typeof lastMessage.content === 'string' && lastMessage.content) {
    lastMessage.content = [
      { type: 'text', text: lastMessage.content, cache_control: { type: 'ephemeral' } },
    ];
  }
  return {
    model: request.model,
    max_tokens: request.maxTokens,
    ...(system
      ? { system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] }
      : {}),
    messages,
    // D-208: no `temperature`; the Claude 5.5 models accept only the default.
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
  };
}

const refineError: ErrorRefiner = (_status, body) => {
  const type = isRecord(body) && isRecord(body.error) ? body.error.type : undefined;
  switch (type) {
    case 'overloaded_error':
      return { kind: 'overloaded' };
    case 'rate_limit_error':
      return { kind: 'rate_limit' };
    case 'authentication_error':
    case 'permission_error':
      return { kind: 'auth' };
    case 'timeout_error':
      return { kind: 'timeout' };
    default:
      return undefined;
  }
};

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** Reads a Messages API answer (whole, or assembled from a stream). */
function parseAnthropicMessage(
  request: CompletionRequest,
  raw: unknown,
): Omit<CompletionResult, 'model'> {
  const names = toolNames('anthropic', request.tools);
  if (!isRecord(raw) || !Array.isArray(raw.content) || !isRecord(raw.usage)) {
    throw unexpectedAnswer('anthropic', 'complete');
  }
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let json: unknown;
  let answered = false;
  for (const block of raw.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    if (block.type !== 'tool_use' || typeof block.name !== 'string') continue;
    if (request.responseSchema && block.name === OUTPUT_TOOL_NAME) {
      const wrapped = outputSchema(request.responseSchema).wrapped;
      json = wrapped && isRecord(block.input) ? block.input.value : block.input;
      answered = true;
      continue;
    }
    // A tool the request did not offer keeps its raw name, which maps to no contract: the
    // caller blocks it and the paid usage is kept (D-127).
    toolCalls.push({
      name: names.toContract(block.name) ?? block.name,
      args: block.input ?? {},
    });
  }
  const usage = raw.usage;
  let finish = FINISH[String(raw.stop_reason)] ?? 'other';
  if (answered && toolCalls.length === 0 && finish === 'tool_calls') finish = 'stop';
  return {
    ...(texts.length ? { text: texts.join('') } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(answered ? { json } : {}),
    usage: {
      in:
        count(usage.input_tokens) +
        count(usage.cache_creation_input_tokens) +
        count(usage.cache_read_input_tokens),
      out: count(usage.output_tokens),
      ...(count(usage.cache_read_input_tokens) > 0
        ? { cacheRead: count(usage.cache_read_input_tokens) }
        : {}),
      ...(count(usage.cache_creation_input_tokens) > 0
        ? { cacheWrite: count(usage.cache_creation_input_tokens) }
        : {}),
    },
    finish,
    raw,
  };
}

const anthropicHeaders = (apiKey: string) => ({
  'x-api-key': apiKey,
  'anthropic-version': ANTHROPIC_VERSION,
});

/** A content block being assembled from stream deltas. */
type StreamBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: unknown; name: unknown; json: string }
  | { type: 'other'; block: Record<string, unknown> };

/** D-271: the Messages API stream, assembled into the answer `complete` would have read. */
async function streamAnthropic(
  apiKey: string,
  request: CompletionRequest,
  http: HttpCall,
  onText: TextSink,
): Promise<Omit<CompletionResult, 'model'>> {
  const blocks = new Map<number, StreamBlock>();
  let message: Record<string, unknown> | null = null;
  let usage: Record<string, unknown> = {};
  let stopReason: unknown = null;
  let stopSequence: unknown = null;
  let stopped = false;
  for await (const event of http.events(ANTHROPIC_MESSAGES_URL, anthropicHeaders(apiKey), {
    ...anthropicRequestBody(request),
    stream: true,
  })) {
    const data = eventJson('anthropic', event.data);
    if (!isRecord(data)) throw unexpectedAnswer('anthropic', 'complete');
    const type = data.type ?? event.event;
    if (type === 'error') throw midStreamError('anthropic', refineError, data);
    if (type === 'message_start' && isRecord(data.message)) {
      message = data.message;
      usage = isRecord(data.message.usage) ? { ...data.message.usage } : {};
    } else if (type === 'content_block_start' && isRecord(data.content_block)) {
      const block = data.content_block;
      const index = count(data.index);
      if (block.type === 'text') {
        const text = typeof block.text === 'string' ? block.text : '';
        blocks.set(index, { type: 'text', text });
        if (text) onText(text);
      } else if (block.type === 'tool_use') {
        blocks.set(index, { type: 'tool_use', id: block.id, name: block.name, json: '' });
      } else {
        blocks.set(index, { type: 'other', block });
      }
    } else if (type === 'content_block_delta' && isRecord(data.delta)) {
      const block = blocks.get(count(data.index));
      const delta = data.delta;
      if (block?.type === 'text' && delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text += delta.text;
        onText(delta.text);
      } else if (
        block?.type === 'tool_use' &&
        delta.type === 'input_json_delta' &&
        typeof delta.partial_json === 'string'
      ) {
        block.json += delta.partial_json;
      }
    } else if (type === 'message_delta') {
      if (isRecord(data.delta)) {
        stopReason = data.delta.stop_reason ?? stopReason;
        stopSequence = data.delta.stop_sequence ?? stopSequence;
      }
      // Counts in message_delta are cumulative and win over message_start's.
      if (isRecord(data.usage)) usage = { ...usage, ...data.usage };
    } else if (type === 'message_stop') {
      stopped = true;
    }
  }
  if (!message || !stopped) throw unexpectedAnswer('anthropic', 'complete');
  const content = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, block]) => {
      if (block.type === 'text') return { type: 'text', text: block.text };
      if (block.type === 'other') return block.block;
      let input: unknown = {};
      if (block.json.trim() !== '') {
        try {
          input = JSON.parse(block.json) as unknown;
        } catch {
          throw unexpectedAnswer('anthropic', 'complete');
        }
      }
      return { type: 'tool_use', id: block.id, name: block.name, input };
    });
  return parseAnthropicMessage(request, {
    ...message,
    content,
    stop_reason: stopReason,
    stop_sequence: stopSequence,
    usage,
  });
}

export function anthropicAdapter(options: AdapterOptions): ModelAdapter {
  return defineAdapter('anthropic', options, {
    refineError,
    async complete(request, http) {
      const raw = await http.post(
        ANTHROPIC_MESSAGES_URL,
        anthropicHeaders(options.apiKey),
        anthropicRequestBody(request),
      );
      return parseAnthropicMessage(request, raw);
    },
    stream: (request, http, onText) => streamAnthropic(options.apiKey, request, http, onText),
  });
}
