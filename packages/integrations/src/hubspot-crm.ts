// HubSpot CRM write actions (D-243): create and update contacts and tickets, add notes and link
// records. One call per action, given a token; the engine opens the token and owns retries.
//
// Every create looks first, so repeating a call (a step's retry, an agent's repeated tool call)
// never makes a second record:
// - create_contact: contacts are unique by email; look the email up, create, and on a 409 look
//   again.
// - create_ticket: the ticket carries the call's Weir key in the unique `weir_key` property
//   (created on first use); look it up, create, and on a 409 look again.
// - add_note: the note ends with "Added by Weir, ref <hash of the key>"; the record's notes are
//   read for that ref before adding one.
// Updates and links are naturally safe to repeat. Failures are HubspotActionError with fixed copy:
// never HubSpot's words or a value, which may be personal data.

import { createHash } from 'node:crypto';
import {
  HUBSPOT_ACTION_COPY,
  HUBSPOT_ACTION_DEFINITIONS,
  HUBSPOT_ACTION_LIMITS,
  HUBSPOT_OBJECT_TYPES,
  HUBSPOT_RECORD_TYPES,
  HUBSPOT_TICKET_PRIORITIES,
  HUBSPOT_WEIR_KEY_PROPERTY,
  type HubspotActionName,
  type HubspotRecordType,
} from '@weir/schemas';
import { callJson, IntegrationHttpError } from './http';
import { HUBSPOT_API, type HubspotOptions } from './hubspot';

const LABEL = 'HubSpot';

/** HubSpot's own association type IDs (HUBSPOT_DEFINED). */
const NOTE_TO = { contact: 202, ticket: 228 } as const;
const TICKET_TO_CONTACT = 16;
/** HubSpot's object type IDs, for record links. */
const OBJECT_TYPE_IDS: Readonly<Record<HubspotRecordType, string>> = {
  contact: '0-1',
  company: '0-2',
  deal: '0-3',
  ticket: '0-5',
};
/** Help desk tickets: HubSpot's default pipeline and its first stage. */
const DEFAULT_PIPELINE = '0';
const DEFAULT_STAGE = '1';

export type HubspotActionErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'refused'
  | 'scope'
  | 'unauthorized'
  | 'rate_limited'
  | 'unavailable'
  | 'weir_key';

/** A failed action. The message is fixed copy; `retryable` says whether trying later can help. */
export class HubspotActionError extends Error {
  override readonly name = 'HubspotActionError';
  readonly code: HubspotActionErrorCode;
  readonly retryable: boolean;
  /** The request may have reached HubSpot (a create may have happened). */
  readonly maybeApplied: boolean;
  readonly status: number | null;

  constructor(
    code: HubspotActionErrorCode,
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

export interface HubspotActionContext {
  /** The call's side-effect key (`runId:nodeId:firstAttempt`, or an agent turn's key). */
  idempotencyKey: string;
  portalId: string;
  uiDomain: string;
  /** Epoch milliseconds (notes' timestamp; the caller's injected clock). */
  now: number;
}

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const idStr = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' && /^\d{1,30}$/.test(value)
      ? value
      : null;

/**
 * The key that names one call across its retries: a flow step's key without its attempt, so a
 * retry of a create that reached HubSpot finds what the first attempt made.
 */
export function hubspotCallRef(idempotencyKey: string, action: HubspotActionName): string {
  const base = /^run_[0-9a-z]+:[^:]+:\d+$/.test(idempotencyKey)
    ? idempotencyKey.replace(/:\d+$/, '')
    : idempotencyKey;
  return createHash('sha256').update(`${action}\n${base}`).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Arguments

const text = (value: unknown, max: number = HUBSPOT_ACTION_LIMITS.valueMax): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, max) : null;
};

const invalid = (field: string) =>
  new HubspotActionError('invalid_argument', HUBSPOT_ACTION_COPY.invalidArgument(field));

function required(args: Record<string, unknown>, field: string, max?: number): string {
  const value = text(args[field], max);
  if (!value) throw invalid(field);
  return value;
}

function recordId(args: Record<string, unknown>, field: string): string {
  const value = idStr(
    typeof args[field] === 'string' ? (args[field] as string).trim() : args[field],
  );
  if (!value) throw invalid(field);
  return value;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const PROPERTY_NAME = /^[a-z0-9_]{1,100}$/;

/** Extra properties: internal names, text values; Weir's own key is not for callers. */
function extraProperties(args: Record<string, unknown>): Record<string, string> {
  const raw = args.properties;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('properties');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > HUBSPOT_ACTION_LIMITS.propertiesMax) throw invalid('properties');
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!PROPERTY_NAME.test(name) || name === HUBSPOT_WEIR_KEY_PROPERTY)
      throw invalid('properties');
    if (value === null) {
      out[name] = '';
      continue;
    }
    if (typeof value === 'boolean') {
      out[name] = String(value);
      continue;
    }
    const v = text(value);
    if (v === null && value !== '') throw invalid('properties');
    out[name] = v ?? '';
  }
  return out;
}

