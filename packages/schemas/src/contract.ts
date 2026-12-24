// Contracts: field definitions, the JSON Schema generated from them, service inputs and views
// (SPEC FR-30..33, FR-22 #2, D-20, D-115). The services in @weir/core parse their inputs with
// these schemas; the gateway validates contract events against `contractJsonSchema()` output
// (compiled by Ajv 2020 in @weir/gateway); the Contracts pages (T3.2) reuse the copy.

import { z } from 'zod';
import { EVENT_NAME_MAX_LENGTH, EVENT_NAME_PATTERN } from './event';

export const CONTRACT_RISKS = ['low', 'medium', 'high'] as const;
export type ContractRisk = (typeof CONTRACT_RISKS)[number];

export const CONTRACT_RISK_LABELS: Record<ContractRisk, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
};

/** The approval policy texts the console offers: none, or a person approves each call (D-308). Older contracts may hold other text. */
export const CONTRACT_APPROVAL_NONE = 'None';
export const CONTRACT_APPROVAL_PERSON = 'Always, by a person in a flow with an approval step';

/** Order of risk tiers, for "at or above" comparisons (FR-34) and downgrade checks. */
export const CONTRACT_RISK_RANK: Record<ContractRisk, number> = { low: 0, medium: 1, high: 2 };

