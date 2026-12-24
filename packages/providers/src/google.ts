// Google Gemini adapter (FR-41, SPEC §7.4, D-118): `POST /v1beta/models/{model}:generateContent`
// and `:batchEmbedContents` on generativelanguage.googleapis.com, key in `x-goog-api-key`.
//
//   request   { contents: [{ role: 'user' | 'model', parts: [{ text }] }],
//               systemInstruction?: { parts: [{ text }] },
//               tools?: [{ functionDeclarations: [{ name, description, parametersJsonSchema }] }],
//               toolConfig?: { functionCallingConfig: { mode: 'ANY' } },
//               generationConfig: { temperature, maxOutputTokens, responseMimeType?,
//                                   responseJsonSchema? } }
//   answer    { candidates: [{ content: { parts: [{ text, thought? } | { functionCall }] },
//               finishReason }], promptFeedback?, usageMetadata: { promptTokenCount,
//               candidatesTokenCount, thoughtsTokenCount?, toolUsePromptTokenCount? } }
//   errors    { error: { code, message, status: 'RESOURCE_EXHAUSTED' | ..., details } }
//
// JSON output uses `responseMimeType` with `responseJsonSchema`; Gemini does not combine that with
// function calling, so with contract tools the answer is a forced `weir_output` call instead.
// Embedding answers carry no token count: usage is estimated as ceil(characters / 4).
//
// D-271: streaming posts the same body to `:streamGenerateContent?alt=sse`; each event is a
// partial answer whose parts are appended in order (text deltas, thought parts and function calls)
// and whose `usageMetadata` is cumulative, so the last one wins. The parts are read by the same
// parser as a whole answer. A stream that ends with no finish reason (and no blocked prompt) is
// unreadable (`unknown`, retryable).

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
  modelPath,
  parseJsonText,
  type TextSink,
  unexpectedAnswer,
} from './base';
import { OUTPUT_TOOL_NAME, toolNames } from './tool-names';

export const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const OUTPUT_TOOL_DESCRIPTION =
  'Return your final answer by calling this function with arguments that follow its schema.';

const FINISH: Readonly<Record<string, FinishReason>> = {
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
  IMAGE_SAFETY: 'content_filter',
};

/** True when the structured answer travels as a forced function call (tools and a schema). */
const outputAsTool = (request: CompletionRequest) =>
  Boolean(request.responseSchema && request.tools?.length);

function googleRequestBody(request: CompletionRequest): Record<string, unknown> {
  const names = toolNames('google', request.tools);
  const declarations: Record<string, unknown>[] = (request.tools ?? []).map((tool) => ({
    name: names.toProvider(tool.name),
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  }));
  const asTool = outputAsTool(request);
  if (asTool && request.responseSchema) {
    declarations.push({
      name: OUTPUT_TOOL_NAME,
      description: OUTPUT_TOOL_DESCRIPTION,
      parametersJsonSchema: request.responseSchema,
    });
  }
  return {
    contents: request.messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    ...(request.system ? { systemInstruction: { parts: [{ text: request.system }] } } : {}),
    ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    ...(asTool ? { toolConfig: { functionCallingConfig: { mode: 'ANY' } } } : {}),
    generationConfig: {
      temperature: request.temperature,
      maxOutputTokens: request.maxTokens,
      ...(request.responseSchema && !asTool
        ? { responseMimeType: 'application/json', responseJsonSchema: request.responseSchema }
        : {}),
    },
  };
}

const refineError: ErrorRefiner = (status, body) => {
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const details = Array.isArray(error?.details) ? error.details : [];
  if (details.some((d) => isRecord(d) && d.reason === 'API_KEY_INVALID')) return { kind: 'auth' };
  switch (error?.status) {
    case 'UNAUTHENTICATED':
    case 'PERMISSION_DENIED':
      return { kind: 'auth' };
    case 'RESOURCE_EXHAUSTED':
      return { kind: 'rate_limit' };
    case 'UNAVAILABLE':
      return { kind: 'overloaded' };
    case 'DEADLINE_EXCEEDED':
      return { kind: 'timeout' };
    default:
      return status === 400 ? { kind: 'invalid_request' } : undefined;
  }
};

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** Reads a generateContent answer (whole, or assembled from a stream). */
function parseGoogleAnswer(
  request: CompletionRequest,
  raw: unknown,
): Omit<CompletionResult, 'model'> {
  const names = toolNames('google', request.tools);
  if (!isRecord(raw)) throw unexpectedAnswer('google', 'complete');
  const candidate = Array.isArray(raw.candidates) ? raw.candidates[0] : undefined;
  const usage = isRecord(raw.usageMetadata) ? raw.usageMetadata : {};
  const tokens = {
    in: count(usage.promptTokenCount) + count(usage.toolUsePromptTokenCount),
    out: count(usage.candidatesTokenCount) + count(usage.thoughtsTokenCount),
  };
  if (!isRecord(candidate)) {
    // The prompt itself was blocked: no candidates, only promptFeedback.blockReason.
    if (isRecord(raw.promptFeedback) && raw.promptFeedback.blockReason) {
      return { usage: tokens, finish: 'content_filter', raw };
    }
    throw unexpectedAnswer('google', 'complete');
  }
  const parts =
    isRecord(candidate.content) && Array.isArray(candidate.content.parts)
      ? candidate.content.parts
      : [];
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let json: unknown;
  let answered = false;
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part.text === 'string' && part.thought !== true) texts.push(part.text);
    const call = isRecord(part.functionCall) ? part.functionCall : undefined;
    if (!call || typeof call.name !== 'string') continue;
    if (outputAsTool(request) && call.name === OUTPUT_TOOL_NAME) {
      json = call.args ?? {};
      answered = true;
      continue;
    }
    // A tool the request did not offer keeps its raw name, which maps to no contract: the
    // caller blocks it and the paid usage is kept (D-127).
    toolCalls.push({ name: names.toContract(call.name) ?? call.name, args: call.args ?? {} });
  }
  const text = texts.length ? texts.join('') : undefined;
  if (request.responseSchema && !outputAsTool(request)) {
    json = parseJsonText(text);
    answered = json !== undefined;
  }
  let finish = FINISH[String(candidate.finishReason)] ?? 'other';
  if (finish === 'stop' && toolCalls.length) finish = 'tool_calls';
  return {
    ...(text ? { text } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(answered ? { json } : {}),
    usage: tokens,
    finish,
    raw,
  };
}