/** Named fields win over `properties`; empty fields are left out. */
function withFields(
  base: Record<string, string>,
  fields: Record<string, string | null>,
): Record<string, string> {
  const out = { ...base };
  for (const [name, value] of Object.entries(fields)) if (value !== null) out[name] = value;
  return out;
}

function contactProperties(args: Record<string, unknown>): Record<string, string> {
  return withFields(extraProperties(args), {
    firstname: text(args.firstName, 200),
    lastname: text(args.lastName, 200),
    phone: text(args.phone, 100),
    company: text(args.company, 300),
  });
}

function priority(args: Record<string, unknown>): string | null {
  const value = text(args.priority, 10)?.toUpperCase() ?? null;
  if (value === null) return null;
  if (!(HUBSPOT_TICKET_PRIORITIES as readonly string[]).includes(value)) throw invalid('priority');
  return value;
}

function recordType(args: Record<string, unknown>, field: string): HubspotRecordType {
  const value = args[field];
  if (typeof value !== 'string' || !(HUBSPOT_RECORD_TYPES as readonly string[]).includes(value)) {
    throw invalid(field);
  }
  return value as HubspotRecordType;
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A note's text as HubSpot's rich text, one paragraph per line, then Weir's ref. */
export function hubspotNoteBody(body: string, ref: string): string {
  const paragraphs = body
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
  return `${paragraphs}<p>${noteMarker(ref)}</p>`;
}

const noteMarker = (ref: string) => `Added by Weir, ref ${ref.slice(0, 16)}`;

// ---------------------------------------------------------------------------------------------
// HTTP

interface Request {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  path: string;
  body?: unknown;
}

async function call(token: string, request: Request, options: HubspotOptions): Promise<unknown> {
  return callJson(
    {
      method: request.method,
      url: `${options.baseUrl ?? HUBSPOT_API}${request.path}`,
      headers: { authorization: `Bearer ${token}` },
      ...(request.body === undefined ? {} : { body: request.body }),
    },
    LABEL,
    options,
  );
}

/** HubSpot's failure as fixed copy. 401 stays an IntegrationHttpError so the broker can renew. */
function actionError(error: unknown, write: boolean, type?: string): unknown {
  if (!(error instanceof IntegrationHttpError)) return error;
  if (error.code === 'unauthorized') return error;
  const extra = {
    status: error.status,
    maybeApplied: write && error.code === 'unavailable',
    cause: error,
  };
  switch (error.code) {
    case 'forbidden':
      return new HubspotActionError(
        'scope',
        HUBSPOT_ACTION_COPY.scopeMissing(error.missingScope ?? 'needed'),
        extra,
      );
    case 'not_found':
      return new HubspotActionError(
        'not_found',
        HUBSPOT_ACTION_COPY.missingRecord(type ?? 'record'),
        extra,
      );
    case 'rate_limited':
      return new HubspotActionError('rate_limited', HUBSPOT_ACTION_COPY.rateLimited, extra);
    case 'unavailable':
      return new HubspotActionError('unavailable', HUBSPOT_ACTION_COPY.unavailable, extra);
    default:
      return new HubspotActionError('refused', HUBSPOT_ACTION_COPY.refused, extra);
  }
}

async function attempt<T>(run: () => Promise<T>, write: boolean, type?: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw actionError(error, write, type);
  }
}

const isConflict = (error: unknown) =>
  error instanceof IntegrationHttpError && error.status === 409;
const isMissing = (error: unknown) =>
  error instanceof IntegrationHttpError && error.code === 'not_found';

