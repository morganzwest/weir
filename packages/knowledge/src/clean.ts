// Text cleaning before chunking (SPEC FR-51 "extract, clean, chunk", D-121): one line ending,
// Unicode NFC, no control characters, single spaces, at most one blank line in a row.

// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​﻿]/g;

/** Cleaned text: trimmed lines, NFC, no control characters, no runs of blank lines. */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .normalize('NFC')
    .replace(CONTROL, '')
    .replace(/[\t ]/g, ' ')
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