export const CONTRACT_STATUSES = ['active', 'deprecated'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

/**
 * FR-30 field types. `enum` is a string restricted to `options`. D-221 adds `list` (a JSON array
 * whose items are described by `items`, any values without it) and `object` (a JSON object with
 * its own `fields`, any keys without them), for MCP tool arguments and hand-made contracts.
 */
export const CONTRACT_FIELD_TYPES = [
  'string',
  'number',
  'boolean',
  'enum',
  'list',
  'object',
] as const;
export type ContractFieldType = (typeof CONTRACT_FIELD_TYPES)[number];

/** What a `list` can hold (D-221): one kind of item. Lists of lists are lists of any values. */
export const CONTRACT_ITEM_TYPES = ['string', 'number', 'boolean', 'enum', 'object'] as const;
export type ContractItemType = (typeof CONTRACT_ITEM_TYPES)[number];

/** D-20 optional formats on `string` fields. */
export const CONTRACT_FIELD_FORMATS = ['date', 'time', 'date-time', 'email'] as const;
export type ContractFieldFormat = (typeof CONTRACT_FIELD_FORMATS)[number];

/** Field builder "Format" select (D-20). */
export const CONTRACT_FIELD_FORMAT_LABELS: Record<ContractFieldFormat, string> = {
  date: 'Date',
  time: 'Time',
  'date-time': 'Date and time',
  email: 'Email',
};

/** D-20: 24-hour HH:MM. */
export const CONTRACT_TIME_PATTERN = '^([01]\\d|2[0-3]):[0-5]\\d$';

/** Field names are JSON property names agents and clients type; identifiers only. */
export const CONTRACT_FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Names that would collide with JavaScript object internals in callers' code. */
const RESERVED_FIELD_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** D-115 limits. */
export const CONTRACT_LIMITS = {
  nameMax: EVENT_NAME_MAX_LENGTH,
  titleMin: 3,
  titleMax: 120,
  descriptionMax: 1000,
  approvalPolicyMax: 200,
  fieldsMax: 50,
  fieldNameMax: 64,
  fieldDescriptionMax: 300,
  optionsMax: 50,
  optionMax: 100,
  /** D-221: an object field's own fields, per object. */
  nestedFieldsMax: 50,
  /** D-221: levels of objects and lists below a top-level field (`a.b.c.d` is the deepest). */
  nestingMax: 3,
  /** D-221: every field of a contract at every level, so the JSON Schema stays small. */
  totalFieldsMax: 200,
  noteMin: 3,
  noteMax: 500,
  /** The Contracts list is not paged. */
  listMax: 500,
} as const;

/** Copy for contract inputs and outcomes (prototype agents-pages §4, §5; D-115). */
export const CONTRACT_COPY = {
  nameInvalid: 'Name must be lower case and dot separated, e.g. guest.checkout.late_request',
  nameTaken: 'A contract with this name already exists in the workspace.',
  titleShort: 'Add a title.',
  titleLong: `Titles can be at most ${CONTRACT_LIMITS.titleMax} characters.`,
  descriptionLong: `Descriptions can be at most ${CONTRACT_LIMITS.descriptionMax} characters.`,
  approvalPolicyShort: 'Describe the approval policy, or write None.',
  approvalPolicyLong: `Approval policies can be at most ${CONTRACT_LIMITS.approvalPolicyMax} characters.`,
  fieldsEmpty: 'Add at least one field.',
  fieldsMany: `A contract can have at most ${CONTRACT_LIMITS.fieldsMax} fields.`,
  fieldNamesUnique: 'Field names must be unique.',
  fieldNameInvalid:
    'Field names start with a letter or underscore and use only letters, digits and underscores.',
  fieldNameLong: `Field names can be at most ${CONTRACT_LIMITS.fieldNameMax} characters.`,
  fieldNameReserved: 'This field name is reserved. Choose another.',
  fieldDescriptionLong: `Field descriptions can be at most ${CONTRACT_LIMITS.fieldDescriptionMax} characters.`,
  enumOptions: 'Add at least one option.',
  enumOptionsUnique: 'Each option can appear only once.',
  enumOptionsMany: `A choice can have at most ${CONTRACT_LIMITS.optionsMax} options.`,
  enumOptionLong: `Options can be at most ${CONTRACT_LIMITS.optionMax} characters.`,
  optionsNotEnum: 'Only enum fields have options.',
  formatNotString: 'Only string fields have a format.',
  itemsNotList: 'Only list fields say what their items are.',
  fieldsNotObject: 'Only object fields have fields of their own.',
  nestedFieldsMany: `An object can have at most ${CONTRACT_LIMITS.nestedFieldsMax} fields.`,
  nestingDeep: `Lists and objects can be nested at most ${CONTRACT_LIMITS.nestingMax} levels deep.`,
  totalFieldsMany: `A contract can have at most ${CONTRACT_LIMITS.totalFieldsMax} fields at all levels.`,
  noteShort: 'Add a change note.',
  noteLong: `Change notes can be at most ${CONTRACT_LIMITS.noteMax} characters.`,
  firstVersionNote: 'First version',
  notFound: 'Contract not found. It may have been removed or belong to another workspace.',
  versionNotFound: 'This version of the contract does not exist.',
  versionConflict: (version: number) =>
    `Someone published v${version} of this contract. Reload to see it.`,
  nothingToPublish: (version: number) => `Nothing to publish: this is the same as v${version}.`,
  deprecated: 'This contract is deprecated. Reactivate it first.',
  alreadyDeprecated: 'This contract is already deprecated.',
  notDeprecated: 'This contract is not deprecated.',
  confirmHighRisk: 'Granting a high-risk contract needs confirmation.',
  confirmRiskDowngrade: 'Lowering the risk of a high-risk contract needs confirmation.',
  alreadyGranted: 'Access is already granted.',
  notGranted: 'Access is not granted.',
  keyNotFound: 'API key not found. It may have been revoked or belong to another workspace.',
  keyRevoked: 'This API key has been revoked.',
  keyAllContracts: 'This API key can already call every active contract.',
  keyNoScope: 'This API key does not have the contracts:call scope.',
  keyLastContract: 'This is the only contract this API key can call. Revoke the key instead.',
  agentInvalid: 'Agent not found.',
} as const;

const trimmed = (schema: z.ZodString) => z.string().trim().pipe(schema);

/** Contract names are event names (FR-21): calling a contract publishes an event of that name. */
export const contractNameSchema = z
  .string()
  .max(CONTRACT_LIMITS.nameMax, CONTRACT_COPY.nameInvalid)
  .regex(EVENT_NAME_PATTERN, CONTRACT_COPY.nameInvalid);

export const contractTitleSchema = trimmed(
  z
    .string()
    .min(CONTRACT_LIMITS.titleMin, CONTRACT_COPY.titleShort)
    .max(CONTRACT_LIMITS.titleMax, CONTRACT_COPY.titleLong),
);

export const contractDescriptionSchema = trimmed(
  z.string().max(CONTRACT_LIMITS.descriptionMax, CONTRACT_COPY.descriptionLong),
);

export const contractApprovalPolicySchema = trimmed(
  z
    .string()
    .min(1, CONTRACT_COPY.approvalPolicyShort)
    .max(CONTRACT_LIMITS.approvalPolicyMax, CONTRACT_COPY.approvalPolicyLong),
);

export const contractRiskSchema = z.enum(CONTRACT_RISKS);

export const contractNoteSchema = trimmed(
  z
    .string()
    .min(CONTRACT_LIMITS.noteMin, CONTRACT_COPY.noteShort)
    .max(CONTRACT_LIMITS.noteMax, CONTRACT_COPY.noteLong),
);

const fieldNameSchema = z
  .string()
  .max(CONTRACT_LIMITS.fieldNameMax, CONTRACT_COPY.fieldNameLong)
  .regex(CONTRACT_FIELD_NAME_PATTERN, CONTRACT_COPY.fieldNameInvalid)
  .refine((name) => !RESERVED_FIELD_NAMES.has(name), CONTRACT_COPY.fieldNameReserved);

const optionSchema = trimmed(
  z
    .string()
    .min(1, CONTRACT_COPY.enumOptions)
    .max(CONTRACT_LIMITS.optionMax, CONTRACT_COPY.enumOptionLong),
);

/** What a `list` field holds (D-221). */
export interface ContractFieldItemInput {
  type: ContractItemType;
  options?: string[] | undefined;
  format?: ContractFieldFormat | undefined;
  fields?: ContractFieldInput[] | undefined;
}

/** A field as services and the API accept it (defaults not yet applied). */
export interface ContractFieldInput {
  name: string;
  type: ContractFieldType;
  required?: boolean | undefined;
  description?: string | undefined;
  options?: string[] | undefined;
  format?: ContractFieldFormat | undefined;
  /** `list`: what each item is; without it, any values. */
  items?: ContractFieldItemInput | undefined;
  /** `object`: its own fields; without them, any keys. */
  fields?: ContractFieldInput[] | undefined;
}

interface ParsedFieldItem {
  type: ContractItemType;
  options?: string[] | undefined;
  format?: ContractFieldFormat | undefined;
  fields?: ParsedField[] | undefined;
}

interface ParsedField {
  name: string;
  type: ContractFieldType;
  required: boolean;
  description: string;
  options?: string[] | undefined;
  format?: ContractFieldFormat | undefined;
  items?: ParsedFieldItem | undefined;
  fields?: ParsedField[] | undefined;
}

type Shape = {
  type: string;
  options?: string[] | undefined;
  format?: string | undefined;
  items?: unknown;
  fields?: unknown;
};

/** The rules every field and list item shares: options, format, items and fields by type. */
function checkShape(shape: Shape, ctx: z.RefinementCtx): void {
  if (shape.type === 'enum') {
    if (!shape.options || shape.options.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: CONTRACT_COPY.enumOptions });
    } else if (new Set(shape.options).size !== shape.options.length) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: CONTRACT_COPY.enumOptionsUnique });
    }
  } else if (shape.options !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['options'], message: CONTRACT_COPY.optionsNotEnum });
  }
  if (shape.format !== undefined && shape.type !== 'string') {
    ctx.addIssue({ code: 'custom', path: ['format'], message: CONTRACT_COPY.formatNotString });
  }
  if (shape.items !== undefined && shape.type !== 'list') {
    ctx.addIssue({ code: 'custom', path: ['items'], message: CONTRACT_COPY.itemsNotList });
  }
  if (shape.fields !== undefined && shape.type !== 'object') {
    ctx.addIssue({ code: 'custom', path: ['fields'], message: CONTRACT_COPY.fieldsNotObject });
  }
}

