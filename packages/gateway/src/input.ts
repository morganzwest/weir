// Validation of publish() input (D-77, D-79). Input that cannot form an event is refused with
// ValidationFailed before anything is stored; field issues name paths, never values.

import type { CorrelationId, EventId, WorkspaceId } from '@weir/db';
import { CanonicalizeError, canonicalize } from '@weir/ledger';
import {
  EVENT_DATA_MAX_BYTES,
  type EventMeta,
  type EventSource,
  eventDataSchema,
  eventMetaSchema,
  eventNameSchema,
  eventSourceSchema,
  type FieldIssue,
  idempotencyKeySchema,
  typeIdString,
  ValidationFailed,
} from '@weir/schemas';
import { z } from 'zod';
import type { IdempotencyBasis, Principal, PublishInput } from './types';

const part = z.string().min(1).max(200);

const principalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('session'), userId: typeIdString('usr') }),
  z.strictObject({
    kind: z.literal('api_key'),
    keyId: typeIdString('key'),
    workspaceId: typeIdString('ws'),
    via: z.enum(['api', 'mcp']),
  }),
  z.strictObject({
    kind: z.literal('webhook'),
    webhookId: typeIdString('whk'),
    workspaceId: typeIdString('ws'),
    signatureVerified: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('internal'),
    service: z.enum(['flow', 'agent', 'scheduler']),
    id: part,
    workspaceId: typeIdString('ws'),
  }),
  // D-218 HubSpot; D-350 a Stripe connection's verified webhook call; D-351 Aircall.
  z.discriminatedUnion('integration', [
    z.strictObject({
      kind: z.literal('integration'),
      integration: z.literal('hubspot'),
      connectionId: typeIdString('hsc'),
      workspaceId: typeIdString('ws'),
    }),
    z.strictObject({
      kind: z.literal('integration'),
      integration: z.literal('stripe'),
      connectionId: typeIdString('stc'),
      workspaceId: typeIdString('ws'),
    }),
    // D-351: an Aircall connection's webhook call, its token checked.
    z.strictObject({
      kind: z.literal('integration'),
      integration: z.literal('aircall'),
      connectionId: typeIdString('acn'),
      workspaceId: typeIdString('ws'),
    }),
  ]),
  // An MCP client a person authorised through OAuth (D-265).
  z.strictObject({
    kind: z.literal('oauth'),
    grantId: typeIdString('ogr'),
    userId: typeIdString('usr'),
    workspaceId: typeIdString('ws'),
  }),
]);

const basisSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('webhook'),
    bodySha256: z.string().regex(/^[0-9a-f]{64}$/, 'Expected a SHA-256 hex digest'),
  }),
  z.strictObject({
    kind: z.literal('channel'),
    conversationId: part,
    clientMessageId: part.optional(),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    triggerEventId: typeIdString('evt'),
    contractName: eventNameSchema,
    call: z.number().int().min(1).max(8).optional(),
  }),
  z.strictObject({
    kind: z.literal('emit'),
    runId: typeIdString('run'),
    nodeId: z.string().min(1).max(100),
    attempt: z.number().int().min(1).max(1000),
  }),
  z.strictObject({
    kind: z.literal('schedule'),
    flowId: typeIdString('flw'),
    scheduledFor: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('call'),
    runId: typeIdString('run'),
    nodeId: z.string().min(1).max(100),
    attempt: z.number().int().min(1).max(1000),
    item: z.number().int().min(0).max(999).optional(),
  }),
]);

const inputSchema = z.strictObject({
  workspaceId: typeIdString('ws'),
  name: eventNameSchema,
  data: eventDataSchema.optional(),
  source: eventSourceSchema,
  principal: principalSchema.nullish(),
  correlationId: typeIdString('cor').optional(),
  causationId: typeIdString('evt').optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  idempotencyBasis: basisSchema.optional(),
  test: z.boolean().optional(),
  meta: eventMetaSchema.optional(),
  contractVersion: z.number().int().min(1).max(1_000_000).optional(),
});

export interface ParsedInput {
  workspaceId: WorkspaceId;
  name: string;
  data: Record<string, unknown>;
  source: EventSource;
  principal: Principal | null;
  correlationId: CorrelationId | null;
  causationId: EventId | null;
  idempotencyKey: string | undefined;
  idempotencyBasis: IdempotencyBasis | undefined;
  test: boolean;
  meta: EventMeta;
  /** The contract version the caller pinned (D-115); null means the live version. */
  contractVersion: number | null;
}

export function invalidEvent(issues: FieldIssue[]): ValidationFailed {
  return new ValidationFailed('The event is not valid.', issues);
}

/** Postgres jsonb cannot store U+0000; returns the path of the first one. */
function findNul(value: unknown, path: string): string | null {
  if (typeof value === 'string') return value.includes('\u0000') ? path : null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findNul(item, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const child = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[…]`;
      if (key.includes('\u0000')) return child;
      const found = findNul(item, child);
      if (found) return found;
    }
  }
  return null;
}

/** `data` must be storable as jsonb and hashable by the ledger, within the size limit (D-77). */
function checkData(data: Record<string, unknown>): void {
  let canonical: string;
  try {
    canonical = canonicalize(data);
  } catch (error) {
    if (error instanceof CanonicalizeError) {
      throw invalidEvent([
        { path: error.path.replace(/^\$/, 'data'), message: 'Value is not valid JSON' },
      ]);
    }
    throw error;
  }
  const nul = findNul(data, 'data');
  if (nul) throw invalidEvent([{ path: nul, message: 'Text must not contain NUL characters' }]);
  if (Buffer.byteLength(canonical, 'utf8') > EVENT_DATA_MAX_BYTES) {
    throw invalidEvent([{ path: 'data', message: 'Data must be at most 256 KiB' }]);
  }
}

export function parsePublishInput(input: PublishInput): ParsedInput {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    throw invalidEvent(
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const value = parsed.data;
  const data = value.data ?? {};
  checkData(data);
  return {
    workspaceId: value.workspaceId as WorkspaceId,
    name: value.name,
    data,
    source: value.source,
    principal: (value.principal ?? null) as Principal | null,
    correlationId: (value.correlationId ?? null) as CorrelationId | null,
    causationId: (value.causationId ?? null) as EventId | null,
    idempotencyKey: value.idempotencyKey,
    idempotencyBasis: value.idempotencyBasis as IdempotencyBasis | undefined,
    test: value.test ?? false,
    meta: value.meta ?? {},
    contractVersion: value.contractVersion ?? null,
  };
}
