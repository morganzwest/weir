// Jev client (D-309): TypeSafe's decision model over plain HTTPS.
//
//   GET  https://api.typesafe.ai/v1/models     list the models (the key test before saving)
//   POST https://api.typesafe.ai/v1/systemone  ask typed questions about a state
//
// Auth is `Authorization: Bearer <key>`. Requests and responses are checked with zod. Failures
// become a JevError with fixed copy: 401 and 403 are an invalid key, 429 a rate limit (retryable,
// with Retry-After), 5xx and network failures an outage (retryable), 400 and 422 a bad request
// (not retryable), a time-out retryable, and an answer that does not fit the schema an unreadable
// answer. Nothing is logged: never the state, the instructions, the answers or the key. The key
// travels only in a header, never in a URL. The side-effect key goes as `Idempotency-Key`; the API
// does not document it, and asking is read-only, so a retry that is answered twice costs tokens
// only.

import {
  JEV_API_BASE_URL,
  JEV_API_LIMITS,
  type JevAnswer,
  type JevModelInfo,
  type JevQuestions,
  type JevState,
  type JevUsage,
  jevAskRequestSchema,
  jevAskResponseSchema,
  jevCostMicroPence,
  jevModelsResponseSchema,
  ProviderError,
  toJevAnswer,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { parseRetryAfter } from './errors';
import { modelProviderMode } from './fake';
import { fetchTransport, type Transport } from './transport';

export const JEV_ERROR_KINDS = [
  'auth',
  'rate_limit',
  'unavailable',
  'bad_request',
  'timeout',
  'invalid_response',
] as const;
export type JevErrorKind = (typeof JEV_ERROR_KINDS)[number];

const RETRYABLE: Readonly<Record<JevErrorKind, boolean>> = {
  auth: false,
  rate_limit: true,
  unavailable: true,
  bad_request: false,
  timeout: true,
  invalid_response: true,
};

export const JEV_ERROR_COPY: Readonly<Record<JevErrorKind, string>> = {
  auth: 'Jev refused the API key. Check it in Settings > Model providers.',
  rate_limit: 'Jev is limiting requests right now. Try again in a moment.',
  unavailable: 'Jev is unavailable right now. Try again in a moment.',
  bad_request: 'Jev refused the request. Check the questions and the data sent.',
  timeout: 'Jev did not answer in time. Try again in a moment.',
  invalid_response: 'Jev sent an answer Weir could not read. Try again in a moment.',
};

/** A Jev call failed. The message is fixed copy, safe to show and store. */
export class JevError extends ProviderError {
  readonly kind: JevErrorKind;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    kind: JevErrorKind,
    options: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(JEV_ERROR_COPY[kind], options.cause === undefined ? {} : { cause: options.cause });
    this.kind = kind;
    this.retryable = RETRYABLE[kind];
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export const isJevError = (value: unknown): value is JevError => value instanceof JevError;

export function jevErrorKindForStatus(status: number): JevErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'unavailable';
  return 'bad_request';
}

export interface JevAskInput {
  apiKey: string;
  model: string;
  state: JevState;
  questions: JevQuestions;
  signal?: AbortSignal;
  /** `runId:nodeId:firstAttempt` (flow steps) or `turn:<id>:jev` (agent turns). */
  idempotencyKey?: string;
}

export interface JevAskResult {
  /** The versioned model that answered, for example `jev-1.14.0`. */
  model: string;
  /** Answers by question name: type, value and confidence. */
  answers: Record<string, JevAnswer>;
  usage: JevUsage;
}

/** What the engine and the services need from Jev (D-309). */
export interface JevClient {
  /** `GET /v1/models`: the key test before saving, and the models to offer. */
  listModels(apiKey: string, options?: { signal?: AbortSignal }): Promise<JevModelInfo[]>;
  /** `POST /v1/systemone`. */
  ask(input: JevAskInput): Promise<JevAskResult>;
}

export interface HttpJevClientOptions {
  transport?: Transport;
  baseUrl?: string;
  timeoutMs?: number;
  now?: () => Date;
}

const systemClock = () => new Date();

/** The real Jev client. */
export function httpJevClient(options: HttpJevClientOptions = {}): JevClient {
  const send = options.transport ?? fetchTransport;
  const base = (options.baseUrl ?? JEV_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? JEV_API_LIMITS.timeoutMs;
  const now = options.now ?? systemClock;

  async function request(
    operation: 'models' | 'ask',
    path: string,
    apiKey: string,
    init: { method: 'GET' | 'POST'; body?: string; headers?: Record<string, string> },
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return span(`jev.${operation}`, { 'weir.provider': 'jev' }, async (s) => {
      let response: Response;
      try {
        response = await send(`${base}${path}`, {
          method: init.method,
          headers: {
            accept: 'application/json',
            'user-agent': 'Weir',
            authorization: `Bearer ${apiKey}`,
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...init.headers,
          },
          ...(init.body ? { body: init.body } : {}),
          signal: combined,
          redirect: 'error',
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        // The caller's own abort is not Jev's fault: let it through as it is.
        if (signal?.aborted) throw error;
        throw new JevError(name === 'TimeoutError' || timeout.aborted ? 'timeout' : 'unavailable', {
          cause: error instanceof Error ? { name: error.name } : undefined,
        });
      }
      s.setAttribute('http.response.status_code', response.status);
      if (!response.ok) {
        // The body can echo the request (the state): never read into messages or logs.
        await response.body?.cancel();
        const kind = jevErrorKindForStatus(response.status);
        const retryAfterMs =
          kind === 'rate_limit'
            ? parseRetryAfter(response.headers.get('retry-after'), now())
            : undefined;
        throw new JevError(kind, {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      try {
        return (await response.json()) as unknown;
      } catch {
        throw new JevError('invalid_response', { status: response.status });
      }
    });
  }

  return {
    async listModels(apiKey, opts = {}) {
      const body = await request('models', '/v1/models', apiKey, { method: 'GET' }, opts.signal);
      const parsed = jevModelsResponseSchema.safeParse(body);
      if (!parsed.success) throw new JevError('invalid_response');
      return parsed.data.models.map((m) => ({
        name: m.name,
        description: m.description ?? null,
        releaseDate: m.release_date ?? null,
      }));
    },

    async ask(input) {
      const payload = jevAskRequestSchema.safeParse({
        model: input.model,
        state: input.state,
        questions: input.questions,
      });
      if (!payload.success) throw new JevError('bad_request');
      const body = await request(
        'ask',
        '/v1/systemone',
        input.apiKey,
        {
          method: 'POST',
          body: JSON.stringify(payload.data),
          ...(input.idempotencyKey ? { headers: { 'idempotency-key': input.idempotencyKey } } : {}),
        },
        input.signal,
      );
      const parsed = jevAskResponseSchema.safeParse(body);
      if (!parsed.success) throw new JevError('invalid_response');
      const answers: Record<string, JevAnswer> = {};
      for (const name of Object.keys(payload.data.questions)) {
        const answer = parsed.data.answers[name];
        if (!answer) continue;
        // Only answers of the asked type count; anything else is an unreadable answer.
        if (answer.type !== payload.data.questions[name]?.type) {
          throw new JevError('invalid_response');
        }
        answers[name] = toJevAnswer(answer);
      }
      const { input_tokens: tokensIn, output_tokens: tokensOut } = parsed.data.usage;
      return {
        model: parsed.data.model,
        answers,
        usage: {
          model: parsed.data.model,
          tokensIn,
          tokensOut,
          costMicroPence: jevCostMicroPence(tokensIn),
        },
      };
    },
  };
}

/**
 * A deterministic Jev for WEIR_MODEL_PROVIDERS=fake (local development, end-to-end tests): every
 * key that is not `invalid` works; yes or no answers 0.8, a choice picks the first option, a
 * score the middle level; usage counts the request's characters / 4.
 */
export function fakeJevClient(): JevClient {
  return {
    async listModels(apiKey) {
      if (apiKey.includes('invalid')) throw new JevError('auth', { status: 401 });
      return [
        { name: 'jev-latest', description: 'The latest Jev', releaseDate: null },
        { name: 'jev-preview', description: 'The next Jev, in preview', releaseDate: null },
        { name: 'jev-1.14.0', description: null, releaseDate: '2026-11-01' },
        { name: 'jev-1.13.0', description: null, releaseDate: '2026-09-15' },
      ];
    },
    async ask(input) {
      if (input.apiKey.includes('invalid')) throw new JevError('auth', { status: 401 });
      const answers: Record<string, JevAnswer> = {};
      for (const [name, q] of Object.entries(input.questions)) {
        if (q.type === 'noul') answers[name] = { type: 'noul', noul: 0.8, confidence: 0.8 };
        else if (q.type === 'choice') {
          answers[name] = {
            type: 'choice',
            choice: Object.keys(q.criteria)[0] ?? 'other',
            confidence: 0.7,
          };
        } else {
          answers[name] = {
            type: 'score',
            score: Math.ceil(q.criteria.length / 2),
            confidence: 0.6,
          };
        }
      }
      const chars = JSON.stringify({ state: input.state, questions: input.questions }).length;
      const tokensIn = Math.ceil(chars / 4);
      const model = input.model === 'jev-latest' ? 'jev-1.14.0' : input.model;
      return {
        model,
        answers,
        usage: { model, tokensIn, tokensOut: 0, costMicroPence: jevCostMicroPence(tokensIn) },
      };
    },
  };
}

/** The Jev client this process uses: the fake when WEIR_MODEL_PROVIDERS=fake, else the real one. */
export function jevClientFromEnv(env: Readonly<Record<string, string | undefined>>): JevClient {
  return modelProviderMode(env) === 'fake' ? fakeJevClient() : httpJevClient();
}
