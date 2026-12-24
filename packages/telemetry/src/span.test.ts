import { SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import type { DestinationStream } from 'pino';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { initTelemetry } from './init';
import { createLogger } from './logger';
import { REDACTED } from './redact';
import { span, toSpanAttributes } from './span';
import { getWeirContext } from './weir-context';

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor({ exporter });
const telemetry = initTelemetry('weir-test', {
  serviceVersion: '1.2.3',
  spanProcessors: [processor],
  metricReaders: [],
});

afterAll(() => telemetry.shutdown());
beforeEach(() => exporter.reset());

// Export waits for async resource detection, so flush before reading.
const finished = async () => {
  await processor.forceFlush();
  return exporter.getFinishedSpans();
};

describe('initTelemetry', () => {
  it('sets service.name and service.version on the resource', async () => {
    await span('resource.check', {}, () => undefined);
    expect((await finished())[0]?.resource.attributes).toMatchObject({
      'service.name': 'weir-test',
      'service.version': '1.2.3',
    });
  });

  it('returns the first instance when called again', () => {
    expect(initTelemetry('weir-test')).toBe(telemetry);
  });
});

describe('span', () => {
  it('records a span with weir.* attributes and returns the callback result', async () => {
    const result = await span(
      'gateway.publish',
      { workspaceId: 'ws_1', eventId: 'evt_1', 'weir.check': 'schema' },
      () => 'ok',
    );
    expect(result).toBe('ok');
    const [recorded] = await finished();
    expect(recorded?.name).toBe('gateway.publish');
    expect(recorded?.attributes).toEqual({
      'weir.workspace_id': 'ws_1',
      'weir.event_id': 'evt_1',
      'weir.check': 'schema',
    });
    expect(recorded?.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('censors attributes named after personal data or secrets', async () => {
    await span(
      'provider.call',
      { 'guest.email': 'a@b.com', 'http.authorization': 'x', 'llm.model': 'm' },
      () => undefined,
    );
    expect((await finished())[0]?.attributes).toEqual({
      'guest.email': REDACTED,
      'http.authorization': REDACTED,
      'llm.model': 'm',
    });
  });

  it('records errors, marks the span as failed and rethrows', async () => {
    await expect(
      span('run.advance', { runId: 'run_1' }, async () => {
        throw new Error('step failed');
      }),
    ).rejects.toThrow('step failed');
    const [recorded] = await finished();
    expect(recorded?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'step failed' });
    expect(recorded?.events.map((event) => event.name)).toContain('exception');
    expect(recorded?.ended).toBe(true);
  });

  it('nests spans and scopes weir context to the callback', async () => {
    await span('outer', { orgId: 'org_1' }, async () => {
      await span('inner', { runId: 'run_1' }, () => {
        expect(getWeirContext()).toEqual({ orgId: 'org_1', runId: 'run_1' });
      });
    });
    const spans = await finished();
    const inner = spans.find((s) => s.name === 'inner');
    const outer = spans.find((s) => s.name === 'outer');
    expect(inner).toBeDefined();
    expect(outer).toBeDefined();
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
    expect(inner?.spanContext().traceId).toBe(outer?.spanContext().traceId);
    expect(getWeirContext()).toEqual({});
  });

  it('exposes the active span to the callback', async () => {
    await span('active', {}, (active) => {
      expect(trace.getActiveSpan()).toBe(active);
    });
  });
});

describe('logger inside a span', () => {
  it('adds trace_id, span_id and weir.* fields', async () => {
    const chunks: string[] = [];
    const destination: DestinationStream = { write: (chunk: string) => chunks.push(chunk) };
    const logger = createLogger({ serviceName: 'weir-test', destination });

    await span('logged', { correlationId: 'cor_1' }, () =>
      logger.info({ email: 'a@b.com' }, 'inside'),
    );

    const line = JSON.parse(chunks[0] ?? '{}') as Record<string, unknown>;
    const recorded = (await finished())[0];
    expect(line).toMatchObject({
      trace_id: recorded?.spanContext().traceId,
      span_id: recorded?.spanContext().spanId,
      trace_flags: '01',
      'weir.correlation_id': 'cor_1',
      email: REDACTED,
    });
  });
});

describe('toSpanAttributes', () => {
  it('ignores undefined values and non-string weir keys', () => {
    expect(toSpanAttributes({ runId: undefined, 'step.attempt': 2 })).toEqual({
      weir: {},
      attributes: { 'step.attempt': 2 },
    });
  });
});
