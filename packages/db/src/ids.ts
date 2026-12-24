// TypeID helpers (SPEC §6.1): `prefix_` + the 26-character Crockford base32 encoding of a UUIDv7.
// Implements https://github.com/jetify-com/typeid/tree/main/spec (v0.3) for the fixed prefix set
// below. IDs are branded so an `OrgId` cannot be passed where a `RunId` is expected, and are
// created only by `newId(prefix)` or `parseId(prefix, value)` (CONVENTIONS §3).

import { getRandomValues } from 'node:crypto';

/**
 * Every TypeID prefix in SPEC §6.1, mapped to the name of its branded type, plus the addendum
 * prefixes for organisation memberships and invitations (`mem`, `inv`, D-82).
 */
export const ID_PREFIXES = {
  org: 'OrgId',
  ws: 'WorkspaceId',
  usr: 'UserId',
  evt: 'EventId',
  cor: 'CorrelationId',
  run: 'RunId',
  stp: 'StepId',
  apr: 'ApprovalId',
  ag: 'AgentId',
  ctr: 'ContractId',
  flw: 'FlowId',
  ks: 'KnowledgeSourceId',
  chk: 'ChunkId',
  key: 'ApiKeyId',
  whk: 'WebhookId',
  ntf: 'NotificationId',
  turn: 'AgentTurnId',
  mem: 'MemberId',
  inv: 'InvitationId',
  // D-77: workspace guardrail policy rows (SPEC §10 `policies`).
  pol: 'PolicyId',
  // D-106: workspace connections (SPEC §10 `connections`) and conversation messages.
  conn: 'ConnectionId',
  msg: 'MessageId',
  // D-116: model provider credentials and per-organisation data keys (SEC-03).
  pcr: 'ProviderCredentialId',
  dek: 'DataKeyId',
  // D-118: the global model price list (SPEC §10 `priced_models`).
  prm: 'PricedModelId',
  // D-121: uploaded knowledge documents (SPEC §10 `knowledge_documents`).
  kdoc: 'KnowledgeDocumentId',
  // D-165: signed deliveries of inbound webhooks (replay guard and recent deliveries).
  whd: 'WebhookDeliveryId',
  // T7.10: remote MCP servers a workspace connects to (outbound MCP connectors).
  mcp: 'McpConnectionId',
  // T7.4 (ADR 0003): SCIM bearer tokens and SCIM groups.
  sct: 'ScimTokenId',
  grp: 'ScimGroupId',
  // D-218: HubSpot help desk connections. D-219: Teams notification targets.
  hsc: 'HubspotConnectionId',
  ntt: 'NotificationTargetId',
  // D-263: OAuth clients of the workspace MCP server, their grants and their tokens.
  ocl: 'OAuthClientId',
  ogr: 'OAuthGrantId',
  otk: 'OAuthTokenId',
  // D-230: shared voices. D-232: usage of "How this sounds" previews.
  voice: 'VoiceId',
  prv: 'AgentPreviewId',
  // D-287: agent test cases and test runs.
  atc: 'AgentTestCaseId',
  atr: 'AgentTestRunId',
  // D-280, D-281, D-282: out-of-office covers, alert preferences and browser push subscriptions.
  cov: 'MemberCoverId',
  alp: 'AlertPreferenceId',
  psh: 'PushSubscriptionId',
  // D-284: spend alert rules.
  spa: 'SpendAlertRuleId',
  // D-276: conversations and runs handed to people.
  hof: 'HandoffId',
  // D-320: Shadow mode runs.
  shr: 'ShadowRunId',
  // D-323: Shadow batches.
  shb: 'ShadowBatchId',
  // D-350: Stripe connections.
  stc: 'StripeConnectionId',
  // D-351: Aircall connections.
  acn: 'AircallConnectionId',
} as const;

export type IdPrefix = keyof typeof ID_PREFIXES;

type Brand<B extends string> = string & { readonly __brand: B };

