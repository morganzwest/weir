// The console's secrets wiring for Settings > Model providers (D-116, D-117): the vault over the
// configured KEK and the organisation data keys, and the key testers (the real list-models calls,
// or the deterministic fakes when WEIR_MODEL_PROVIDERS=fake outside production). Both are
// created on first use, so the console starts without a KEK and only saving a key fails.

import {
  builtInEmbeddingsUrl,
  type DecisionEngineKeyDeps,
  type KnowledgeRetrievalDeps,
  type ProviderKeyTesters,
  type ReplyPreviewDeps,
  secretsVaultFromEnv,
} from '@weir/core';
import {
  ceilingCostMicroPence,
  type JevClient,
  jevClientFromEnv,
  keyTestersFromEnv,
  modelAdapterFactoryFromEnv,
  modelProviderMode,
  priceBookFrom,
} from '@weir/providers';

let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
let testers: ProviderKeyTesters | undefined;

export function providerKeyDeps() {
  vault ??= secretsVaultFromEnv(process.env);
  testers ??= keyTestersFromEnv(process.env);
  return { vault, keyTesters: testers };
}

let jev: JevClient | undefined;

/**
 * D-309: Jev's key test and model list (`GET /v1/models`, or the deterministic fake with
 * WEIR_MODEL_PROVIDERS=fake outside production) and the same vault that seals its key.
 */
export function decisionEngineKeyDeps(): DecisionEngineKeyDeps {
  vault ??= secretsVaultFromEnv(process.env);
  jev ??= jevClientFromEnv(process.env);
  return { vault, jev };
}

let retrieval: KnowledgeRetrievalDeps | undefined;

/**
 * The Knowledge page's Test retrieval (T3.7, D-122): the same vault, and the model adapters (or
 * the fakes with WEIR_MODEL_PROVIDERS=fake outside production) to embed the question with.
 */
export function knowledgeRetrievalDeps(): KnowledgeRetrievalDeps {
  vault ??= secretsVaultFromEnv(process.env);
  retrieval ??= {
    vault,
    adapters: modelAdapterFactoryFromEnv(process.env),
    fakeProviders: modelProviderMode(process.env) === 'fake',
    embeddingsUrl: builtInEmbeddingsUrl(process.env),
  };
  return retrieval;
}

let preview: ReplyPreviewDeps | undefined;

/**
 * "How this sounds" (D-232): the same vault and model adapters, each call priced with the price
 * list the service read. An unpriced model is charged at the highest chat price (D-129), so a
 * preview never counts as free against the agent's daily budget.
 */
export function replyPreviewDeps(): ReplyPreviewDeps {
  vault ??= secretsVaultFromEnv(process.env);
  if (!preview) {
    const factory = modelAdapterFactoryFromEnv(process.env);
    preview = {
      vault,
      fakeProviders: modelProviderMode(process.env) === 'fake',
      adapters: (provider, { apiKey, endpoint, priceRows }) => {
        const prices = priceBookFrom(priceRows);
        const adapter = factory(provider, { apiKey, ...(endpoint ? { endpoint } : {}), prices });
        return {
          async complete(request) {
            const result = await adapter.complete(request);
            const cost = result.costMicroPence ?? ceilingCostMicroPence(prices, result.usage) ?? 0;
            return {
              ...(result.text === undefined ? {} : { text: result.text }),
              usage: result.usage,
              costMicroPence: cost,
            };
          },
        };
      },
    };
  }
  return preview;
}
