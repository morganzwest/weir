// Aircall Public API client (D-351): check credentials, create and delete Weir's webhook, verify
// the webhook token, and run the built-in actions (comment on a call, tag a call, create or update
// a contact, show an insight card). Basic auth with the API ID and token; egress only to
// api.aircall.io, no redirects (http.ts). No database: core and the engine open the credentials.
//
// Aircall has no idempotency keys, so every action that writes looks first and repeating a call
// (a step's retry, an agent's repeated tool call) changes nothing more:
// - comment_call: the note ends with "Weir ref <hash of the key>"; the call's notes are read for
//   that ref before adding one.
// - tag_call: the call's tags are read first; the tag is added with the call's current tags.
// - upsert_contact: the contact is searched by phone number first, then updated or created.
// - insight_card: not repeat-safe (a card shown again shows twice), harmless and never retried
//   after it may have reached Aircall.
// Failures are AircallActionError with fixed copy: never Aircall's words or a value.

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AIRCALL_ACTION_DEFINITIONS,
  AIRCALL_API_ORIGIN,
  AIRCALL_COPY,
  AIRCALL_LIMITS,
  AIRCALL_WEBHOOK_EVENTS,
  type AircallActionName,
} from '@weir/schemas';
import { type CallOptions, callJson, IntegrationHttpError } from './http';

const LABEL = 'Aircall';

export interface AircallCredentials {
  apiId: string;
  apiToken: string;
}

export interface AircallOptions extends CallOptions {
  /** Tests only. */
  baseUrl?: string;
}

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const idStr = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : typeof value === 'string' && /^\d{1,20}$/.test(value.trim())
      ? value.trim()
      : null;

interface Request {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
}

/** `Authorization: Basic base64(api_id:api_token)`, as Aircall documents. */
export function aircallAuthorization(credentials: AircallCredentials): string {
  return `Basic ${Buffer.from(`${credentials.apiId}:${credentials.apiToken}`, 'utf8').toString('base64')}`;
}

function call(
  credentials: AircallCredentials,
  request: Request,
  options: AircallOptions,
): Promise<unknown> {
  return callJson(
    {
      method: request.method,
      url: `${options.baseUrl ?? AIRCALL_API_ORIGIN}${request.path}`,
      headers: { authorization: aircallAuthorization(credentials) },
      ...(request.body === undefined ? {} : { body: request.body }),
    },
    LABEL,
    options,
  );
}

// ---------------------------------------------------------------------------------------------
// Webhook token

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/**
 * Whether the token in an Aircall payload is the webhook's own, compared in constant time
 * (both sides hashed first, so their lengths never show).
 */
export function verifyAircallWebhookToken(expected: string, presented: unknown): boolean {
  if (typeof presented !== 'string' || presented.length === 0 || expected.length === 0) {
    return false;
  }
  return timingSafeEqual(digest(expected), digest(presented));
}

// ---------------------------------------------------------------------------------------------
// Connecting

export type AircallConnectErrorCode = 'refused' | 'rate_limited' | 'unavailable' | 'webhook';

