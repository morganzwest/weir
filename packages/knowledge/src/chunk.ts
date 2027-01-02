// The chunker (SPEC FR-51, D-121): split on headings first, then pack each section into chunks of
// at most the target size (500 estimated tokens), each chunk after the first repeating the last
// 60 tokens of the one before. Input is cleaned text with Markdown headings (extract.ts turns
// HTML, Word and PDF into that shape). Pure and deterministic.

import { CHUNKING } from '@weir/schemas';
import { charsForTokens, estimateTokens } from './tokens';

export interface ChunkOptions {
  /** Title of chunks before the first heading (the document title). */
  title: string;
  targetTokens?: number;
  overlapTokens?: number;
}

export interface TextChunk {
  ordinal: number;
  title: string;
  text: string;
  tokens: number;
}

const HEADING = /^ {0,3}#{1,6}[ \t](.+)$/;
const FENCE = /^ {0,3}(```|~~~)/;
const MAX_TITLE = 300;

interface Section {
  title: string;
  body: string;
  /** Started by a heading (not the text before the first one). */
  explicit: boolean;
}

/**
 * The title of a Markdown heading line without its closing `#`s ("## Parking ##"), or null when
 * the line is not a heading. The closing part is taken off from the end, reading each character
 * once.
 */
function headingTitle(line: string): string | null {
  const rest = HEADING.exec(line)?.[1]?.replace(/^[ \t]+/, '');
  if (rest === undefined) return null;
  // The title keeps at least one character: "# #" is headed "#".
  let end = rest.length;
  const back = (chars: string) => {
    while (end > 1 && chars.includes(rest[end - 1] as string)) end -= 1;
  };
  back(' \t');
  back('#');
  back(' \t');
  return rest.slice(0, end).trim();
}

function splitSections(text: string, documentTitle: string): Section[] {
  const sections: Section[] = [];
  let current = { title: documentTitle, lines: [] as string[], explicit: false };
  let inFence = false;
  const finish = () =>
    sections.push({
      title: current.title,
      body: current.lines.join('\n').trim(),
      explicit: current.explicit,
    });
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    const heading = inFence ? null : headingTitle(line);
    if (heading !== null) {
      finish();
      current = { title: heading, lines: [], explicit: true };
    } else {
      current.lines.push(line);
    }
  }
  finish();

  // A heading with no text of its own joins the next section, as its first line.
  const merged: Section[] = [];
  let carry: string[] = [];
  let carryTitle = documentTitle;
  for (const section of sections) {
    if (!section.body) {
      if (section.explicit) {
        carry.push(section.title);
        carryTitle = section.title;
      }
      continue;
    }
    const body = carry.length > 0 ? `${carry.join('\n\n')}\n\n${section.body}` : section.body;
    merged.push({ ...section, body });
    carry = [];
  }
  if (carry.length > 0)
    merged.push({ title: carryTitle, body: carry.join('\n\n'), explicit: true });
  return merged;
}

interface Unit {
  text: string;
  /** What joins it to the unit before: a paragraph break or a space. */
  sep: string;
}

/** Splits `text` into pieces of at most `budget` tokens: by words, and giant words by characters. */
function byWords(text: string, budget: number): string[] {
  const maxChars = charsForTokens(budget);
  const pieces: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (word.length > maxChars) {
      if (current) pieces.push(current);
      current = '';
      for (let i = 0; i < word.length; i += maxChars) pieces.push(word.slice(i, i + maxChars));
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (estimateTokens(candidate) <= budget) current = candidate;
    else {
      pieces.push(current);
      current = word;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Paragraphs, then sentences, then words: every unit at most `budget` tokens. */
function splitUnits(body: string, budget: number): Unit[] {
  const units: Unit[] = [];
  for (const paragraph of body.split(/\n{2,}/)) {
    const text = paragraph.trim();
    if (!text) continue;
    if (estimateTokens(text) <= budget) {
      units.push({ text, sep: '\n\n' });
      continue;
    }
    let first = true;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const pieces = estimateTokens(sentence) <= budget ? [sentence] : byWords(sentence, budget);
      for (const piece of pieces) {
        units.push({ text: piece, sep: first ? '\n\n' : ' ' });
        first = false;
      }
    }
  }
  return units;
}

/** The last `tokens` of `text`, starting at a word boundary. */
function tail(text: string, tokens: number): string {
  const chars = charsForTokens(tokens);
  if (text.length <= chars) return text;
  const slice = text.slice(text.length - chars);
  const space = slice.search(/\s/);
  return (space >= 0 ? slice.slice(space) : slice).trim();
}

/** Packs one section's body into chunk texts. */
function packSection(body: string, target: number, overlap: number): string[] {
  if (estimateTokens(body) <= target) return [body];
  // Room for the overlap and one separator in every chunk.
  const units = splitUnits(body, target - overlap - 1);
  const texts: string[] = [];
  let current = '';
  let hasOwn = false;
  for (const unit of units) {
    const candidate = current ? `${current}${unit.sep}${unit.text}` : unit.text;
    if (estimateTokens(candidate) <= target) {
      current = candidate;
      hasOwn = true;
      continue;
    }
    if (hasOwn) texts.push(current);
    const prefix = overlap > 0 && hasOwn ? tail(current, overlap) : '';
    current = prefix ? `${prefix}${unit.sep}${unit.text}` : unit.text;
    hasOwn = true;
  }
  if (hasOwn && current) texts.push(current);
  return texts;
}

/** FR-51 chunks of cleaned text, in document order. */
export function chunkText(text: string, options: ChunkOptions): TextChunk[] {
  const target = options.targetTokens ?? CHUNKING.targetTokens;
  const overlap = options.overlapTokens ?? CHUNKING.overlapTokens;
  if (!(target > 0) || overlap < 0 || overlap >= target) {
    throw new RangeError('The overlap must be smaller than the target.');
  }
  const chunks: TextChunk[] = [];
  const documentTitle = options.title.trim() || 'Untitled';
  for (const section of splitSections(text, documentTitle)) {
    const title = section.title.slice(0, MAX_TITLE);
    for (const body of packSection(section.body, target, overlap)) {
      const trimmed = body.trim();
      if (!trimmed) continue;
      chunks.push({
        ordinal: chunks.length,
        title,
        text: trimmed,
        tokens: estimateTokens(trimmed),
      });
    }
  }
  return chunks;
}
