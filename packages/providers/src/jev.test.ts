import { describe, expect, it, vi } from 'vitest';
import { httpJevClient, JevError } from './jev';
import type { Transport } from './transport';

const KEY = 'tsk_live_secret_key_1234';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const answered = {
  model: 'jev-1.14.0',
  answers: {
    is_urgent: { type: 'noul', noul: 0.91 },
    department: {
      type: 'choice',
      choice: 'rooms',
      confidence: 0.82,
      probabilities: { rooms: 0.82, billing: 0.18 },
    },
    severity: {
      type: 'score',
      score: 2,
      confidence: 0.64,
      legend: ['low', 'mid', 'high'],
      probabilities: [0.1, 0.64, 0.26],
    },
  },
  usage: { input_tokens: 1500, output_tokens: 9 },
};

const questions = {
  is_urgent: { type: 'noul' as const, instructions: 'Is it urgent?' },
  department: {
    type: 'choice' as const,
    criteria: { rooms: 'Room questions', billing: 'Money questions' },
  },
  severity: { type: 'score' as const, criteria: ['low', 'mid', 'high'] },
};

function recording(response: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const transport: Transport = async (url, init) => {
    calls.push({ url, init });
    return response();
  };
  return { calls, transport };
}

describe('Jev client (D-309)', () => {
  it('asks with the key in a header and reads every answer type with usage and cost', async () => {
    const { calls, transport } = recording(() => json(200, answered));
    const client = httpJevClient({ transport });
    const result = await client.ask({
      apiKey: KEY,
      model: 'jev-latest',
      state: { topic: 'leak in room 12' },
      questions,
      idempotencyKey: 'run_1:n2:1',
    });
    expect(result.model).toBe('jev-1.14.0');
    expect(result.answers).toEqual({
      is_urgent: { type: 'noul', noul: 0.91, confidence: 0.91 },
      department: { type: 'choice', choice: 'rooms', confidence: 0.82 },
      severity: { type: 'score', score: 2, confidence: 0.64 },
    });
    expect(result.usage).toEqual({
      model: 'jev-1.14.0',
      tokensIn: 1500,
      tokensOut: 9,
      costMicroPence: 5040,
    });
    const [call] = calls;
    expect(call?.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(call?.url).not.toContain(KEY);
    const headers = call?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers['idempotency-key']).toBe('run_1:n2:1');
    expect(call?.init.redirect).toBe('error');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      model: 'jev-latest',
      state: { topic: 'leak in room 12' },
      questions,
    });
  });

  it('lists models as the key test', async () => {
    const { calls, transport } = recording(() =>
      json(200, {
        models: [
          { name: 'jev-latest', description: 'Latest', release_date: '2026-11-01' },
          { name: 'jev-1.14.0' },
        ],
      }),
    );
    const models = await httpJevClient({ transport }).listModels(KEY);
    expect(models).toEqual([
      { name: 'jev-latest', description: 'Latest', releaseDate: '2026-11-01' },
      { name: 'jev-1.14.0', description: null, releaseDate: null },
    ]);
    expect(calls[0]?.url).toBe('https://api.typesafe.ai/v1/models');
    expect(calls[0]?.init.method).toBe('GET');
  });

  it.each([
    [401, 'auth', false],
    [403, 'auth', false],
    [400, 'bad_request', false],
    [422, 'bad_request', false],
    [500, 'unavailable', true],
    [503, 'unavailable', true],
  ] as const)(
    'maps HTTP %i to %s (retryable %s) without reading the body',
    async (status, kind, retryable) => {
      const echoed = { detail: 'state: {"guest":"Ana Silva"}' };
      const { transport } = recording(() => json(status, echoed));
      const error = await httpJevClient({ transport })
        .ask({ apiKey: KEY, model: 'jev-latest', state: 'x', questions })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JevError);
      expect((error as JevError).kind).toBe(kind);
      expect((error as JevError).retryable).toBe(retryable);
      expect((error as JevError).status).toBe(status);
      expect((error as Error).message).not.toContain('Ana');
      expect((error as Error).message).not.toContain(KEY);
    },
  );

  it('maps 429 to a retryable rate limit with Retry-After', async () => {
    const { transport } = recording(() => json(429, {}, { 'retry-after': '7' }));
    const error = (await httpJevClient({ transport })
      .listModels(KEY)
      .catch((e: unknown) => e)) as JevError;
    expect(error.kind).toBe('rate_limit');
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBe(7000);
  });

  it('times out as a retryable time-out', async () => {
    const transport: Transport = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })),
        );
      });
    const error = (await httpJevClient({ transport, timeoutMs: 20 })
      .ask({ apiKey: KEY, model: 'jev-latest', state: 'x', questions })
      .catch((e: unknown) => e)) as JevError;
    expect(error.kind).toBe('timeout');
    expect(error.retryable).toBe(true);
  });

  it('refuses an answer that does not fit the schema or the question type', async () => {
    for (const body of [
      { model: 'jev-1.14.0', answers: { is_urgent: { type: 'noul', noul: 2 } }, usage: {} },
      {
        model: 'jev-1.14.0',
        answers: { is_urgent: { type: 'choice', choice: 'a', confidence: 0.5 } },
        usage: { input_tokens: 1, output_tokens: 0 },
      },
      'not json',
    ]) {
      const { transport } = recording(() =>
        typeof body === 'string' ? new Response(body, { status: 200 }) : json(200, body),
      );
      const error = (await httpJevClient({ transport })
        .ask({ apiKey: KEY, model: 'jev-latest', state: 'x', questions })
        .catch((e: unknown) => e)) as JevError;
      expect(error.kind).toBe('invalid_response');
    }
  });

  it('refuses a request outside the schema before sending it', async () => {
    const send = vi.fn<Transport>();
    const error = (await httpJevClient({ transport: send })
      .ask({
        apiKey: KEY,
        model: 'gpt-5',
        state: 'x',
        questions,
      })
      .catch((e: unknown) => e)) as JevError;
    expect(error.kind).toBe('bad_request');
    expect(send).not.toHaveBeenCalled();
  });

  it('a network failure is a retryable outage', async () => {
    const transport: Transport = async () => {
      throw new TypeError('fetch failed');
    };
    const error = (await httpJevClient({ transport })
      .listModels(KEY)
      .catch((e: unknown) => e)) as JevError;
    expect(error.kind).toBe('unavailable');
    expect(error.retryable).toBe(true);
  });
});
