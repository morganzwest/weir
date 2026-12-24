// The New contract and New version dialogs' form model (prototype agents-pages §4, D-20, D-115,
// agents#17, D-119, D-221): field builder rows, the starting values, and validation with the same
// zod schemas the contracts service uses, so the dialog and the server agree on every message.
// Errors are keyed by input (`name`, `title`, `note`, `fields`) or by row (`fields.{rowKey}.name`),
// nested rows included; anything else is a form-level error (`form`).

import {
  type ContractDetail,
  type ContractField,
  type ContractFieldFormat,
  type ContractFieldInput,
  type ContractFieldItemInput,
  type ContractFieldType,
  type ContractItemType,
  type ContractRisk,
  type CreateContractInput,
  createContractSchema,
  type PublishContractVersionInput,
  publishContractVersionSchema,
} from '@weir/schemas';

/** One row of the field builder. */
export interface FieldRow {
  key: string;
  name: string;
  type: ContractFieldType;
  required: boolean;
  description: string;
  /** Choice options text, `a | b | c`: of the field, or of the items of a list of choices. */
  options: string;
  /** Of a text field, or of the items of a list of text. */
  format: ContractFieldFormat | 'none';
  /** A list's items (D-221); `any` says nothing about them. */
  itemType: ContractItemType | 'any';
  /** The fields of an object, or of each item of a list of objects (D-221). */
  children: FieldRow[];
}

export interface ContractFormValues {
  name: string;
  title: string;
  description: string;
  risk: ContractRisk;
  approvalPolicy: string;
  rows: FieldRow[];
  /** New version only. */
  note: string;
}

export type FormErrors = Record<string, string>;

export type FormResult<T> = { ok: true; input: T } | { ok: false; errors: FormErrors };

export function newFieldRow(key: string): FieldRow {
  return {
    key,
    name: '',
    type: 'string',
    required: false,
    description: '',
    options: '',
    format: 'none',
    itemType: 'any',
    children: [],
  };
}

/** A stored field as a builder row, nested fields included. */
function rowFromField(field: ContractField, makeKey: () => string): FieldRow {
  const item = field.items;
  return {
    key: makeKey(),
    name: field.name,
    type: field.type,
    required: field.required,
    description: field.description,
    options: (field.options ?? item?.options ?? []).join(' | '),
    format: field.format ?? item?.format ?? 'none',
    itemType: item?.type ?? 'any',
    children: (field.fields ?? item?.fields ?? []).map((child) => rowFromField(child, makeKey)),
  };
}

/** Whether a row holds nested field rows: an object, or a list of objects. */
export function hasChildRows(row: Pick<FieldRow, 'type' | 'itemType'>): boolean {
  return row.type === 'object' || (row.type === 'list' && row.itemType === 'object');
}

/** Applies `patch` to the row `key`, wherever it is nested. */
export function patchRow(
  rows: readonly FieldRow[],
  key: string,
  patch: Partial<FieldRow>,
): FieldRow[] {
  return rows.map((row) =>
    row.key === key
      ? { ...row, ...patch }
      : row.children.length > 0
        ? { ...row, children: patchRow(row.children, key, patch) }
        : row,
  );
}

/** Appends `row` to the top level (`parent` null) or to the nested rows of `parent`. */
export function appendRow(
  rows: readonly FieldRow[],
  parent: string | null,
  row: FieldRow,
): FieldRow[] {
  if (parent === null) return [...rows, row];
  return rows.map((r) =>
    r.key === parent
      ? { ...r, children: [...r.children, row] }
      : { ...r, children: appendRow(r.children, parent, row) },
  );
}

/** Removes the row `key`, wherever it is nested. */
export function dropRow(rows: readonly FieldRow[], key: string): FieldRow[] {
  return rows
    .filter((row) => row.key !== key)
    .map((row) =>
      row.children.length > 0 ? { ...row, children: dropRow(row.children, key) } : row,
    );
}

