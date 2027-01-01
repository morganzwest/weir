import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/**
 * Span attributes that hold an address. Weir's own spans carry the route pattern instead; these come
 * from Next.js, which also puts the address in the name of its `fetch` spans.
 */
const ADDRESS_ATTRIBUTES = ['http.target', 'http.url', 'url.full', 'url.path', 'next.span_name'];

/**
 * An address without its query string and the last part of an invitation link, as in Caddy's logs
 * (infra/compose/Caddyfile). Route patterns such as `/invite/[token]` stay as they are.
 */
export const shortAddress = (address: string): string =>
  address.replace(/\?.*/s, '?REDACTED').replace(/\/invite\/(?!\[)[^/?\s]+/g, '/invite/REDACTED');

function withShortAddress(span: ReadableSpan): ReadableSpan {
  const attributes = { ...span.attributes };
  for (const key of ADDRESS_ATTRIBUTES) {
    const value = attributes[key];
    if (typeof value === 'string') attributes[key] = shortAddress(value);
  }
  // The span itself stays unchanged: other processors may still hold it.
  return Object.create(span, {
    name: { value: shortAddress(span.name), enumerable: true },
    attributes: { value: attributes, enumerable: true },
  });
}

/** Wraps an exporter so that every address leaves this process shortened. */
export function withShortAddresses(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, done) => exporter.export(spans.map(withShortAddress), done),
    forceFlush: async () => exporter.forceFlush?.(),
    shutdown: () => exporter.shutdown(),
  };
}