export type OrgId = Brand<'OrgId'>;
export type WorkspaceId = Brand<'WorkspaceId'>;
export type UserId = Brand<'UserId'>;
export type EventId = Brand<'EventId'>;
export type CorrelationId = Brand<'CorrelationId'>;
export type RunId = Brand<'RunId'>;
export type StepId = Brand<'StepId'>;
export type ApprovalId = Brand<'ApprovalId'>;
export type AgentId = Brand<'AgentId'>;
export type ContractId = Brand<'ContractId'>;
export type FlowId = Brand<'FlowId'>;
export type KnowledgeSourceId = Brand<'KnowledgeSourceId'>;
export type ChunkId = Brand<'ChunkId'>;
export type ApiKeyId = Brand<'ApiKeyId'>;
export type WebhookId = Brand<'WebhookId'>;
export type NotificationId = Brand<'NotificationId'>;
export type AgentTurnId = Brand<'AgentTurnId'>;
export type MemberId = Brand<'MemberId'>;
export type InvitationId = Brand<'InvitationId'>;
export type PolicyId = Brand<'PolicyId'>;
export type ConnectionId = Brand<'ConnectionId'>;
export type MessageId = Brand<'MessageId'>;
export type ProviderCredentialId = Brand<'ProviderCredentialId'>;
export type DataKeyId = Brand<'DataKeyId'>;
export type PricedModelId = Brand<'PricedModelId'>;
export type KnowledgeDocumentId = Brand<'KnowledgeDocumentId'>;
export type WebhookDeliveryId = Brand<'WebhookDeliveryId'>;
export type McpConnectionId = Brand<'McpConnectionId'>;
export type ScimTokenId = Brand<'ScimTokenId'>;
export type ScimGroupId = Brand<'ScimGroupId'>;
export type HubspotConnectionId = Brand<'HubspotConnectionId'>;
export type StripeConnectionId = Brand<'StripeConnectionId'>;
export type NotificationTargetId = Brand<'NotificationTargetId'>;
export type AircallConnectionId = Brand<'AircallConnectionId'>;
export type OAuthClientId = Brand<'OAuthClientId'>;
export type OAuthGrantId = Brand<'OAuthGrantId'>;
export type OAuthTokenId = Brand<'OAuthTokenId'>;
export type VoiceId = Brand<'VoiceId'>;
export type AgentPreviewId = Brand<'AgentPreviewId'>;
export type AgentTestCaseId = Brand<'AgentTestCaseId'>;
export type AgentTestRunId = Brand<'AgentTestRunId'>;
export type MemberCoverId = Brand<'MemberCoverId'>;
export type AlertPreferenceId = Brand<'AlertPreferenceId'>;
export type PushSubscriptionId = Brand<'PushSubscriptionId'>;
export type SpendAlertRuleId = Brand<'SpendAlertRuleId'>;
export type HandoffId = Brand<'HandoffId'>;
export type ShadowRunId = Brand<'ShadowRunId'>;
export type ShadowBatchId = Brand<'ShadowBatchId'>;

/** The branded ID type for a prefix: `IdOf<'run'>` is `RunId`. */
export type IdOf<P extends IdPrefix> = Brand<(typeof ID_PREFIXES)[P]>;

/** Thrown when a string is not a valid TypeID with the expected prefix. */
export class InvalidIdError extends Error {
  readonly code = 'invalid_id';
  readonly expectedPrefix: IdPrefix;

  constructor(expectedPrefix: IdPrefix) {
    // Never echo the rejected value: it is untrusted input and may contain anything.
    super(`Expected a TypeID with prefix "${expectedPrefix}_".`);
    this.name = 'InvalidIdError';
    this.expectedPrefix = expectedPrefix;
  }
}

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const DECODE = new Map([...ALPHABET].map((char, index) => [char, BigInt(index)]));
const SUFFIX_LENGTH = 26;

/**
 * POSIX regular expression (valid in JavaScript and in Postgres `~`) matching a whole TypeID with
 * the given prefix. Used for the `text` primary key check constraints (SPEC §6.1).
 */
export function typeIdPattern(prefix: IdPrefix): string {
  return `^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$`;
}

