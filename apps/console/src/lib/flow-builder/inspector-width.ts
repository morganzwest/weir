// Width of the flow builder's inspector column (resizable by its left edge). Pure, for the
// resize handle and its unit tests: the default, the clamp to [300 px, 45% of the viewport], the
// keyboard steps and the per-browser preference stored in localStorage.

/** localStorage key holding the preferred width in px; absent means the default. */
export const INSPECTOR_WIDTH_KEY = 'weir.flowInspectorWidth';

export const INSPECTOR_DEFAULT_WIDTH = 340;
export const INSPECTOR_MIN_WIDTH = 300;
/** The inspector never takes more than this share of the viewport. */
const INSPECTOR_MAX_FRACTION = 0.45;
/** Arrow keys move the edge this far; with Shift, the larger step. */
const INSPECTOR_KEY_STEP = 16;
const INSPECTOR_KEY_STEP_LARGE = 48;

/** The widest the inspector can be in this viewport (never below the minimum). */
export function inspectorMaxWidth(viewport: number): number {
  return Math.max(INSPECTOR_MIN_WIDTH, Math.floor(viewport * INSPECTOR_MAX_FRACTION));
}

/** `width` rounded and held between the minimum and 45% of `viewport`. */
export function clampInspectorWidth(width: number, viewport: number): number {
  if (!Number.isFinite(width))
    return Math.min(INSPECTOR_DEFAULT_WIDTH, inspectorMaxWidth(viewport));
  return Math.min(inspectorMaxWidth(viewport), Math.max(INSPECTOR_MIN_WIDTH, Math.round(width)));
}

/** A stored preference, or null when it is missing or not a usable number. */
export function parseInspectorWidth(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const width = Number(value);
  return Number.isFinite(width) && width > 0 ? Math.round(width) : null;
}

/**
 * The width a key on the resize handle asks for, or null when the key does nothing. The handle
 * sits on the inspector's left edge, so Left widens it and Right narrows it.
 */
export function inspectorWidthForKey(
  key: string,
  shift: boolean,
  width: number,
  viewport: number,
): number | null {
  const step = shift ? INSPECTOR_KEY_STEP_LARGE : INSPECTOR_KEY_STEP;
  switch (key) {
    case 'ArrowLeft':
      return clampInspectorWidth(width + step, viewport);
    case 'ArrowRight':
      return clampInspectorWidth(width - step, viewport);
    case 'Home':
      return INSPECTOR_MIN_WIDTH;
    case 'End':
      return inspectorMaxWidth(viewport);
    default:
      return null;
  }
}

/** The width while dragging: the edge started at `startX` with `startWidth` and is now at `x`. */
export function inspectorWidthForDrag(
  startWidth: number,
  startX: number,
  x: number,
  viewport: number,
): number {
  return clampInspectorWidth(startWidth + (startX - x), viewport);
}
