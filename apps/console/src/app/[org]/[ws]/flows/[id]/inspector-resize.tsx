'use client';

// The inspector column's width and the handle on its left edge that resizes it (pointer drag,
// arrow keys, Home and End, double-click to reset). The preferred width is kept per browser and
// read after mount, so the server render and hydration always use the default.

import { cn } from '@weir/ui';
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  clampInspectorWidth,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_WIDTH_KEY,
  inspectorMaxWidth,
  inspectorWidthForDrag,
  inspectorWidthForKey,
  parseInspectorWidth,
} from '../../../../../lib/flow-builder/inspector-width';

function readStored(): number | null {
  try {
    return parseInspectorWidth(window.localStorage.getItem(INSPECTOR_WIDTH_KEY));
  } catch {
    return null;
  }
}

function writeStored(width: number | null): void {
  try {
    if (width === null) window.localStorage.removeItem(INSPECTOR_WIDTH_KEY);
    else window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
  } catch {
    // Storage can be unavailable (private mode, quota); the width still applies to this page.
  }
}

export interface InspectorWidth {
  /** The width to render: the preference clamped to this viewport. */
  width: number;
  /** The window's width once mounted, else null. */
  viewport: number | null;
  /** Shows a width without saving it (while dragging). */
  preview: (width: number) => void;
  /** Applies and saves a width. */
  commit: (width: number) => void;
  /** Back to the default, forgetting the saved preference. */
  reset: () => void;
}

export function useInspectorWidth(): InspectorWidth {
  const [preferred, setPreferred] = useState(INSPECTOR_DEFAULT_WIDTH);
  const [viewport, setViewport] = useState<number | null>(null);

  useEffect(() => {
    const stored = readStored();
    if (stored !== null) setPreferred(stored);
    const update = () => setViewport(window.innerWidth);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const preview = useCallback((width: number) => setPreferred(width), []);
  const commit = useCallback((width: number) => {
    setPreferred(width);
    writeStored(width);
  }, []);
  const reset = useCallback(() => {
    setPreferred(INSPECTOR_DEFAULT_WIDTH);
    writeStored(null);
  }, []);

  return {
    // Kept as preferred, clamped only for display, so widening the window again restores it.
    width: viewport === null ? preferred : clampInspectorWidth(preferred, viewport),
    viewport,
    preview,
    commit,
    reset,
  };
}

/** The separator on the inspector's left edge. Place it inside the (positioned) inspector. */
export function InspectorResizeHandle({
  width,
  viewport,
  preview,
  commit,
  reset,
  className,
}: InspectorWidth & { className?: string }) {
  const drag = useRef<{ startX: number; startWidth: number; last: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const viewportNow = () => viewport ?? window.innerWidth;

  // Restores text selection if the component goes away mid-drag.
  useEffect(
    () => () => {
      document.body.style.removeProperty('user-select');
    },
    [],
  );

  const end = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    setDragging(false);
    document.body.style.removeProperty('user-select');
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    commit(state.last);
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable splitter has no native element; <hr> cannot take focus or values.
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize inspector"
      aria-controls="flow-inspector"
      aria-valuenow={width}
      aria-valuemin={INSPECTOR_MIN_WIDTH}
      aria-valuemax={viewport === null ? undefined : inspectorMaxWidth(viewport)}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      data-dragging={dragging ? '' : undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { startX: event.clientX, startWidth: width, last: width };
        setDragging(true);
        document.body.style.setProperty('user-select', 'none');
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (!state) return;
        const next = inspectorWidthForDrag(
          state.startWidth,
          state.startX,
          event.clientX,
          viewportNow(),
        );
        if (next === state.last) return;
        state.last = next;
        preview(next);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={reset}
      onKeyDown={(event) => {
        const next = inspectorWidthForKey(event.key, event.shiftKey, width, viewportNow());
        if (next === null) return;
        event.preventDefault();
        commit(next);
      }}
      className={cn(
        'group/resize absolute inset-y-0 left-0 z-20 w-2 -translate-x-1/2 cursor-col-resize touch-none select-none outline-none',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="mx-auto block h-full w-0.5 bg-transparent transition-colors group-hover/resize:bg-ring group-focus-visible/resize:bg-ring group-data-[dragging]/resize:bg-ring motion-reduce:transition-none"
      />
    </div>
  );
}
