// Model adapters (SPEC §7.4, FR-41, D-117, D-118): the adapter interface, one adapter per provider
// over plain HTTPS through an injectable transport, error normalisation, the key test call, the
// price book and cost in micro-pence, and the deterministic fakes. D-271 adds streamed completions.
export const packageName = '@weir/providers';

export type {
  ChatMessage,
  CompletionRequest,
  CompletionResult,
  EmbeddingRequest,
  EmbeddingResult,
  FinishReason,
  KeyTestOptions,
  ModelAdapter,
  ProviderKeyTesters,
  StreamHandlers,
  ToolCall,
  ToolDef,
} from './adapter';
export {
  createModelAdapter,
  type ModelAdapterFactory,
  modelAdapterFactoryFromEnv,
} from './adapters';
export { ANTHROPIC_MESSAGES_URL, anthropicAdapter } from './anthropic';
export { azureAdapter } from './azure';
export { type AdapterOptions, DEFAULT_COMPLETION_TIMEOUT_MS } from './base';
export {
  isModelProviderError,
  kindForStatus,
  ModelProviderError,
  type ModelProviderErrorOptions,
  PROVIDER_ERROR_KINDS,
  type ProviderErrorKind,
  type ProviderOperation,
  parseRetryAfter,
} from './errors';
export {
  FAKE_STRUCTURED_TEXT,
  type FakeAdapterCall,
  type FakeAdapterOptions,
  type FakeCompletion,
  type FakeStreamFailure,
  fakeEmbedding,
  fakeEmbeddingTerms,
  fakeModelAdapter,
  fakeModelAdapters,
  fakeStructuredAnswer,
  keyTestersFromEnv,
  modelProviderMode,
} from './fake';
export { GOOGLE_BASE_URL, googleAdapter } from './google';
export {
  fakeJevClient,
  type HttpJevClientOptions,
  httpJevClient,
  isJevError,
  JEV_ERROR_COPY,
  JEV_ERROR_KINDS,
  type JevAskInput,
  type JevAskResult,
  type JevClient,
  JevError,
  type JevErrorKind,
  jevClientFromEnv,
  jevErrorKindForStatus,
} from './jev';
export {
  ANTHROPIC_VERSION,
  AZURE_API_VERSION,
  type HttpKeyTesterOptions,
  httpKeyTesters,
  keyTestRequest,
  testProviderKey,
} from './key-test';
export { MISTRAL_BASE_URL, MISTRAL_EMBED_DIMENSIONS, mistralAdapter } from './mistral';
export { OPENAI_BASE_URL, openaiAdapter } from './openai';
export {
  type CachedPriceBook,
  type CachedPriceBookOptions,
  cachedPriceBook,
  ceilingCostMicroPence,
  costMicroPence,
  emptyPriceBook,
  gbpToMicroPence,
  type ModelPrice,
  PRICED_MODEL_KINDS,
  type PriceBook,
  type PricedModelKind,
  type PriceRow,
  priceBookFrom,
  UnpricedModelError,
} from './pricing';
export { OUTPUT_TOOL_NAME, type ToolNames, toolNameFor, toolNames } from './tool-names';
export { fetchTransport, type Transport } from './transport';
