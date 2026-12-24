// Builder keyboard shortcuts (T5.1, SPEC FR-62, prototype build-pages §3.3). Cmd on macOS and
// Ctrl elsewhere; both are accepted so a remapped keyboard still works. Only Save works while the
// focus is in a text field; nothing works while a dialog, sheet or the command palette is open.

// D-157 adds the context menu's shortcuts: select all, rename (F2), fit to screen (Shift 1) and
// zoom to 100% (Shift 0). Copy, cut and paste use the browser's clipboard events instead.

export type BuilderCommand =
  | 'save'
  | 'undo'
  | 'redo'
  | 'duplicate'
  | 'delete'
  | 'escape'
  | 'selectAll'
  | 'rename'
  | 'fit'
  | 'zoomReset';

export interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  /** Physical key, for Shift 1 and Shift 0 whatever the layout makes of them. */
  code?: string;
}

export function builderCommandFor(
  event: KeyLike,
  state: { typing: boolean; dialogOpen: boolean },
): BuilderCommand | null {
  if (state.dialogOpen || event.altKey) return null;
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (mod && key === 's') return 'save';
  if (state.typing) return null;
  if (mod && key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (mod && key === 'y') return 'redo';
  if (mod && key === 'd') return 'duplicate';
  if (mod && key === 'a' && !event.shiftKey) return 'selectAll';
  if (mod) return null;
  if (event.shiftKey && event.code === 'Digit1') return 'fit';
  if (event.shiftKey && event.code === 'Digit0') return 'zoomReset';
  if (key === 'f2') return 'rename';
  if (key === 'delete' || key === 'backspace') return 'delete';
  if (key === 'escape') return 'escape';
  return null;
}

/** True when the key goes to a text field (inputs, text areas, selects, editors). */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  return element.closest('input, textarea, select, [contenteditable="true"], .cm-editor') !== null;
}