function encodeSuffix(value: bigint): string {
  let rest = value;
  const chars = new Array<string>(SUFFIX_LENGTH);
  for (let i = SUFFIX_LENGTH - 1; i >= 0; i--) {
    chars[i] = ALPHABET.charAt(Number(rest & 31n));
    rest >>= 5n;
  }
  return chars.join('');
}

function decodeSuffix(suffix: string): bigint | undefined {
  // 26 chars carry 130 bits; the first char must be 0-7 so the value fits in 128 bits.
  if (suffix.length !== SUFFIX_LENGTH || suffix.charAt(0) > '7') {
    return undefined;
  }
  let value = 0n;
  for (const char of suffix) {
    const digit = DECODE.get(char);
    if (digit === undefined) {
      return undefined;
    }
    value = (value << 5n) | digit;
  }
  return value;
}

// UUIDv7 (RFC 9562 §5.7) with monotonic ordering inside one process (RFC 9562 §6.2, method 2):
// IDs created in the same millisecond increment the 74 random bits instead of re-drawing them,
// so `newId` results always sort in creation order.
const RANDOM_BITS = 74n;
const RANDOM_MASK = (1n << RANDOM_BITS) - 1n;
const RAND_B_BITS = 62n;
let lastMs = -1;
let lastRandom = 0n;

function freshRandom(): bigint {
  const bytes = getRandomValues(new Uint8Array(10));
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  // Keep the top random bit clear so same-millisecond increments have headroom.
  return value & (RANDOM_MASK >> 1n);
}

function nextUuidV7(nowMs: number): bigint {
  let ms = Math.floor(nowMs);
  let random: bigint;
  if (ms > lastMs) {
    random = freshRandom();
  } else {
    // Same millisecond, or the wall clock went backwards: stay on the last timestamp.
    ms = lastMs;
    random = lastRandom + 1n;
    if (random > RANDOM_MASK) {
      ms += 1;
      random = freshRandom();
    }
  }
  lastMs = ms;
  lastRandom = random;
  const randA = random >> RAND_B_BITS; // 12 bits
  const randB = random & ((1n << RAND_B_BITS) - 1n); // 62 bits
  return (
    (BigInt(ms) << 80n) | // unix_ts_ms, 48 bits
    (0x7n << 76n) | // version 7
    (randA << 64n) |
    (0b10n << 62n) | // RFC 9562 variant
    randB
  );
}

/** Creates a new time-sortable TypeID, for example `newId('run')` gives `run_01h455vb4pex5vsknk084sn02q`. */
export function newId<P extends IdPrefix>(prefix: P): IdOf<P> {
  return `${prefix}_${encodeSuffix(nextUuidV7(Date.now()))}` as IdOf<P>;
}

/** True if `value` is a valid TypeID with this prefix. */
export function isId<P extends IdPrefix>(prefix: P, value: unknown): value is IdOf<P> {
  if (typeof value !== 'string' || !value.startsWith(`${prefix}_`)) {
    return false;
  }
  return decodeSuffix(value.slice(prefix.length + 1)) !== undefined;
}

/** Validates untrusted input as a TypeID with this prefix. Throws `InvalidIdError` otherwise. */
export function parseId<P extends IdPrefix>(prefix: P, value: unknown): IdOf<P> {
  if (!isId(prefix, value)) {
    throw new InvalidIdError(prefix);
  }
  return value;
}

/** The UUID (canonical lower-case hyphenated form) a TypeID encodes. */
export function idToUuid<P extends IdPrefix>(prefix: P, id: IdOf<P>): string {
  const value = decodeSuffix(parseId(prefix, id).slice(prefix.length + 1));
  const hex = (value ?? 0n).toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Builds a TypeID from an existing UUID (any version), for example to re-key imported records. */
export function idFromUuid<P extends IdPrefix>(prefix: P, uuid: string): IdOf<P> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) {
    throw new InvalidIdError(prefix);
  }
  return `${prefix}_${encodeSuffix(BigInt(`0x${uuid.replaceAll('-', '')}`))}` as IdOf<P>;
}
