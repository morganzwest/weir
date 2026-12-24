// The value picker's model (T5.3, D-153): which sources a template setting of a step can read,
// how many of their fields fit the setting's type, the fields split into "fits", "unknown type"
// and "other", search across every source, and sample values. Pure; the sources and type rules
// come from @weir/schemas so the picker and publish validation agree.

import {
  type Fit,
  type FlowDraft,
  fieldPath,
  flowTriggerInputFields,
  formatPath,
  lookupSegments,
  type SettingType,
  type TemplateReferenceProblem,
  templateReferenceProblems,
  VALUE_TYPE_LABELS,
  type ValueField,
  type ValueSchemaContext,
  type ValueSource,
  valueFits,
  valueSources,
} from '@weir/schemas';
import type { InspectorCatalog } from './inspector-catalog';

/**
 * Contract fields from the inspector catalog, for typing trigger data and emit data; a "Called by
 * a flow" trigger's own fields (D-245); and the inputs of the flows Run flow and For each call.
 */
export function valueSchemaContext(
  draft: FlowDraft,
  catalog: InspectorCatalog | undefined,
): ValueSchemaContext {
  const contracts = catalog?.contracts ?? [];
  const trigger =
    draft.trigger.kind === 'contract'
      ? contracts.find((c) => c.id === draft.trigger.contractId)?.fields
      : flowTriggerInputFields(draft.trigger);
  return {
    triggerFields: trigger,
    contractFields: (event) => contracts.find((c) => c.name === event)?.fields,
    calledFlowFields: (flowId) => catalog?.flows.find((f) => f.id === flowId)?.inputs ?? undefined,
  };
}

/** Broken template references of one step (the inspector's alert and broken chips). */
export function referenceProblemsOf(
  draft: FlowDraft,
  nodeId: string,
  ctx: ValueSchemaContext,
): TemplateReferenceProblem[] {
  return templateReferenceProblems(draft, ctx).filter((p) => p.nodeId === nodeId);
}

/**
 * Template references that a delete breaks (D-153 toast): problems naming the deleted step that
 * the draft did not have before. Grouped by the step that holds them.
 */
export function referencesBrokenByDelete(
  before: FlowDraft,
  nodeId: string,
  ctx: ValueSchemaContext,
): { count: number; nodeIds: string[] } {
  const node = before.nodes.find((n) => n.id === nodeId);
  if (!node) return { count: 0, nodeIds: [] };
  const after: FlowDraft = {
    ...before,
    nodes: before.nodes.filter((n) => n.id !== nodeId),
    edges: before.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
  };
  const key = (p: TemplateReferenceProblem) => `${p.nodeId}|${p.setting}|${p.path}`;
  const existing = new Set(templateReferenceProblems(before, ctx).map(key));
  const broken = templateReferenceProblems(after, ctx).filter(
    (p) => p.stepName === node.name && !existing.has(key(p)),
  );
  const nodeIds = [...new Set(broken.map((p) => p.nodeId))];
  return { count: broken.length, nodeIds };
}

export interface PickerSource {
  readonly source: ValueSource;
  /** Fields that fit the setting's type. */
  readonly fits: number;
}

export interface PickerGroups {
  /** D-247: the list item, for a For each step's inputs only. */
  readonly item: readonly PickerSource[];
  readonly trigger: readonly PickerSource[];
  readonly steps: readonly PickerSource[];
  readonly run: readonly PickerSource[];
}

const fitOf = (field: ValueField, type: SettingType): Fit => valueFits(field.type, type);

/** D-309: a Jev decision step's outputs (declared in `@weir/schemas`). */
export { jevOutputFields } from '@weir/schemas';

/**
 * Sources by group; within a group, sources with more fitting fields first (stable). `item` adds
 * the list item a For each child is for (D-247).
 */
export function pickerGroups(
  draft: FlowDraft,
  nodeId: string,
  type: SettingType,
  ctx: ValueSchemaContext,
  options: { readonly item?: boolean } = {},
): PickerGroups {
  const all = valueSources(draft, nodeId, ctx, options).map((source) => ({
    source,
    fits: source.fields.filter((f) => fitOf(f, type) === 'fits').length,
  }));
  const group = (name: ValueSource['group']) =>
    all
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.source.group === name)
      .sort((a, b) => b.entry.fits - a.entry.fits || a.index - b.index)
      .map(({ entry }) => entry);
  return {
    item: group('item'),
    trigger: group('trigger'),
    steps: group('steps'),
    run: group('run'),
  };
}

export interface SplitFields {
  readonly fits: readonly ValueField[];
  readonly unknown: readonly ValueField[];
  readonly other: readonly ValueField[];
}

/** One source's fields: the ones that fit, the ones of unknown type, then the rest. */
export function splitFields(source: ValueSource, type: SettingType): SplitFields {
  const fits: ValueField[] = [];
  const unknown: ValueField[] = [];
  const other: ValueField[] = [];
  for (const field of source.fields) {
    const fit = fitOf(field, type);
    if (fit === 'fits') fits.push(field);
    else if (fit === 'unknown') unknown.push(field);
    else other.push(field);
  }
  return { fits, unknown, other };
}

export interface SearchHit {
  readonly source: ValueSource;
  readonly field: ValueField;
  readonly fit: Fit;
}

const normalise = (text: string) => text.toLowerCase().replace(/[\s_›.-]+/g, '');

/** Fields of every source whose label, path or source name matches; fitting ones first. */
export function searchValues(groups: PickerGroups, query: string, type: SettingType): SearchHit[] {
  const needle = normalise(query);
  if (needle === '') return [];
  const hits: SearchHit[] = [];
  for (const { source } of [...groups.item, ...groups.trigger, ...groups.steps, ...groups.run]) {
    for (const field of source.fields) {
      const haystack = normalise(
        `${source.name} ${field.label} ${formatPath(fieldPath(source, field))}`,
      );
      if (haystack.includes(needle)) hits.push({ source, field, fit: fitOf(field, type) });
    }
  }
  const rank = (fit: Fit) => (fit === 'fits' ? 0 : fit === 'unknown' ? 1 : 2);
  return hits
    .map((hit, index) => ({ hit, index }))
    .sort((a, b) => rank(a.hit.fit) - rank(b.hit.fit) || a.index - b.index)
    .map(({ hit }) => hit);
}

/** "3 numbers", "1 number", "no numbers"; free text and any-value settings count "values". */
export function fitCountLabel(count: number, type: SettingType): string {
  const generic = type === 'text' || type === 'json';
  const label = generic ? { one: 'value', many: 'values' } : VALUE_TYPE_LABELS[type];
  if (count === 0) return `no ${label.many}`;
  return `${count} ${count === 1 ? label.one : label.many}`;
}

const MAX_SAMPLE = 40;

/**
 * A sample value for a field, as short text: from the newest test run of this flow (step outputs
 * only), else the schema's example, else null.
 */
export function sampleText(
  catalog: InspectorCatalog | undefined,
  source: ValueSource,
  field: ValueField,
): string | null {
  let value: unknown;
  const output =
    source.nodeId && source.group === 'steps' ? catalog?.samples?.[source.nodeId] : undefined;
  if (output !== undefined) {
    const found = lookupSegments(output, field.segments);
    if (found.found) value = found.value;
  }
  if (value === undefined) value = field.example;
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return null;
  return text.length > MAX_SAMPLE ? `${text.slice(0, MAX_SAMPLE - 1)}…` : text;
}
