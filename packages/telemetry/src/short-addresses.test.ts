import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';
import { initTelemetry } from './init';
import { shortAddress } from './short-addresses';
import { getTracer } from './span';

const exported = vi.hoisted((): ReadableSpan[] => []);

vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class {
    export(spans: ReadableSpan[], done: (result: { code: number }) => void) {
      exported.push(...spans);
      done({ code: 0 });
    }
    shutdown() {
      return Promise.resolve();
    }
  },
}));

describe('shortAddress', () => {
  it.each([
    ['/verify-email?token=abc', '/verify-email?REDACTED'],
    ['/invite/abc', '/invite/REDACTED'],
    ['/invite/abc?from=mail', '/invite/REDACTED?REDACTED'],
    ['https://app.example.com/invite/abc', 'https://app.example.com/invite/REDACTED'],
    ['fetch GET https://api.example.com/a?b=c', 'fetch GET https://api.example.com/a?REDACTED'],
  ])('shortens %s', (address, short) => {
    expect(shortAddress(address)).toBe(short);
  });

  it.each(['/', '/acme/ws_1/runs', 'GET /invite/[token]', 'gateway.publish'])(
    'keeps %s',
    (text) => {
      expect(shortAddress(text)).toBe(text);
    },
  );
});

describe('initTelemetry', () => {
  it('exports spans with short addresses and everything else unchanged', async () => {
    const telemetry = initTelemetry('weir-test', { metricReaders: [] });
    const span = getTracer().startSpan('fetch GET https://api.example.com/a?b=c', {
      attributes: {
        'http.method': 'GET',
        'http.target': '/invite/abc?from=mail',
        'http.url': 'https://api.example.com/a?b=c',
        'next.span_name': 'fetch GET https://api.example.com/a?b=c',
      },
    });
    span.end();
    await telemetry.shutdown();

    expect(exported).toHaveLength(1);
    const [sent] = exported;
    expect(sent?.name).toBe('fetch GET https://api.example.com/a?REDACTED');
    expect(sent?.attributes).toEqual({
      'http.method': 'GET',
      'http.target': '/invite/REDACTED?REDACTED',
      'http.url': 'https://api.example.com/a?REDACTED',
      'next.span_name': 'fetch GET https://api.example.com/a?REDACTED',
    });
    expect(sent?.spanContext()).toEqual(span.spanContext());
    expect(sent?.ended).toBe(true);
    expect(sent?.resource.attributes['service.name']).toBe('weir-test');
  });
});
