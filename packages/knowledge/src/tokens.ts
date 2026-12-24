// Token estimate (D-121): ceil(characters / 4), the rule of thumb providers document for English
// text and the estimate D-118 already uses for Google's embeddings. Vendor-neutral and
// deterministic; FR-51's 500-token target is approximate by design.

/** Estimated tokens of `text`. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Characters that fit in `tokens` estimated tokens. */
export const charsForTokens = (tokens: number): number => tokens * 4;