/** A record's ID by a unique property (`idProperty`), or null when there is none. */
async function findBy(
  token: string,
  type: HubspotRecordType,
  value: string,
  idProperty: string | null,
  options: HubspotOptions,
): Promise<string | null> {
  const query = new URLSearchParams({ properties: 'hs_object_id' });
  if (idProperty) query.set('idProperty', idProperty);
  try {
    const body = await call(
      token,
      {
        method: 'GET',
        path: `/crm/v3/objects/${HUBSPOT_OBJECT_TYPES[type]}/${encodeURIComponent(value)}?${query}`,
      },
      options,
    );
    return idStr(obj(body).id);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function createRecord(
  token: string,
  /** HubSpot's object type name (`contacts`, `tickets`, `notes`). */
  objectType: string,
  properties: Record<string, string>,
  associations: { id: string; typeId: number }[],
  options: HubspotOptions,
): Promise<string> {
  const body = await call(
    token,
    {
      method: 'POST',
      path: `/crm/v3/objects/${objectType}`,
      body: {
        properties,
        associations: associations.map((a) => ({
          to: { id: a.id },
          types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: a.typeId }],
        })),
      },
    },
    options,
  );
  const id = idStr(obj(body).id);
  if (!id) throw new HubspotActionError('refused', HUBSPOT_ACTION_COPY.refused);
  return id;
}

/** A contact's ID from its HubSpot ID or email address. */
async function contactId(
  token: string,
  value: string,
  field: string,
  options: HubspotOptions,
): Promise<string> {
  if (idStr(value)) return value;
  if (!EMAIL.test(value)) throw invalid(field);
  const found = await attempt(
    () => findBy(token, 'contact', value.toLowerCase(), 'email', options),
    false,
  );
  if (!found) {
    throw new HubspotActionError('not_found', HUBSPOT_ACTION_COPY.missingRecord('contact'));
  }
  return found;
}

/** Makes sure tickets have Weir's unique key property. */
async function ensureWeirKey(token: string, options: HubspotOptions): Promise<void> {
  try {
    await call(
      token,
      { method: 'GET', path: `/crm/v3/properties/tickets/${HUBSPOT_WEIR_KEY_PROPERTY}` },
      options,
    );
    return;
  } catch (error) {
    if (!isMissing(error)) throw actionError(error, false);
  }
  try {
    await call(
      token,
      {
        method: 'POST',
        path: '/crm/v3/properties/tickets',
        body: {
          name: HUBSPOT_WEIR_KEY_PROPERTY,
          label: 'Weir key',
          description: 'Set by Weir so a repeated call finds the ticket it created. Do not edit.',
          groupName: 'ticketinformation',
          type: 'string',
          fieldType: 'text',
          hasUniqueValue: true,
          formField: false,
        },
      },
      options,
    );
  } catch (error) {
    if (isConflict(error)) return;
    if (error instanceof IntegrationHttpError && error.code === 'unauthorized') throw error;
    if (error instanceof IntegrationHttpError && !error.retryable) {
      throw new HubspotActionError('weir_key', HUBSPOT_ACTION_COPY.weirKeyFailed, {
        status: error.status,
        cause: error,
      });
    }
    throw actionError(error, false);
  }
}

