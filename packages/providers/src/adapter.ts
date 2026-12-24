// The model provider adapter interface (SPEC §7.4, FR-41) with the D-117 and D-118 additions:
// `testKey` takes the Azure endpoint, results carry the finish reason, model and cost in integer
// micro-pence, and adapters whose provider offers embeddings implement `embed`. One
// implementation per provider (anthropic.ts, openai.ts, google.ts, mistral.ts, azure.ts) over plain
// HTTPS through an injectable transport (D-118); fakes in fake.ts.

import type { ProviderId } from '@weir/schemas';
import type { ModelPrice } from './pricing';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ToolDef {
  /**
   * The contract name (`booking.early_checkin.request`). Adapters map dots to underscores for
   * the provider and back for `toolCalls` (SPEC §7.4).
   */
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface CompletionRequest {
  model: string;
  system: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  /** JSON Schema the answer must follow (agent steps); the parsed answer is in `json`. */
  responseSchema?: Record<string, unknown>;
  temperature: number;
  maxTokens: number;
  signal: AbortSignal;
  traceparent?: string;
}

/** Why the model stopped, across providers (D-118). */
export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other';

export interface ToolCall {
  /**
   * The contract name, mapped back from the provider's tool name; a tool the request did not offer
   * keeps its raw provider name, which is never a contract name (D-127).
   */
  name: string;
  args: unknown;
}

export interface CompletionResult {
  text?: string;
  toolCalls?: ToolCall[];
  json?: unknown;
  /**
   * `in` counts every input token. D-325: `cacheRead` and `cacheWrite` are the part of `in` the
   * provider read from or wrote to its prompt cache (priced at 10% and 125% of input).
   */
  usage: { in: number; out: number; cacheRead?: number; cacheWrite?: number };
  /** The provider's answer as received. Contains model output: never log it. */
  raw: unknown;
  finish?: FinishReason;
  /** The model that answered, as the request named it. */
  model?: string;
  /** Integer micro-pence (1p = 1,000,000) at the price in force; null when the model is unpriced. */
  costMicroPence?: number | null;
}

/** Receives a streamed answer as the provider writes it (D-271). */
export interface StreamHandlers {
  /**
   * The next piece of the answer's text, in order. Never thinking text or tool arguments. Contains
   * model output: never log it.
   */
  onText: (delta: string) => void;
}

export interface EmbeddingRequest {
  model: string;
  input: string[];
  /** Output dimensions, where the model supports choosing (OpenAI, Azure, Google). */
  dimensions?: number;
  signal: AbortSignal;
}

export interface EmbeddingResult {
  /** One vector per input, in input order. */
  vectors: number[][];
  /** `estimated` when the provider reports no token count (Google, D-118). */
  usage: { in: number; estimated: boolean };
  model: string;
  costMicroPence: number | null;
}

export interface KeyTestOptions {
  /** Azure OpenAI resource endpoint (`https://{resource}.openai.azure.com`). */
  endpoint?: string;
  signal?: AbortSignal;
}

export interface ModelAdapter {
  readonly provider: ProviderId;
  complete(request: CompletionRequest): Promise<CompletionResult>;
  /**
   * The same completion, streamed (D-271): `handlers.onText` receives the text in order as the
   * provider writes it, and the promise resolves with the whole result exactly as `complete` would
   * answer it (text, tool calls, JSON, usage, finish, cost). Errors are normalised as `complete`'s,
   * including a failure part way through. Optional, so an adapter without it still works: callers
   * fall back to `complete`. `raw` is the answer assembled from the stream's events.
   */
  stream?(request: CompletionRequest, handlers: StreamHandlers): Promise<CompletionResult>;
  /** Present when the provider offers embeddings (all but Anthropic). */
  embed?(request: EmbeddingRequest): Promise<EmbeddingResult>;
  /**
   * Proves the key works with a call that costs nothing (D-117). Resolves when the provider accepts
   * the key; throws ModelProviderError otherwise. Never logs or returns the key.
   */
  testKey(apiKey: string, options?: KeyTestOptions): Promise<void>;
  /** GBP per 1,000 tokens in force now, from `priced_models`. Throws UnpricedModelError. */
  price(model: string): ModelPrice;
}

/** What the connect and rotate services need: the adapter's test call, per provider. */
export type ProviderKeyTesters = Readonly<Record<ProviderId, Pick<ModelAdapter, 'testKey'>>>;
