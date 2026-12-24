// The New contract dialog's plain-language model (D-308): a contract name suggested from the
// title, friendly field kinds that fold the text formats into the type, choice options as a list,
// and the "What agents see" preview lines. Pure, so the dialog and its tests share it.

import type { ContractFieldFormat, ContractItemType } from '@weir/schemas';
import type { FieldRow } from './form';

const STOP_WORDS = new Set(['a', 'an', 'the', 'to', 'for', 'of', 'and', 'or']);

/** Common first words of a title that say what is done; they go last, as in `refund.request`. */
const VERBS = new Set([
  'add',
  'approve',
  'assign',
  'book',
  'cancel',
  'change',
  'check',
  'close',
  'confirm',
  'create',
  'delete',
  'escalate',
  'find',
  'get',
  'issue',
  'list',
  'look',
  'move',
  'notify',
  'open',
  'raise',
  'refund',
  'remove',
  'report',
  'request',
  'reschedule',
  'schedule',
  'send',
  'update',
]);

/**
 * A contract name from its title: lower case words joined with `_`, the action word last after a
 * dot ("Request a refund" is `refund.request`), otherwise the first word first ("Early check-in
 * request" is `early.check_in_request`). Empty when the title has fewer than two words.
 */
export function nameFromTitle(title: string): string {
  const words = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word));
  if (words.length < 2) return '';
  const [first, ...rest] = words as [string, ...string[]];
  const name = VERBS.has(first) ? `${rest.join('_')}.${first}` : `${first}.${rest.join('_')}`;
  return name.slice(0, 200);
}

/** What the Type select offers: the stored type, with text formats as kinds of their own. */
export const FIELD_KINDS = [
  'text',
  'date',
  'time',
  'date-time',
  'email',
  'number',
  'boolean',
  'enum',
  'list',
  'object',
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export const FIELD_KIND_LABELS: Record<FieldKind, string> = {
  text: 'Text',
  date: 'Date',
  time: 'Time',
  'date-time': 'Date and time',
  email: 'Email',
  number: 'Number',
  boolean: 'Yes or no',
  enum: 'One of a list',
  list: 'List',
  object: 'Group of fields',
};

const FORMAT_KINDS: readonly ContractFieldFormat[] = ['date', 'time', 'date-time', 'email'];

/** The kind a row shows in the Type select. */
export function kindOf(row: Pick<FieldRow, 'type' | 'format'>): FieldKind {
  if (row.type === 'string') return row.format === 'none' ? 'text' : row.format;
  return row.type;
}

/** The row change a Type choice makes. */
export function patchForKind(kind: FieldKind): Pick<FieldRow, 'type' | 'format'> {
  if (kind === 'text') return { type: 'string', format: 'none' };
  if ((FORMAT_KINDS as readonly string[]).includes(kind)) {
    return { type: 'string', format: kind as ContractFieldFormat };
  }
  return { type: kind as Exclude<FieldKind, 'text' | ContractFieldFormat>, format: 'none' };
}

/** What a list holds, for the "List of" select. */
export const ITEM_KIND_LABELS: Record<ContractItemType | 'any', string> = {
  any: 'of anything',
  string: 'of text',
  number: 'of numbers',
  boolean: 'of yes or no',
  enum: 'of choices',
  object: 'of groups',
};

/** Choice options are stored as `a | b | c`; the dialog edits them as a list. */
export function splitOptions(text: string): string[] {
  return text
    .split('|')
    .map((option) => option.trim())
    .filter((option) => option.length > 0);
}

/** Adds what was typed (several at once when separated by `|` or commas), skipping repeats. */
export function addOptions(text: string, typed: string): string {
  const current = splitOptions(text);
  const added = typed
    .split(/[|,]/)
    .map((option) => option.trim())
    .filter((option) => option.length > 0 && !current.includes(option));
  return [...current, ...new Set(added)].join(' | ');
}

export function removeOption(text: string, option: string): string {
  return splitOptions(text)
    .filter((o) => o !== option)
    .join(' | ');
}

const FORMAT_WORDS: Record<ContractFieldFormat, string> = {
  date: 'date',
  time: 'time (HH:MM)',
  'date-time': 'date and time',
  email: 'email address',
};

function joinOr(options: readonly string[]): string {
  if (options.length <= 1) return options[0] ?? '';
  return `${options.slice(0, -1).join(', ')} or ${options.at(-1)}`;
}

function shapeWords(
  type: ContractItemType | 'string',
  format: ContractFieldFormat | 'none',
  options: string,
  children: number,
  plural: boolean,
): string {
  switch (type) {
    case 'string':
      return format === 'none' ? 'text' : FORMAT_WORDS[format];
    case 'number':
      return plural ? 'numbers' : 'number';
    case 'boolean':
      return 'yes or no';
    case 'enum': {
      const list = splitOptions(options);
      return list.length > 0 ? joinOr(list) : plural ? 'choices' : 'a choice';
    }
    case 'object':
      return children === 1 ? 'a group of 1 field' : `a group of ${children} fields`;
  }
}

/** One preview line: what the agent must give for this field, in words. */
export function describeField(row: FieldRow): string {
  const shape =
    row.type === 'list'
      ? row.itemType === 'any'
        ? 'list'
        : `list ${ITEM_KIND_LABELS[row.itemType]}`
      : shapeWords(row.type, row.format, row.options, row.children.length, false);
  const detail =
    row.type === 'list' && row.itemType === 'enum' && splitOptions(row.options).length > 0
      ? `list of ${joinOr(splitOptions(row.options))}`
      : row.type === 'list' && row.itemType === 'string' && row.format !== 'none'
        ? `list of ${shapeWords('string', row.format, '', 0, true)}`
        : shape;
  return `${detail}, ${row.required ? 'required' : 'optional'}`;
}