/** D-271: the `:streamGenerateContent` events, assembled into the answer `complete` would read. */
async function streamGoogle(
  apiKey: string,
  request: CompletionRequest,
  http: HttpCall,
  onText: TextSink,
): Promise<Omit<CompletionResult, 'model'>> {
  const model = modelPath('google', request.model, 'complete');
  const parts: unknown[] = [];
  let finishReason: unknown;
  let usageMetadata: unknown;
  let promptFeedback: unknown;
  let last: Record<string, unknown> = {};
  let sawCandidate = false;
  for await (const event of http.events(
    `${GOOGLE_BASE_URL}/models/${model}:streamGenerateContent?alt=sse`,
    { 'x-goog-api-key': apiKey },
    googleRequestBody(request),
  )) {
    const chunk = eventJson('google', event.data);
    if (!isRecord(chunk)) throw unexpectedAnswer('google', 'complete');
    if (chunk.error !== undefined) throw midStreamError('google', refineError, chunk);
    last = chunk;
    if (chunk.usageMetadata !== undefined) usageMetadata = chunk.usageMetadata;
    if (chunk.promptFeedback !== undefined) promptFeedback = chunk.promptFeedback;
    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
    if (!isRecord(candidate)) continue;
    sawCandidate = true;
    if (candidate.finishReason !== undefined) finishReason = candidate.finishReason;
    const pieces =
      isRecord(candidate.content) && Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];
    for (const part of pieces) {
      parts.push(part);
      if (isRecord(part) && typeof part.text === 'string' && part.thought !== true && part.text) {
        onText(part.text);
      }
    }
  }
  const blocked = isRecord(promptFeedback) && Boolean(promptFeedback.blockReason);
  if (!(sawCandidate && finishReason !== undefined) && !blocked) {
    throw unexpectedAnswer('google', 'complete');
  }
  const { candidates: _candidates, ...rest } = last;
  return parseGoogleAnswer(request, {
    ...rest,
    ...(sawCandidate
      ? { candidates: [{ content: { parts, role: 'model' }, finishReason, index: 0 }] }
      : {}),
    ...(usageMetadata === undefined ? {} : { usageMetadata }),
    ...(promptFeedback === undefined ? {} : { promptFeedback }),
  });
}

export function googleAdapter(options: AdapterOptions): ModelAdapter {
  const headers = { 'x-goog-api-key': options.apiKey };
  return defineAdapter('google', options, {
    refineError,
    async complete(request, http) {
      const model = modelPath('google', request.model, 'complete');
      const raw = await http.post(
        `${GOOGLE_BASE_URL}/models/${model}:generateContent`,
        headers,
        googleRequestBody(request),
      );
      return parseGoogleAnswer(request, raw);
    },
    stream: (request, http, onText) => streamGoogle(options.apiKey, request, http, onText),
    async embed(request, http) {
      const model = modelPath('google', request.model, 'embed');
      const raw = await http.post(
        `${GOOGLE_BASE_URL}/models/${model}:batchEmbedContents`,
        headers,
        {
          requests: request.input.map((text) => ({
            model: `models/${request.model}`,
            content: { parts: [{ text }] },
            ...(request.dimensions ? { outputDimensionality: request.dimensions } : {}),
          })),
        },
      );
      if (!isRecord(raw) || !Array.isArray(raw.embeddings)) {
        throw unexpectedAnswer('google', 'embed');
      }
      const vectors = raw.embeddings.map((e) => {
        if (!isRecord(e) || !Array.isArray(e.values)) throw unexpectedAnswer('google', 'embed');
        return e.values as number[];
      });
      const characters = request.input.reduce((sum, text) => sum + text.length, 0);
      return { vectors, usage: { in: Math.ceil(characters / 4), estimated: true } };
    },
  });
}
