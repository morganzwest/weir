'use client';

// What every template field of the open step shares (D-153): the draft, the step, the catalog, the
// contract types and the step's broken references. Provided once by the inspector panel so the
// step forms need no extra props.

import type { FlowDraft, TemplateReferenceProblem, ValueSchemaContext } from '@weir/schemas';
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { InspectorCatalog } from '../../../../../../lib/flow-builder/inspector-catalog';
import type { BuilderContext, BuilderNode } from '../../../../../../lib/flow-builder/registry';
import {
  referenceProblemsOf,
  valueSchemaContext,
} from '../../../../../../lib/flow-builder/value-picker';

export interface ValuePickerScope {
  draft: FlowDraft;
  node: BuilderNode;
  context: BuilderContext;
  catalog: InspectorCatalog | undefined;
  valueCtx: ValueSchemaContext;
  /** Broken template references of this step. */
  problems: readonly TemplateReferenceProblem[];
  readOnly: boolean;
  /**
   * D-256: only the trigger event's values (a Jev's rules render `{{ event.* }}` only), so the
   * picker hides earlier steps and the run.
   */
  eventOnly?: boolean;
}

const ScopeContext = createContext<ValuePickerScope | null>(null);

export function ValuePickerScopeProvider({
  node,
  context,
  readOnly,
  eventOnly = false,
  children,
}: {
  node: BuilderNode;
  context: BuilderContext;
  readOnly: boolean;
  eventOnly?: boolean;
  children: ReactNode;
}) {
  const { draft, catalog } = context;
  const scope = useMemo<ValuePickerScope>(() => {
    const valueCtx = valueSchemaContext(draft, catalog);
    return {
      draft,
      node,
      context,
      catalog,
      valueCtx,
      problems: referenceProblemsOf(draft, node.id, valueCtx),
      readOnly,
      eventOnly,
    };
  }, [draft, node, context, catalog, readOnly, eventOnly]);
  return <ScopeContext.Provider value={scope}>{children}</ScopeContext.Provider>;
}

/** The scope, or null outside an inspector (the field then works as plain text). */
export const useValuePickerScope = (): ValuePickerScope | null => useContext(ScopeContext);