/** A new contract starts with `reservationId`, string, required (prototype). */
export function initialCreateValues(makeKey: () => string): ContractFormValues {
  return {
    name: '',
    title: '',
    description: '',
    risk: 'medium',
    approvalPolicy: 'None',
    rows: [
      {
        ...newFieldRow(makeKey()),
        name: 'reservationId',
        required: true,
        description: 'Reservation reference',
      },
    ],
    note: '',
  };
}

/** A new version starts from the live version, with an empty change note. */
export function initialVersionValues(
  contract: ContractDetail,
  makeKey: () => string,
): ContractFormValues {
  return {
    name: contract.name,
    title: contract.title,
    description: contract.description,
    risk: contract.risk,
    approvalPolicy: contract.approvalPolicy,
    rows: contract.current.fields.map((field) => rowFromField(field, makeKey)),
    note: '',
  };
}

export function parseOptions(text: string): string[] {
  return text
    .split('|')
    .map((option) => option.trim())
    .filter((option) => option.length > 0);
}

const isBlank = (row: FieldRow): boolean =>
  row.name.trim() === '' &&
  row.description.trim() === '' &&
  row.options.trim() === '' &&
  row.children.every(isBlank);

/**
 * Row keys by the issue path of the input they became: `fields.0`, `fields.0.fields.1`,
 * `fields.2.items.fields.0`.
 */
export type RowPaths = Record<string, string>;

/** The service's field inputs, skipping rows left completely empty, recording each row's path. */
function fieldInputsAt(rows: readonly FieldRow[], prefix: string, paths: RowPaths) {
  const fields: ContractFieldInput[] = [];
  for (const row of rows) {
    if (isBlank(row)) continue;
    const path = `${prefix}.${fields.length}`;
    paths[path] = row.key;
    fields.push(fieldInput(row, path, paths));
  }
  return fields;
}

/** Nested rows as fields, left out when there are none (an object of any keys). */
function childInputs(row: FieldRow, prefix: string, paths: RowPaths) {
  const fields = fieldInputsAt(row.children, prefix, paths);
  return fields.length > 0 ? { fields } : {};
}

function fieldInput(row: FieldRow, path: string, paths: RowPaths): ContractFieldInput {
  const base = {
    name: row.name.trim(),
    type: row.type,
    required: row.required,
    description: row.description,
  };
  if (row.type === 'enum') return { ...base, options: parseOptions(row.options) };
  if (row.type === 'string') return row.format === 'none' ? base : { ...base, format: row.format };
  if (row.type === 'object') return { ...base, ...childInputs(row, `${path}.fields`, paths) };
  if (row.type === 'list' && row.itemType !== 'any') {
    const items: ContractFieldItemInput = { type: row.itemType };
    if (row.itemType === 'enum') items.options = parseOptions(row.options);
    if (row.itemType === 'string' && row.format !== 'none') items.format = row.format;
    if (row.itemType === 'object')
      Object.assign(items, childInputs(row, `${path}.items.fields`, paths));
    return { ...base, items };
  }
  return base;
}

function fieldInputs(rows: readonly FieldRow[]): { fields: ContractFieldInput[]; paths: RowPaths } {
  const paths: RowPaths = {};
  return { fields: fieldInputsAt(rows, 'fields', paths), paths };
}

const TOP_LEVEL = new Set(['name', 'title', 'description', 'risk', 'approvalPolicy', 'note']);

/** The input an issue belongs to within a row: options (its own or its items'), description or name. */
function rowPart(rest: readonly string[]): 'options' | 'description' | 'name' {
  if (rest[0] === 'options' || (rest[0] === 'items' && rest[1] === 'options')) return 'options';
  return rest[0] === 'description' ? 'description' : 'name';
}

/**
 * Maps issue paths (`fields.1.name`, `fields.0.fields.2.name`, from zod or the server) to the
 * dialog's error keys. `paths` are the row keys of the submitted fields by path.
 */
