// MCP tool summaries (D-305): the builder palette shows a model-written summary of at most 10
// words of what a connector tool does, made once when the tool is first enabled. Until there is
// one (no provider, the call failed, or the tool was enabled before summaries existed) the palette
// shortens the server's description instead, so an entry is never long. Both helpers are pure and
// shared by core (which checks the model's answer) and the console (which shortens).

export const MCP_TOOL_SUMMARY_LIMITS = {
  /** Most words in a summary or a shortened description. */
  words: 10,
  /** Most characters in a summary (the `mcp_tools_summary_check` constraint). */
  chars: 80,
} as const;

const ELLIPSIS = '…';

/** Cuts `text` to whole words within the limits; true in `cut` when anything was dropped. */
function clip(text: string): { text: string; cut: boolean } {
  const words = text.split(' ').filter(Boolean);
  let kept = words.slice(0, MCP_TOOL_SUMMARY_LIMITS.words);
  let cut = kept.length < words.length;
  // Leave room for the ellipsis.
  while (kept.length > 1 && kept.join(' ').length > MCP_TOOL_SUMMARY_LIMITS.chars - 1) {
    kept = kept.slice(0, -1);
    cut = true;
  }
  let out = kept.join(' ');
  if (out.length > MCP_TOOL_SUMMARY_LIMITS.chars - 1) {
    out = out.slice(0, MCP_TOOL_SUMMARY_LIMITS.chars - 1);
    cut = true;
  }
  return { text: out, cut };
}

const trailingPunctuation = /[\s.,;:!?…\-–—]+$/u;

/**
 * The palette's fallback for a tool without a summary: the description's first sentence, at most
 * 10 words (and 80 characters), with an ellipsis when it was cut. No trailing full stop. Empty for
 * an empty description.
 */
export function shortToolDescription(description: string): string {
  const flat = description.replace(/\s+/gu, ' ').trim();
  if (!flat) return '';
  // The first sentence: up to the first full stop, question or exclamation mark before a space.
  const end = flat.search(/[.!?](\s|$)/u);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  const { text, cut } = clip(sentence);
  const bare = text.replace(trailingPunctuation, '');
  if (!bare) return '';
  return cut ? `${bare}${ELLIPSIS}` : bare;
}

/**
 * Checks a model's summary (D-305): one line, no wrapping quotes, labels or Markdown, at most 10
 * words and 80 characters, no trailing full stop. Null when nothing usable is left.
 */
export function cleanToolSummary(raw: string): string | null {
  let text = raw
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  // A label the model may add ("Summary: …").
  text = text.replace(/^(summary|tool summary)\s*[:\-–—]\s*/iu, '');
  // Wrapping quotes, backticks and emphasis, repeatedly ("**“Lists rooms”**").
  for (let i = 0; i < 3; i += 1) {
    text = text.replace(/^["'`*_“”‘’«»\s]+|["'`*_“”‘’«»\s]+$/gu, '');
  }
  text = text.replace(/[<>{}[\]`]/gu, '').trim();
  if (!/\p{L}/u.test(text)) return null;
  const { text: clipped } = clip(text);
  const bare = clipped.replace(trailingPunctuation, '');
  if (bare.length < 2) return null;
  return bare;
}
