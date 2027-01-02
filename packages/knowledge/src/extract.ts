// Text extraction for uploads (SPEC FR-50, FR-51, D-121): txt and md as they are, html through
// htmlToText, docx through mammoth (to HTML, so Word headings become headings), pdf through unpdf
// (Mozilla pdf.js, serverless build, pure JavaScript). Nothing is fetched: mammoth may not open
// linked files, images are never read, and pdf.js loads no fonts, workers or remote resources.
// Errors are fixed codes; no file content reaches an error message or a log.

import {
  KNOWLEDGE_LIMITS,
  KNOWLEDGE_MEDIA_TYPES,
  type KnowledgeDocumentError,
  type KnowledgeMediaType,
} from '@weir/schemas';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { extractTextItems, getDocumentProxy } from 'unpdf';
import { cleanText } from './clean';
import { htmlToText } from './html';

/** Extraction failed for a reason retrying cannot fix. */
export class ExtractionError extends Error {
  override readonly name = 'ExtractionError';
  readonly code: KnowledgeDocumentError;

  constructor(code: KnowledgeDocumentError, options?: { cause?: unknown }) {
    super(`Extraction failed: ${code}.`, options);
    this.code = code;
  }
}

/**
 * Uncompressed bytes a docx may expand to, and its entries. Pictures count only towards the first
 * limit: they are never read, and uncompressed ones can be large. The XML of a document with all
 * the text one may hold is 5 to 25 MB.
 */
const DOCX_LIMITS = {
  maxUncompressedBytes: 200 * 1024 * 1024,
  maxXmlBytes: 50 * 1024 * 1024,
  maxEntries: 5_000,
} as const;
/** The XML parts of a docx. */
const XML_PART = /\.(?:xml|rels)$/i;
/** XML parts that are never read: properties and other programs' data. */
const UNREAD_PART = /^(?:customXml|docProps)\//i;
/** Pages read from one PDF. */
const PDF_MAX_PAGES = 2_000;

const DOCX = KNOWLEDGE_MEDIA_TYPES['.docx'];

/**
 * Sums the uncompressed sizes in a ZIP's central directory without inflating anything. Throws
 * `unreadable` for a malformed archive or ZIP64 (never needed for a 10 MB upload), and `too_complex`
 * for one that would expand past DOCX_LIMITS.
 */
export function assertZipWithinLimits(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: 22 bytes plus a comment of up to 65,535.
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ExtractionError('unreadable');
  const entries = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entries > DOCX_LIMITS.maxEntries || directoryOffset === 0xffffffff) {
    throw new ExtractionError('unreadable');
  }
  let offset = directoryOffset;
  let total = 0;
  let xml = 0;
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > bytes.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
      throw new ExtractionError('unreadable');
    }
    const uncompressed = view.getUint32(offset + 24, true);
    if (uncompressed === 0xffffffff) throw new ExtractionError('unreadable');
    total += uncompressed;
    const nameLength = view.getUint16(offset + 28, true);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength);
    if (XML_PART.test(new TextDecoder().decode(name))) xml += uncompressed;
    if (total > DOCX_LIMITS.maxUncompressedBytes || xml > DOCX_LIMITS.maxXmlBytes) {
      throw new ExtractionError('too_complex');
    }
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    offset += 46 + nameLength + extraLength + commentLength;
  }
}

const decodeUtf8 = (bytes: Uint8Array) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new ExtractionError('unreadable', { cause: error });
  }
};

/** Where the tag whose name starts at `from` ends, or -1. A `>` in a quoted value is part of it. */
function tagEnd(xml: string, from: number): number {
  for (let i = from; i < xml.length; i++) {
    const char = xml[i];
    if (char === '>') return i;
    if (char === '<') return -1;
    if (char === '"' || char === "'") {
      i = xml.indexOf(char, i + 1);
      if (i < 0) return -1;
    }
  }
  return -1;
}

/**
 * Whether every tag, comment, CDATA section and instruction of `xml` is closed, in one pass. Word
 * writes nothing else, and no document type either: the format does not allow one.
 */
export function isCompleteXml(xml: string): boolean {
  let at = xml.indexOf('<');
  while (at >= 0) {
    let end: number;
    if (xml.startsWith('<?', at)) end = xml.indexOf('?>', at + 2);
    else if (xml.startsWith('<!--', at)) end = xml.indexOf('-->', at + 4);
    else if (xml.startsWith('<![CDATA[', at)) end = xml.indexOf(']]>', at + 9);
    else if (xml.startsWith('<!', at)) return false;
    else end = tagEnd(xml, at + 1);
    if (end < 0) return false;
    at = xml.indexOf('<', end + 1);
  }
  return true;
}