export function errorsFromIssues(
  issues: Readonly<Record<string, string>>,
  paths: Readonly<RowPaths>,
): FormErrors {
  const errors: FormErrors = {};
  const put = (key: string, message: string) => {
    if (!(key in errors)) errors[key] = message;
  };
  for (const [path, message] of Object.entries(issues)) {
    const segments = path.split('.');
    const [head, index] = segments;
    if (head === 'fields' && index !== undefined && /^\d+$/.test(index)) {
      // The deepest row the path names.
      let found: { row: string; rest: string[] } | null = null;
      for (let end = segments.length; end >= 2 && !found; end -= 1) {
        const row = paths[segments.slice(0, end).join('.')];
        if (row) found = { row, rest: segments.slice(end) };
      }
      if (found) {
        put(`fields.${found.row}.${rowPart(found.rest)}`, message);
        continue;
      }
    }
    if (head === 'fields' && index === undefined) put('fields', message);
    else if (head && TOP_LEVEL.has(head) && index === undefined) put(head, message);
    else put('form', message);
  }
  return errors;
}

function issuesOf(error: { issues: { path: PropertyKey[]; message: string }[] }) {
  const issues: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.map(String).join('.');
    if (!(path in issues)) issues[path] = issue.message;
  }
  return issues;
}

export function validateCreate(values: ContractFormValues): FormResult<CreateContractInput> {
  const { fields, paths } = fieldInputs(values.rows);
  const input: CreateContractInput = {
    name: values.name.trim(),
    title: values.title,
    description: values.description,
    risk: values.risk,
    approvalPolicy: values.approvalPolicy,
    fields,
  };
  const parsed = createContractSchema.safeParse(input);
  if (!parsed.success)
    return { ok: false, errors: errorsFromIssues(issuesOf(parsed.error), paths) };
  return {
    ok: true,
    input: {
      ...input,
      title: input.title.trim(),
      description: values.description.trim(),
      approvalPolicy: values.approvalPolicy.trim(),
    },
  };
}

export function validateVersion(
  values: ContractFormValues,
  expectedVersion: number,
  options: { confirmRiskDowngrade?: boolean } = {},
): FormResult<PublishContractVersionInput> {
  const { fields, paths } = fieldInputs(values.rows);
  const input: PublishContractVersionInput = {
    expectedVersion,
    title: values.title,
    description: values.description,
    fields,
    risk: values.risk,
    approvalPolicy: values.approvalPolicy,
    note: values.note,
    ...(options.confirmRiskDowngrade ? { confirmRiskDowngrade: true } : {}),
  };
  const parsed = publishContractVersionSchema.safeParse(input);
  if (!parsed.success)
    return { ok: false, errors: errorsFromIssues(issuesOf(parsed.error), paths) };
  return {
    ok: true,
    input: {
      ...input,
      title: input.title.trim(),
      description: values.description.trim(),
      approvalPolicy: values.approvalPolicy.trim(),
      note: input.note.trim(),
    },
  };
}

/** Row keys of the fields a submit sends by path, for mapping the server's issue paths back. */
export function submittedRowPaths(rows: readonly FieldRow[]): RowPaths {
  return fieldInputs(rows).paths;
}

/** Builder rows for stored fields, nested fields included (also a flow trigger's inputs, D-245). */
export function rowsFromFields(
  fields: readonly ContractField[],
  makeKey: () => string,
): FieldRow[] {
  return fields.map((field) => rowFromField(field, makeKey));
}

/**
 * The rows as field inputs (blank rows left out) and the row keys by issue path (`fields.0`), for
 * editors that check the fields alone (a flow trigger's inputs, D-245).
 */
export function fieldInputsOfRows(rows: readonly FieldRow[]): {
  fields: ContractFieldInput[];
  paths: RowPaths;
} {
  return fieldInputs(rows);
}