/** Notes on a record that carry `marker`. */
async function noteWithMarker(
  token: string,
  on: 'contact' | 'ticket',
  id: string,
  marker: string,
  options: HubspotOptions,
): Promise<string | null> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < 4 && ids.length < HUBSPOT_ACTION_LIMITS.notesScanMax; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (after) query.set('after', after);
    const body = obj(
      await call(
        token,
        {
          method: 'GET',
          path: `/crm/v4/objects/${HUBSPOT_OBJECT_TYPES[on]}/${id}/associations/notes?${query}`,
        },
        options,
      ),
    );
    for (const row of Array.isArray(body.results) ? body.results : []) {
      const noteId = idStr(obj(row).toObjectId);
      if (noteId) ids.push(noteId);
    }
    after =
      typeof obj(obj(body.paging).next).after === 'string'
        ? (obj(obj(body.paging).next).after as string)
        : null;
    if (!after) break;
  }
  if (ids.length === 0) return null;
  const body = obj(
    await call(
      token,
      {
        method: 'POST',
        path: '/crm/v3/objects/notes/batch/read',
        body: {
          properties: ['hs_note_body'],
          inputs: ids
            .slice(0, HUBSPOT_ACTION_LIMITS.notesScanMax)
            .map((noteId) => ({ id: noteId })),
        },
      },
      options,
    ),
  );
  for (const row of Array.isArray(body.results) ? body.results : []) {
    const note = obj(row);
    const noteBody = obj(note.properties).hs_note_body;
    if (typeof noteBody === 'string' && noteBody.includes(marker)) return idStr(note.id);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Actions

const recordUrl = (ctx: HubspotActionContext, type: HubspotRecordType, id: string) =>
  `https://${ctx.uiDomain}/contacts/${ctx.portalId}/record/${OBJECT_TYPE_IDS[type]}/${id}`;

async function createContact(
  token: string,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const email = required(args, 'email', 320).toLowerCase();
  if (!EMAIL.test(email)) throw invalid('email');
  const properties = { ...contactProperties(args), email };
  const existing = await attempt(() => findBy(token, 'contact', email, 'email', options), false);
  if (existing) return { id: existing, url: recordUrl(ctx, 'contact', existing), created: false };
  try {
    const id = await createRecord(token, HUBSPOT_OBJECT_TYPES.contact, properties, [], options);
    return { id, url: recordUrl(ctx, 'contact', id), created: true };
  } catch (error) {
    if (!isConflict(error)) throw actionError(error, true);
    // Made meanwhile (another call, or this one's earlier attempt).
    const found = await attempt(() => findBy(token, 'contact', email, 'email', options), false);
    if (!found) throw actionError(error, true);
    return { id: found, url: recordUrl(ctx, 'contact', found), created: false };
  }
}

async function updateContact(
  token: string,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const contact = required(args, 'contact', 320);
  const byEmail = !idStr(contact);
  if (byEmail && !EMAIL.test(contact)) throw invalid('contact');
  const properties = contactProperties(args);
  const query = byEmail ? '?idProperty=email' : '';
  const value = byEmail ? contact.toLowerCase() : contact;
  const body = await attempt(
    () =>
      Object.keys(properties).length === 0
        ? call(
            token,
            {
              method: 'GET',
              path: `/crm/v3/objects/contacts/${encodeURIComponent(value)}${query}${query ? '&' : '?'}properties=hs_object_id`,
            },
            options,
          )
        : call(
            token,
            {
              method: 'PATCH',
              path: `/crm/v3/objects/contacts/${encodeURIComponent(value)}${query}`,
              body: { properties },
            },
            options,
          ),
    true,
    'contact',
  );
  const id = idStr(obj(body).id) ?? (byEmail ? null : contact);
  if (!id) throw new HubspotActionError('refused', HUBSPOT_ACTION_COPY.refused);
  return { id, url: recordUrl(ctx, 'contact', id) };
}

async function createTicket(
  token: string,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const subject = required(args, 'subject', 1000);
  const ticketPriority = priority(args);
  const pipeline = text(args.pipeline, 100) ?? DEFAULT_PIPELINE;
  const stage = text(args.stage, 100) ?? (text(args.pipeline, 100) ? null : DEFAULT_STAGE);
  if (!stage) throw invalid('stage');
  const contactValue = text(args.contact, 320);
  const key = `weir-${hubspotCallRef(ctx.idempotencyKey, 'create_ticket').slice(0, 40)}`;
  const properties = withFields(extraProperties(args), {
    subject,
    content: text(args.content),
    hs_ticket_priority: ticketPriority,
    hs_pipeline: pipeline,
    hs_pipeline_stage: stage,
    [HUBSPOT_WEIR_KEY_PROPERTY]: key,
  });
  await ensureWeirKey(token, options);
  const existing = await attempt(
    () => findBy(token, 'ticket', key, HUBSPOT_WEIR_KEY_PROPERTY, options),
    false,
  );
  if (existing) return { id: existing, url: recordUrl(ctx, 'ticket', existing), created: false };
  const contact = contactValue ? await contactId(token, contactValue, 'contact', options) : null;
  try {
    const id = await createRecord(
      token,
      HUBSPOT_OBJECT_TYPES.ticket,
      properties,
      contact ? [{ id: contact, typeId: TICKET_TO_CONTACT }] : [],
      options,
    );
    return { id, url: recordUrl(ctx, 'ticket', id), created: true };
  } catch (error) {
    if (!isConflict(error)) throw actionError(error, true);
    const found = await attempt(
      () => findBy(token, 'ticket', key, HUBSPOT_WEIR_KEY_PROPERTY, options),
      false,
    );
    if (!found) throw actionError(error, true);
    return { id: found, url: recordUrl(ctx, 'ticket', found), created: false };
  }
}

async function updateTicket(
  token: string,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const ticket = recordId(args, 'ticket');
  const properties = withFields(extraProperties(args), {
    subject: text(args.subject, 1000),
    content: text(args.content),
    hs_ticket_priority: priority(args),
    hs_pipeline_stage: text(args.stage, 100),
  });
  await attempt(
    () =>
      Object.keys(properties).length === 0
        ? call(
            token,
            { method: 'GET', path: `/crm/v3/objects/tickets/${ticket}?properties=hs_object_id` },
            options,
          )
        : call(
            token,
            { method: 'PATCH', path: `/crm/v3/objects/tickets/${ticket}`, body: { properties } },
            options,
          ),
    true,
    'ticket',
  );
  return { id: ticket, url: recordUrl(ctx, 'ticket', ticket) };
}

async function addNote(
  token: string,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const on = args.on === 'contact' || args.on === 'ticket' ? args.on : null;
  if (!on) throw invalid('on');
  const record = required(args, 'record', 320);
  const noteText = required(args, 'body', HUBSPOT_ACTION_LIMITS.noteMax);
  const id =
    on === 'contact' ? await contactId(token, record, 'record', options) : recordId(args, 'record');
  const ref = hubspotCallRef(ctx.idempotencyKey, 'add_note');
  const marker = noteMarker(ref);
  const existing = await attempt(() => noteWithMarker(token, on, id, marker, options), false, on);
  if (existing) return { id: existing, url: recordUrl(ctx, on, id), created: false };
  const noteId = await attempt(
    () =>
      createRecord(
        token,
        'notes',
        {
          hs_timestamp: new Date(ctx.now).toISOString(),
          hs_note_body: hubspotNoteBody(noteText, ref),
        },
        [{ id, typeId: NOTE_TO[on] }],
        options,
      ),
    true,
    on,
  );
  return { id: noteId, url: recordUrl(ctx, on, id), created: true };
}

async function associate(
  token: string,
  args: Record<string, unknown>,
  _ctx: HubspotActionContext,
  options: HubspotOptions,
): Promise<Record<string, unknown>> {
  const fromType = recordType(args, 'fromType');
  const toType = recordType(args, 'toType');
  const fromId = recordId(args, 'fromId');
  const toId = recordId(args, 'toId');
  if (fromType === toType && fromId === toId) throw invalid('toId');
  await attempt(
    () =>
      call(
        token,
        {
          method: 'PUT',
          path: `/crm/v4/objects/${HUBSPOT_OBJECT_TYPES[fromType]}/${fromId}/associations/default/${HUBSPOT_OBJECT_TYPES[toType]}/${toId}`,
        },
        options,
      ),
    false,
  );
  return { associated: true, fromType, fromId, toType, toId };
}

const RUNNERS: Readonly<
  Record<
    HubspotActionName,
    (
      token: string,
      args: Record<string, unknown>,
      ctx: HubspotActionContext,
      options: HubspotOptions,
    ) => Promise<Record<string, unknown>>
  >
> = {
  create_contact: createContact,
  update_contact: updateContact,
  create_ticket: createTicket,
  update_ticket: updateTicket,
  add_note: addNote,
  associate,
};

/**
 * Runs one CRM action with `token`. Throws HubspotActionError (fixed copy), or an
 * IntegrationHttpError `unauthorized` when HubSpot refused the token (the caller may renew it).
 */
export async function runHubspotAction(
  token: string,
  action: HubspotActionName,
  args: Record<string, unknown>,
  ctx: HubspotActionContext,
  options: HubspotOptions = {},
): Promise<Record<string, unknown>> {
  if (!(action in HUBSPOT_ACTION_DEFINITIONS)) throw invalid('action');
  return RUNNERS[action](token, args, ctx, options);
}