async function docxToText(bytes: Uint8Array): Promise<string> {
  assertZipWithinLimits(bytes);
  try {
    const zip = await JSZip.loadAsync(bytes);
    for (const part of zip.filter((name) => XML_PART.test(name) && !UNREAD_PART.test(name))) {
      if (!isCompleteXml(await part.async('string'))) throw new ExtractionError('unreadable');
    }
    const result = await mammoth.convertToHtml(
      { buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
      {
        externalFileAccess: false,
        // Images are dropped without being read.
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      },
    );
    return htmlToText(result.value);
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    throw new ExtractionError('unreadable', { cause: error });
  }
}

/** One positioned run of PDF text (unpdf `extractTextItems`). */
export interface PdfTextItem {
  str: string;
  y: number;
  fontSize: number;
  hasEOL: boolean;
}

interface PdfLine {
  text: string;
  size: number;
  y: number;
}

function pdfLines(items: readonly PdfTextItem[]): PdfLine[] {
  const lines: PdfLine[] = [];
  let current: PdfLine | null = null;
  for (const item of items) {
    if (current && Math.abs(item.y - current.y) > 2) {
      lines.push(current);
      current = null;
    }
    current ??= { text: '', size: 0, y: item.y };
    current.text += item.str;
    if (item.str.trim()) current.size = Math.max(current.size, item.fontSize);
    if (item.hasEOL) {
      lines.push(current);
      current = null;
    }
  }
  if (current) lines.push(current);
  return lines.filter((line) => line.text.trim());
}

/**
 * Text of PDF pages with headings recovered from font sizes (D-121): the most common size by
 * characters is body text; short lines in a larger size become `#` headings, the largest size
 * first. Body lines closer than 1.6 line heights join into one paragraph.
 */
export function pdfItemsToText(pages: readonly (readonly PdfTextItem[])[]): string {
  const all = pages.map(pdfLines);
  const weight = new Map<number, number>();
  for (const line of all.flat()) {
    const size = Math.round(line.size);
    weight.set(size, (weight.get(size) ?? 0) + line.text.length);
  }
  const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const headingSizes = [...weight.keys()].filter((s) => s >= body * 1.15).sort((a, b) => b - a);
  const out: string[] = [];
  for (const lines of all) {
    let previous: PdfLine | null = null;
    for (const line of lines) {
      const text = line.text.replace(/\s+/g, ' ').trim();
      const level = headingSizes.indexOf(Math.round(line.size));
      if (level >= 0 && text.length <= 120) {
        out.push(`\n\n${'#'.repeat(Math.min(level + 1, 6))} ${text}\n\n`);
        previous = null;
        continue;
      }
      const joined = previous && previous.y - line.y <= Math.max(previous.size, 1) * 1.6;
      out.push(joined ? ` ${text}` : `\n\n${text}`);
      previous = line;
    }
    out.push('\n\n');
  }
  return out.join('');
}

async function pdfToText(bytes: Uint8Array): Promise<string> {
  try {
    // pdf.js may transfer (detach) the buffer it is given, so it gets a copy. No fonts, no fetches
    // and no XFA forms: text extraction needs none of them (the serverless build never evals).
    const pdf = await getDocumentProxy(new Uint8Array(bytes), {
      useSystemFonts: false,
      useWorkerFetch: false,
      enableXfa: false,
      disableFontFace: true,
      stopAtErrors: false,
      verbosity: 0,
    });
    try {
      if (pdf.numPages > PDF_MAX_PAGES) throw new ExtractionError('too_long');
      const { items } = await extractTextItems(pdf);
      return pdfItemsToText(items);
    } finally {
      // Frees the document and its fake worker.
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    // Encrypted, damaged or not really a PDF.
    throw new ExtractionError('unreadable', { cause: error });
  }
}

/**
 * The cleaned text of an upload, with Markdown headings where the format has them. Throws
 * ExtractionError `unreadable`, `empty`, `too_long` or `too_complex`. Takes as long as the document
 * needs: the engine calls it in a process with limits (read.ts).
 */
export async function extractDocumentText(
  bytes: Uint8Array,
  mediaType: KnowledgeMediaType,
): Promise<string> {
  let raw: string;
  switch (mediaType) {
    case 'text/plain':
    case 'text/markdown':
      raw = decodeUtf8(bytes);
      break;
    case 'text/html':
      raw = htmlToText(decodeUtf8(bytes));
      break;
    case 'application/pdf':
      raw = await pdfToText(bytes);
      break;
    case DOCX:
      raw = await docxToText(bytes);
      break;
    default:
      throw new ExtractionError('unreadable');
  }
  const text = cleanText(raw);
  if (!text) throw new ExtractionError('empty');
  if (text.length > KNOWLEDGE_LIMITS.maxExtractedChars) throw new ExtractionError('too_long');
  return text;
}
