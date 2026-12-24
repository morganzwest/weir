// How a contract is presented (prototype agents-pages §4, §5; SPEC FR-33; D-119): the header line,
// the MCP tool definition, example calls, and the key fields of a recent call. Pure, so the
// console, the MCP server (T7.8) and tests agree on one rendering.

import {
  type ContractField,
  type ContractJsonSchema,
  type ContractRisk,
  contractToolName,
} from './contract';

/** `{title}. {description}`: the page header line and the tool description agents see. */
export function contractSummaryLine(title: string, description: string): string {
  const head = title.trim();
  const tail = description.trim();
  if (!tail) return head;
  return `${head}${/[.!?]$/.test(head) ? '' : '.'} ${tail}`;
}

/** MCP tool annotations (MCP 2025-06-18 `ToolAnnotations`): hints for clients, never enforced. */
interface ContractMcpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** The tool the workspace MCP server lists for a contract (FR-33, D-193). */
export interface ContractMcpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: ContractJsonSchema;
  annotations: ContractMcpToolAnnotations;
}

/**
 * The FR-33 tool definition. The description says what a call does, because a call publishes an
 * event rather than returning a result (D-193); a connector contract (D-167) says that its tool is
 * called later by the flows the event starts. Annotations follow the risk tier: low is read-only,
 * high is destructive (the inverse of D-167's mapping from a connector tool's hints).
 */
export function contractMcpTool(contract: {
  name: string;
  title: string;
  description: string;
  jsonSchema: ContractJsonSchema;
  risk: ContractRisk;
  /** Set for a connector contract (D-167): the connection's name. */
  connection?: string | null | undefined;
}): ContractMcpTool {
  const summary = contractSummaryLine(contract.title, contract.description);
  const effect = contract.connection
    ? `Asynchronous: publishes ${contract.name} and returns the event ID and the runs it started. The ${contract.connection} tool is called by those runs, so its result is not returned here.`
    : `Publishes ${contract.name} and returns the event ID, the correlation ID and the runs it started.`;
  return {
    name: contractToolName(contract.name),
    title: contract.title.trim(),
    description: `${summary}${/[.!?]$/.test(summary) ? '' : '.'} ${effect}`,
    inputSchema: contract.jsonSchema,
    annotations: {
      title: contract.title.trim(),
      readOnlyHint: contract.risk === 'low',
      destructiveHint: contract.risk === 'high',
      // Every call publishes a new event (D-06 duplicates need an idempotency key).
      idempotentHint: false,
      openWorldHint: true,
    },
  };
}

type ExampleShape = Pick<ContractField, 'type' | 'options' | 'format' | 'items' | 'fields'>;

/** A value the field's schema accepts, for examples (prototype: number 100, text "…"). */
function exampleValue(field: ExampleShape): unknown {
  switch (field.type) {
    case 'number':
      return 100;
    case 'boolean':
      return true;
    case 'enum':
      return field.options?.[0] ?? '…';
    case 'list':
      // D-221: one example item; a list of any values shows one text item.
      return [field.items ? exampleValue(field.items) : '…'];
    case 'object':
      return field.fields ? contractExampleBody(field.fields) : {};
    case 'string':
      switch (field.format) {
        case 'date':
          return '2026-01-31';
        case 'time':
          return '12:30';
        case 'date-time':
          return '2026-01-31T12:30:00Z';
        case 'email':
          return 'guest@example.com';
        default:
          return '…';
      }
  }
}

/** An example payload: the required fields (nested ones too), or every field with `optional`. */
export function contractExampleBody(
  fields: readonly ContractField[],
  options: { optional?: boolean } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.required || options.optional) body[field.name] = exampleValue(field);
  }
  return body;
}

/** POSIX shell single-quoting. */
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The "HTTP API" card's curl call (agents-pages §5): same contract, gateway and ledger. */
export function contractCurlExample(
  apiBaseUrl: string,
  name: string,
  fields: readonly ContractField[],
): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const first = fields[0]?.name ?? 'request';
  return [
    `curl ${base}/v1/contracts/${name} \\`,
    '  -H "Authorization: Bearer $WEIR_KEY" \\',
    `  -H "Idempotency-Key: ${first}-123" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d ${shellQuote(JSON.stringify(contractExampleBody(fields)))}`,
  ].join('\n');
}

/** Longest value shown in a Recent calls row before it is cut with "…". */
export const CONTRACT_KEY_FIELD_MAX = 40;

const shorten = (value: string) =>
  value.length > CONTRACT_KEY_FIELD_MAX ? `${value.slice(0, CONTRACT_KEY_FIELD_MAX - 1)}…` : value;

/**
 * Recent calls "Key fields": the payload's first two properties as `k=v` (agents-pages §5), in the
 * contract's field order when given (stored JSON does not keep the caller's key order), then the
 * rest in stored order.
 */
export function contractCallKeyFields(data: unknown, fieldOrder: readonly string[] = []): string {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return '';
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record);
  const ordered = [
    ...fieldOrder.filter((key) => Object.hasOwn(record, key)),
    ...keys.filter((key) => !fieldOrder.includes(key)),
  ];
  return ordered
    .slice(0, 2)
    .map((key) => {
      const value = record[key];
      const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
      return `${shorten(key)}=${shorten(text)}`;
    })
    .join(' ');
}