/** A failed connect step, with fixed copy. */
export class AircallConnectError extends Error {
  override readonly name = 'AircallConnectError';
  readonly code: AircallConnectErrorCode;
  constructor(code: AircallConnectErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

function connectError(error: unknown, webhook = false): unknown {
  if (!(error instanceof IntegrationHttpError)) return error;
  if (error.code === 'unauthorized' || error.code === 'forbidden') {
    return new AircallConnectError('refused', AIRCALL_COPY.credentialsRefused, error);
  }
  if (error.code === 'rate_limited') {
    return new AircallConnectError('rate_limited', AIRCALL_COPY.rateLimited, error);
  }
  if (webhook) return new AircallConnectError('webhook', AIRCALL_COPY.webhookFailed, error);
  return new AircallConnectError('unavailable', AIRCALL_COPY.unreachable, error);
}

/**
 * Checks the API ID and token (`GET /v1/ping`) and reads the company's name (`GET /v1/company`,
 * null when Aircall does not give it to an API key). Throws AircallConnectError.
 */
export async function checkAircallCredentials(
  credentials: AircallCredentials,
  options: AircallOptions = {},
): Promise<{ companyName: string | null }> {
  try {
    await call(credentials, { method: 'GET', path: '/v1/ping' }, options);
  } catch (error) {
    throw connectError(error);
  }
  try {
    const body = obj(await call(credentials, { method: 'GET', path: '/v1/company' }, options));
    const name = obj(body.company).name;
    return {
      companyName: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : null,
    };
  } catch {
    return { companyName: null };
  }
}

export interface AircallWebhook {
  webhookId: string;
  /** The secret Aircall puts in every payload. Seal it; never log or return it. */
  token: string;
}

/** Creates Weir's webhook for `url` with the events Weir reads. Throws AircallConnectError. */
export async function createAircallWebhook(
  credentials: AircallCredentials,
  input: { url: string; name: string },
  options: AircallOptions = {},
): Promise<AircallWebhook> {
  let body: Record<string, unknown>;
  try {
    body = obj(
      await call(
        credentials,
        {
          method: 'POST',
          path: '/v1/webhooks',
          body: {
            custom_name: input.name.slice(0, 100),
            url: input.url,
            events: [...AIRCALL_WEBHOOK_EVENTS],
          },
        },
        options,
      ),
    );
  } catch (error) {
    throw connectError(error, true);
  }
  const webhook = obj(body.webhook);
  const webhookId =
    typeof webhook.webhook_id === 'string' && /^[0-9a-fA-F-]{8,64}$/.test(webhook.webhook_id)
      ? webhook.webhook_id
      : idStr(webhook.id);
  const token = typeof webhook.token === 'string' ? webhook.token : '';
  if (!webhookId || token.length === 0 || token.length > AIRCALL_LIMITS.credentialMax) {
    throw new AircallConnectError('webhook', AIRCALL_COPY.webhookFailed);
  }
  return { webhookId, token };
}

/**
 * Deletes Weir's webhook. A webhook Aircall no longer has counts as deleted; other failures throw
 * IntegrationHttpError (callers deleting a connection carry on regardless).
 */
export async function deleteAircallWebhook(
  credentials: AircallCredentials,
  webhookId: string,
  options: AircallOptions = {},
): Promise<void> {
  try {
    await call(
      credentials,
      { method: 'DELETE', path: `/v1/webhooks/${encodeURIComponent(webhookId)}` },
      options,
    );
  } catch (error) {
    if (error instanceof IntegrationHttpError && error.code === 'not_found') return;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Actions

export type AircallActionErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'missing_tag'
  | 'too_many_notes'
  | 'refused'
  | 'unauthorized'
  | 'rate_limited'
  | 'unavailable';

/** A failed action. The message is fixed copy; `retryable` says whether trying later can help. */
export class AircallActionError extends Error {
  override readonly name = 'AircallActionError';
  readonly code: AircallActionErrorCode;
  readonly retryable: boolean;
  /** The request may have reached Aircall (a write may have happened). */
  readonly maybeApplied: boolean;
  readonly status: number | null;

  constructor(
    code: AircallActionErrorCode,
    message: string,
    extra: { status?: number | null; maybeApplied?: boolean; cause?: unknown } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.code = code;
    this.retryable = code === 'rate_limited' || code === 'unavailable';
    this.maybeApplied = extra.maybeApplied ?? false;
    this.status = extra.status ?? null;
  }
}

export interface AircallActionContext {
  /** The call's side-effect key (`runId:nodeId:firstAttempt`, or an agent turn's key). */
  idempotencyKey: string;
}

/**
 * The key that names one call across its retries: a flow step's key without its attempt, so a
 * retry of a write that reached Aircall finds what the first attempt did.
 */
export function aircallCallRef(idempotencyKey: string, action: AircallActionName): string {
  const base = /^run_[0-9a-z]+:[^:]+:\d+$/.test(idempotencyKey)
    ? idempotencyKey.replace(/:\d+$/, '')
    : idempotencyKey;
  return createHash('sha256').update(`aircall\n${action}\n${base}`).digest('hex');
}

/** The marker Weir ends its notes with, so a repeated call finds the note it added. */
export const aircallNoteMarker = (ref: string): string => `Weir ref ${ref.slice(0, 16)}`;

const invalid = (field: string) =>
  new AircallActionError('invalid_argument', AIRCALL_COPY.invalidArgument(field));

const text = (value: unknown, max: number): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : null;
};

function required(args: Record<string, unknown>, field: string, max: number): string {
  const value = text(args[field], max);
  if (!value) throw invalid(field);
  return value;
}

function callIdOf(args: Record<string, unknown>): string {
  const value = idStr(args.call);
  if (!value) throw invalid('call');
  return value;
}

const PHONE = /^\+?[0-9 ().-]{4,40}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

function httpsLink(value: unknown, field: string): string | null {
  const link = text(value, 2000);
  if (link === null) return null;
  try {
    const url = new URL(link);
    if (url.protocol === 'https:') return url.toString();
  } catch {
    // falls through
  }
  throw invalid(field);
}

/** Aircall's failure as fixed copy. */
function actionError(error: unknown, write: boolean, missing: string): unknown {
  if (!(error instanceof IntegrationHttpError)) return error;
  const extra = {
    status: error.status,
    maybeApplied: write && error.code === 'unavailable',
    cause: error,
  };
  switch (error.code) {
    case 'unauthorized':
    case 'forbidden':
      // Aircall answers 403 for an API key it does not accept.
      return new AircallActionError('unauthorized', AIRCALL_COPY.credentialsRefused, extra);
    case 'not_found':
      return new AircallActionError('not_found', missing, extra);
    case 'rate_limited':
      return new AircallActionError('rate_limited', AIRCALL_COPY.rateLimited, extra);
    case 'unavailable':
      return new AircallActionError('unavailable', AIRCALL_COPY.unavailable, extra);
    default:
      return new AircallActionError('refused', AIRCALL_COPY.refused, extra);
  }
}

async function attempt<T>(
  run: () => Promise<T>,
  write: boolean,
  missing: string = AIRCALL_COPY.missingCall,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw actionError(error, write, missing);
  }
}

async function readCall(
  credentials: AircallCredentials,
  callId: string,
  options: AircallOptions,
): Promise<Record<string, unknown>> {
  const body = await attempt(
    () => call(credentials, { method: 'GET', path: `/v1/calls/${callId}` }, options),
    false,
  );
  return obj(obj(body).call);
}

async function commentCall(
  credentials: AircallCredentials,
  args: Record<string, unknown>,
  ctx: AircallActionContext,
  options: AircallOptions,
): Promise<Record<string, unknown>> {
  const callId = callIdOf(args);
  const note = required(args, 'note', AIRCALL_LIMITS.commentMax);
  const marker = aircallNoteMarker(aircallCallRef(ctx.idempotencyKey, 'comment_call'));
  const current = arr((await readCall(credentials, callId, options)).comments);
  const contents = current.map((c) => obj(c).content);
  if (contents.some((c) => typeof c === 'string' && c.includes(marker))) {
    return { callId, added: false };
  }
  if (current.length >= 5) {
    throw new AircallActionError('too_many_notes', AIRCALL_COPY.tooManyNotes);
  }
  await attempt(
    () =>
      call(
        credentials,
        {
          method: 'POST',
          path: `/v1/calls/${callId}/comments`,
          body: { content: `${note}\n\n${marker}` },
        },
        options,
      ),
    true,
  );
  return { callId, added: true };
}

/** A tag's ID from its ID or its name (case and spaces ignored), through `GET /v1/tags`. */
async function tagIdOf(
  credentials: AircallCredentials,
  tag: string,
  options: AircallOptions,
): Promise<string> {
  const asId = idStr(tag);
  if (asId) return asId;
  const wanted = tag.trim().toLowerCase();
  for (let page = 1; page <= 10; page += 1) {
    const body = obj(
      await attempt(
        () =>
          call(credentials, { method: 'GET', path: `/v1/tags?per_page=50&page=${page}` }, options),
        false,
      ),
    );
    for (const item of arr(body.tags)) {
      const name = obj(item).name;
      const id = idStr(obj(item).id);
      if (id && typeof name === 'string' && name.trim().toLowerCase() === wanted) return id;
    }
    if (!obj(body.meta).next_page_link) break;
  }
  throw new AircallActionError('missing_tag', AIRCALL_COPY.missingTag);
}

async function tagCall(
  credentials: AircallCredentials,
  args: Record<string, unknown>,
  _ctx: AircallActionContext,
  options: AircallOptions,
): Promise<Record<string, unknown>> {
  const callId = callIdOf(args);
  const tag = required(args, 'tag', 200);
  const tagId = await tagIdOf(credentials, tag, options);
  const current = arr((await readCall(credentials, callId, options)).tags)
    .map((t) => idStr(obj(t).id))
    .filter((id): id is string => id !== null);
  if (current.includes(tagId)) return { callId, tagId, tagged: false };
  await attempt(
    () =>
      call(
        credentials,
        {
          method: 'POST',
          path: `/v1/calls/${callId}/tags`,
          // The call's tags and the new one: right whether Aircall adds or replaces.
          body: { tags: [...current, tagId].map(Number) },
        },
        options,
      ),
    true,
    AIRCALL_COPY.missingTag,
  );
  return { callId, tagId, tagged: true };
}

async function upsertContact(
  credentials: AircallCredentials,
  args: Record<string, unknown>,
  _ctx: AircallActionContext,
  options: AircallOptions,
): Promise<Record<string, unknown>> {
  const phone = required(args, 'phone', 40);
  if (!PHONE.test(phone)) throw invalid('phone');
  const email = text(args.email, 320);
  if (email !== null && !EMAIL.test(email)) throw invalid('email');
  const fields: Record<string, string> = {};
  const put = (key: string, value: string | null) => {
    if (value !== null) fields[key] = value;
  };
  put('first_name', text(args.firstName, 255));
  put('last_name', text(args.lastName, 255));
  put('company_name', text(args.company, 255));
  put('information', text(args.information, 2000));

  const query = new URLSearchParams({ phone_number: phone, per_page: '1' });
  const found = obj(
    await attempt(
      () => call(credentials, { method: 'GET', path: `/v1/contacts/search?${query}` }, options),
      false,
    ),
  );
  const existing = idStr(obj(arr(found.contacts)[0]).id);
  if (existing) {
    if (Object.keys(fields).length > 0) {
      await attempt(
        () =>
          call(
            credentials,
            { method: 'POST', path: `/v1/contacts/${existing}`, body: fields },
            options,
          ),
        true,
      );
    }
    return { id: existing, created: false };
  }
  const created = obj(
    await attempt(
      () =>
        call(
          credentials,
          {
            method: 'POST',
            path: '/v1/contacts',
            body: {
              ...fields,
              phone_numbers: [{ label: 'Phone', value: phone }],
              ...(email ? { emails: [{ label: 'Email', value: email }] } : {}),
            },
          },
          options,
        ),
      true,
    ),
  );
  const id = idStr(obj(created.contact).id);
  if (!id) throw new AircallActionError('refused', AIRCALL_COPY.refused);
  return { id, created: true };
}

async function insightCard(
  credentials: AircallCredentials,
  args: Record<string, unknown>,
  _ctx: AircallActionContext,
  options: AircallOptions,
): Promise<Record<string, unknown>> {
  const callId = callIdOf(args);
  const title = required(args, 'title', AIRCALL_LIMITS.insightTextMax);
  const titleLink = httpsLink(args.link, 'link');
  const rawLines = args.lines ?? [];
  if (!Array.isArray(rawLines) || rawLines.length > AIRCALL_LIMITS.insightLinesMax) {
    throw invalid('lines');
  }
  const contents: Record<string, string>[] = [
    { type: 'title', text: title, ...(titleLink ? { link: titleLink } : {}) },
  ];
  for (const raw of rawLines) {
    const line = obj(raw);
    const value = text(line.text, AIRCALL_LIMITS.insightTextMax);
    if (!value) throw invalid('lines');
    const label = text(line.label, 100);
    const link = httpsLink(line.link, 'lines');
    contents.push({
      type: 'shortText',
      text: value,
      ...(label ? { label } : {}),
      ...(link ? { link } : {}),
    });
  }
  // Aircall refuses a card over 10 KB.
  if (Buffer.byteLength(JSON.stringify({ contents }), 'utf8') >= 10_000) throw invalid('lines');
  await attempt(
    () =>
      call(
        credentials,
        { method: 'POST', path: `/v1/calls/${callId}/insight_cards`, body: { contents } },
        options,
      ),
    true,
  ).catch((error: unknown) => {
    // 400 is a malformed card or a call that is no longer going on (Aircall's docs).
    if (error instanceof AircallActionError && error.code === 'refused' && error.status === 400) {
      throw new AircallActionError('refused', AIRCALL_COPY.callNotOngoing, {
        status: 400,
        cause: error,
      });
    }
    throw error;
  });
  return { callId, shown: true };
}

const RUNNERS: Readonly<
  Record<
    AircallActionName,
    (
      credentials: AircallCredentials,
      args: Record<string, unknown>,
      ctx: AircallActionContext,
      options: AircallOptions,
    ) => Promise<Record<string, unknown>>
  >
> = {
  comment_call: commentCall,
  tag_call: tagCall,
  upsert_contact: upsertContact,
  insight_card: insightCard,
};

/** Runs one Aircall action. Throws AircallActionError (fixed copy). */
export async function runAircallAction(
  credentials: AircallCredentials,
  action: AircallActionName,
  args: Record<string, unknown>,
  ctx: AircallActionContext,
  options: AircallOptions = {},
): Promise<Record<string, unknown>> {
  if (!(action in AIRCALL_ACTION_DEFINITIONS)) throw invalid('action');
  return RUNNERS[action](credentials, args, ctx, options);
}
