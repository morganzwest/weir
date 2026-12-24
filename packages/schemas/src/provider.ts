// Model providers and their credentials (SPEC FR-41, FR-48, FR-121, §10 `provider_credentials` and
// `org_settings`, SEC-03, D-21, D-117). Shared by the core service, the console's Settings >
// Model providers tab and the engine's key resolver. A key is plaintext only inside the connect and
// rotate requests and inside the adapter that calls the provider; everything else sees the hint.

import { z } from 'zod';

/** FR-41: the five v1 providers, in the order the console shows them. */
export const PROVIDER_IDS = ['anthropic', 'openai', 'google', 'mistral', 'azure'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google Gemini',
  mistral: 'Mistral',
  azure: 'Azure OpenAI',
};

/**
 * Where a person fixes a refused key. Provider failure copy ends with it and the console turns it
 * into a link to the Providers settings tab (R5, D-213).
 */
export const PROVIDER_SETTINGS_PHRASE = 'Settings, Providers';

/**
 * Models offered per provider (prototype seed, gov-pages.md §4.4). The catalogue the console lists
 * until T3.4's `priced_models` table becomes the source (D-21); Azure names a deployment.
 */
export const PROVIDER_MODELS: Readonly<Record<ProviderId, readonly string[]>> = {
  anthropic: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'],
  openai: ['gpt-5', 'gpt-5-mini'],
  google: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  mistral: ['mistral-large', 'mistral-small'],
  azure: ['gpt-5'],
};

/** How a model is shown in lists: Azure models are deployments (prototype "gpt-5 (deployment)"). */
export function providerModelLabel(provider: ProviderId, model: string): string {
  return provider === 'azure' ? `${model} (deployment)` : model;
}

/**
 * Where the organisation's provider account processes prompts, as the organisation declares it
 * (prototype "Data routing"). Weir records and shows it; the provider account's own settings
 * decide where data goes (D-117).
 */
export const PROVIDER_ROUTINGS = ['eu', 'uk', 'default'] as const;
export type ProviderRouting = (typeof PROVIDER_ROUTINGS)[number];
export const PROVIDER_ROUTING_LABELS: Readonly<Record<ProviderRouting, string>> = {
  eu: 'EU data processing',
  uk: 'UK only',
  default: 'Provider default',
};

export const PROVIDER_STATUSES = ['connected', 'disconnected'] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];

export const PROVIDER_KEY_LIMITS = { min: 12, max: 512 } as const;

export const PROVIDER_COPY = {
  keyTooShort: 'That key looks too short.',
  keyTooLong: 'That key is too long.',
  keyFormat: 'Paste the key on one line, without spaces.',
  endpointRequired: 'Enter your Azure OpenAI endpoint.',
  endpointFormat: 'Use your resource endpoint, such as https://your-resource.openai.azure.com.',
  endpointNotAllowed: 'Only Azure OpenAI takes an endpoint.',
  fallbackPair: 'Choose a fallback model, or no fallback.',
  fallbackModel: 'Choose a model this provider offers.',
  fallbackUnpriced:
    'This model has no price yet, so its cost would not count towards budgets. Choose a priced model.',
} as const;

export const providerIdSchema = z.enum(PROVIDER_IDS);
export const providerRoutingSchema = z.enum(PROVIDER_ROUTINGS);

/**
 * A provider API key: 12 to 512 printable ASCII characters with no spaces (every v1 provider's
 * keys fit). Surrounding whitespace from pasting is trimmed. Messages never echo the value.
 */
export const providerApiKeySchema = z
  .string()
  .trim()
  .min(PROVIDER_KEY_LIMITS.min, PROVIDER_COPY.keyTooShort)
  .max(PROVIDER_KEY_LIMITS.max, PROVIDER_COPY.keyTooLong)
  .regex(/^[\x21-\x7e]+$/, PROVIDER_COPY.keyFormat);

const AZURE_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.(?:openai\.azure\.com|cognitiveservices\.azure\.com)$/;

/**
 * Normalises an Azure OpenAI resource endpoint to `https://{resource}.openai.azure.com` (or
 * `.cognitiveservices.azure.com`), or null. Only Azure's own hosts are accepted, so a key can never
 * be sent anywhere else (no SSRF through the endpoint field).
 */
export function parseAzureEndpoint(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (url.search || url.hash || !/^\/*$/.test(url.pathname)) return null;
  const host = url.hostname.toLowerCase();
  return AZURE_HOST.test(host) ? `https://${host}` : null;
}

export const azureEndpointSchema = z
  .string()
  .max(300, PROVIDER_COPY.endpointFormat)
  .transform((value, ctx) => {
    const endpoint = parseAzureEndpoint(value);
    if (!endpoint) {
      ctx.addIssue({ code: 'custom', message: PROVIDER_COPY.endpointFormat });
      return z.NEVER;
    }
    return endpoint;
  });

/** Connect a provider, or rotate its key (FR-121). The key is tested before anything is saved. */
export const connectProviderSchema = z
  .strictObject({
    provider: providerIdSchema,
    apiKey: providerApiKeySchema,
    routing: providerRoutingSchema.default('eu'),
    /** Azure OpenAI only: the resource endpoint. Optional on rotate (the stored one is kept). */
    endpoint: z.union([azureEndpointSchema, z.literal('')]).optional(),
  })
  .transform(({ endpoint, ...rest }) => ({
    ...rest,
    ...(endpoint ? { endpoint } : {}),
  }))
  .superRefine((value, ctx) => {
    if (value.provider !== 'azure' && value.endpoint !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['endpoint'],
        message: PROVIDER_COPY.endpointNotAllowed,
      });
    }
  });
export type ConnectProviderInput = z.input<typeof connectProviderSchema>;
export type ConnectProvider = z.output<typeof connectProviderSchema>;

/** The organisation's fallback model (FR-48, D-21): both null means "no fallback". */
export const providerFallbackSchema = z
  .strictObject({
    provider: providerIdSchema.nullable(),
    model: z.string().min(1).max(100).nullable(),
  })
  .superRefine((value, ctx) => {
    if ((value.provider === null) !== (value.model === null)) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: PROVIDER_COPY.fallbackPair });
      return;
    }
    if (value.provider !== null && !PROVIDER_MODELS[value.provider].includes(value.model ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: PROVIDER_COPY.fallbackModel });
    }
  });
export type ProviderFallback = z.output<typeof providerFallbackSchema>;

/** The vault purpose a provider key is sealed for (SEC-03): it cannot be moved to another row. */
export const providerSecretPurpose = (provider: ProviderId) => `provider:${provider}`;

/**
 * What the console shows of a key (prototype `{first 6}…{last 4}`). Keys shorter than the minimum
 * never reach storage, so at least two characters are always hidden.
 */
export function providerKeyHint(apiKey: string): string {
  const key = apiKey.trim();
  if (key.length < PROVIDER_KEY_LIMITS.min) return '…';
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** An agent that uses a provider ("Used by", disconnect warning). */
export interface ProviderAgentRef {
  id: string;
  name: string;
}

/** One provider card (Settings > Model providers). Never contains the key. */
export interface ProviderSummary {
  provider: ProviderId;
  label: string;
  models: readonly string[];
  status: ProviderStatus;
  keyHint: string | null;
  routing: ProviderRouting | null;
  /** Azure OpenAI resource endpoint (not secret). */
  endpoint: string | null;
  connectedAt: string | null;
  usedBy: ProviderAgentRef[];
}

/** The whole tab. */
export interface ModelProvidersView {
  providers: ProviderSummary[];
  fallback: { provider: ProviderId; model: string } | null;
}
