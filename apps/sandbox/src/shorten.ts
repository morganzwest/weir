/**
 * The first `maxChars` of a value as text, as a copy. A plain `slice` shares memory with the
 * original string, so keeping the short one would keep all of the original too.
 */
export const shorten = (value: unknown, maxChars: number): string =>
  Buffer.from(String(value).slice(0, maxChars), 'utf16le').toString('utf16le');