const optionsSchema = z
  .array(optionSchema)
  .max(CONTRACT_LIMITS.optionsMax, CONTRACT_COPY.enumOptionsMany)
  .optional();

/** An object's own fields: at most `nestedFieldsMax`, names unique. */
const nestedFieldsSchema = (): z.ZodType<
  ParsedField[] | undefined,
  ContractFieldInput[] | undefined
> =>
  z
    .array(contractFieldSchema)
    .max(CONTRACT_LIMITS.nestedFieldsMax, CONTRACT_COPY.nestedFieldsMany)
    .superRefine(uniqueNames)
    .optional();

/** What a `list` holds (D-221). */
const contractFieldItemSchema: z.ZodType<ParsedFieldItem, ContractFieldItemInput> = z.lazy(() =>
  z
    .strictObject({
      type: z.enum(CONTRACT_ITEM_TYPES),
      options: optionsSchema,
      format: z.enum(CONTRACT_FIELD_FORMATS).optional(),
      fields: nestedFieldsSchema(),
    })
    .superRefine(checkShape),
);

/**
 * One FR-30 field, as stored in `contract_versions.fields` (D-20 `format`, agents#17 `options`,
 * D-221 `items` and `fields`). Depth and the total count are checked on the whole list.
 */
export const contractFieldSchema: z.ZodType<ParsedField, ContractFieldInput> = z.lazy(() =>
  z
    .strictObject({
      name: fieldNameSchema,
      type: z.enum(CONTRACT_FIELD_TYPES),
      required: z.boolean().default(false),
      description: trimmed(
        z.string().max(CONTRACT_LIMITS.fieldDescriptionMax, CONTRACT_COPY.fieldDescriptionLong),
      ).default(''),
      options: optionsSchema,
      format: z.enum(CONTRACT_FIELD_FORMATS).optional(),
      items: contractFieldItemSchema.optional(),
      fields: nestedFieldsSchema(),
    })
    .superRefine(checkShape),
);

function uniqueNames(fields: readonly { name: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  fields.forEach((field, index) => {
    if (seen.has(field.name)) {
      ctx.addIssue({
        code: 'custom',
        path: [index, 'name'],
        message: CONTRACT_COPY.fieldNamesUnique,
      });
    }
    seen.add(field.name);
  });
}

/**
 * Walks the nested fields: at most `nestingMax` levels below the top-level fields, and at most
 * `totalFieldsMax` fields at every level together.
 */
function checkNesting(fields: readonly ParsedField[], ctx: z.RefinementCtx): void {
  let total = 0;
  let deepReported = false;
  // Top-level fields are level 0; an object's fields and a list's item fields are one level down.
  const visit = (list: readonly ParsedField[], level: number, path: (string | number)[]) => {
    list.forEach((field, index) => {
      total += 1;
      const children: [ParsedField[] | undefined, (string | number)[]][] = [
        [field.fields, [...path, index, 'fields']],
        [field.items?.fields, [...path, index, 'items', 'fields']],
      ];
      for (const [childFields, childPath] of children) {
        if (!childFields || childFields.length === 0) continue;
        if (level + 1 > CONTRACT_LIMITS.nestingMax) {
          if (!deepReported) {
            ctx.addIssue({ code: 'custom', path: childPath, message: CONTRACT_COPY.nestingDeep });
            deepReported = true;
          }
          continue;
        }
        visit(childFields, level + 1, childPath);
      }
    });
  };
  visit(fields, 0, []);
  if (total > CONTRACT_LIMITS.totalFieldsMax) {
    ctx.addIssue({ code: 'custom', path: [], message: CONTRACT_COPY.totalFieldsMany });
  }
}

/** A stored field: defaults applied, keys only where they mean something. */
export interface ContractField {
  name: string;
  type: ContractFieldType;
  required: boolean;
  description: string;
  options?: string[];
  format?: ContractFieldFormat;
  /** `list` (D-221): what each item is; absent means any values. */
  items?: ContractFieldItem;
  /** `object` (D-221): its own fields; absent means any keys. */
  fields?: ContractField[];
}

/** What a stored `list` field holds (D-221). */
export interface ContractFieldItem {
  type: ContractItemType;
  options?: string[];
  format?: ContractFieldFormat;
  fields?: ContractField[];
}

export const contractFieldsSchema = z
  .array(contractFieldSchema)
  .min(1, CONTRACT_COPY.fieldsEmpty)
  .max(CONTRACT_LIMITS.fieldsMax, CONTRACT_COPY.fieldsMany)
  .superRefine(uniqueNames)
  .superRefine(checkNesting)
  .transform((fields): ContractField[] => fields.map(normaliseField));

function normaliseItem(item: ParsedFieldItem): ContractFieldItem {
  return {
    type: item.type,
    ...(item.type === 'enum' && item.options ? { options: [...item.options] } : {}),
    ...(item.type === 'string' && item.format ? { format: item.format } : {}),
    ...(item.type === 'object' && item.fields && item.fields.length > 0
      ? { fields: item.fields.map(normaliseField) }
      : {}),
  };
}

function normaliseField(field: ParsedField): ContractField {
  return {
    name: field.name,
    type: field.type,
    required: field.required,
    description: field.description,
    ...(field.type === 'enum' && field.options ? { options: [...field.options] } : {}),
    ...(field.type === 'string' && field.format ? { format: field.format } : {}),
    ...(field.type === 'list' && field.items ? { items: normaliseItem(field.items) } : {}),
    ...(field.type === 'object' && field.fields && field.fields.length > 0
      ? { fields: field.fields.map(normaliseField) }
      : {}),
  };
}

/** One property of a contract's JSON Schema. */
export type ContractPropertySchema =
  | {
      type: 'string';
      description?: string;
      enum?: string[];
      format?: 'date' | 'date-time' | 'email';
      pattern?: string;
      minLength?: 1;
    }
  | { type: 'number'; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items?: ContractPropertySchema }
  | {
      type: 'object';
      description?: string;
      properties?: Record<string, ContractPropertySchema>;
      required?: string[];
      additionalProperties?: false;
    };

/** The JSON Schema (draft 2020-12) generated from a contract's fields (FR-22 #2, FR-33). */
export interface ContractJsonSchema {
  $schema: 'https://json-schema.org/draft/2020-12/schema';
  title: string;
  type: 'object';
  properties: Record<string, ContractPropertySchema>;
  required: string[];
  additionalProperties: false;
}

export const JSON_SCHEMA_DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

/** An object's properties: one per field in field order, `required` in field order. */
function objectSchema(fields: readonly ContractField[]) {
  const properties: Record<string, ContractPropertySchema> = {};
  for (const field of fields) properties[field.name] = propertySchema(field);
  return {
    properties,
    required: fields.filter((f) => f.required).map((f) => f.name),
    additionalProperties: false as const,
  };
}

/** The schema of one value: a field (with its description) or a list item (without). */
function valueSchema(
  shape: {
    type: ContractFieldType;
    options?: string[] | undefined;
    format?: ContractFieldFormat | undefined;
    items?: ContractFieldItem | undefined;
    fields?: ContractField[] | undefined;
  },
  description: { description?: string },
  required: boolean,
): ContractPropertySchema {
  switch (shape.type) {
    case 'number':
      return { type: 'number', ...description };
    case 'boolean':
      return { type: 'boolean', ...description };
    case 'enum':
      return { type: 'string', ...description, enum: [...(shape.options ?? [])] };
    case 'list':
      return {
        type: 'array',
        ...description,
        ...(shape.items ? { items: valueSchema(shape.items, {}, false) } : {}),
      };
    case 'object':
      // Without fields an object takes any keys (D-221).
      return shape.fields && shape.fields.length > 0
        ? { type: 'object', ...description, ...objectSchema(shape.fields) }
        : { type: 'object', ...description };
    case 'string': {
      // D-115: an empty string does not satisfy a required field (prototype `''` = missing).
      const minLength = required ? { minLength: 1 as const } : {};
      if (shape.format === 'time') {
        return { type: 'string', ...description, pattern: CONTRACT_TIME_PATTERN, ...minLength };
      }
      if (shape.format)
        return { type: 'string', ...description, format: shape.format, ...minLength };
      return { type: 'string', ...description, ...minLength };
    }
  }
}

function propertySchema(field: ContractField): ContractPropertySchema {
  const description = field.description ? { description: field.description } : {};
  return valueSchema(field, description, field.required);
}

/**
 * The contract's JSON Schema: draft 2020-12, `title` = contract name, one property per field in
 * field order, `required` in field order, `additionalProperties: false` (FR-22 #2, agents-pages §5).
 * Pure and deterministic, so equal fields always give an equal schema and schema hash.
 */
export function contractJsonSchema(
  name: string,
  fields: readonly ContractField[],
): ContractJsonSchema {
  const { properties, required } = objectSchema(fields);
  return {
    $schema: JSON_SCHEMA_DRAFT_2020_12,
    title: name,
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
}

/** FR-33: MCP and provider tool names replace dots with underscores. */
export function contractToolName(name: string): string {
  return name.replaceAll('.', '_');
}

/** New contract (prototype "New contract" dialog). Version 1's note is "First version". */
export const createContractSchema = z.strictObject({
  name: contractNameSchema,
  title: contractTitleSchema,
  description: contractDescriptionSchema.default(''),
  risk: contractRiskSchema.default('medium'),
  approvalPolicy: contractApprovalPolicySchema.default('None'),
  fields: contractFieldsSchema,
});
export type CreateContractInput = z.input<typeof createContractSchema>;

/**
 * New version (FR-31). `expectedVersion` is the version the editor started from, so two builders
 * cannot publish over each other. `risk` and `approvalPolicy` live on the contract, not the
 * version (agents#18); omitted means unchanged. Lowering a high-risk contract needs
 * `confirmRiskDowngrade`.
 */
export const publishContractVersionSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
  title: contractTitleSchema,
  description: contractDescriptionSchema.default(''),
  fields: contractFieldsSchema,
  risk: contractRiskSchema.optional(),
  approvalPolicy: contractApprovalPolicySchema.optional(),
  note: contractNoteSchema,
  confirmRiskDowngrade: z.boolean().optional(),
});
export type PublishContractVersionInput = z.input<typeof publishContractVersionSchema>;

/** FR-32: granting a high-risk contract needs `confirmHighRisk: true`. */
export const grantContractSchema = z.strictObject({
  confirmHighRisk: z.boolean().optional(),
});
export type GrantContractInput = z.input<typeof grantContractSchema>;

/** A published version as the console and API show it. */
export interface ContractVersionView {
  contractId: string;
  version: number;
  title: string;
  description: string;
  fields: ContractField[];
  jsonSchema: ContractJsonSchema;
  /** sha256_hex(JCS(jsonSchema)): the Ajv compile cache key (D-115). */
  schemaHash: string;
  note: string;
  /** User ID of the publisher; null once that account is deleted. */
  publishedBy: string | null;
  createdAt: string;
}

/** A contract with its live version's title (list rows and headers). */
export interface ContractSummary {
  id: string;
  workspaceId: string;
  name: string;
  title: string;
  description: string;
  risk: ContractRisk;
  approvalPolicy: string;
  status: ContractStatus;
  currentVersion: number;
  /** Agents granted this contract (FR-32), in grant order. */
  agentIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ContractDetail extends ContractSummary {
  current: ContractVersionView;
}
