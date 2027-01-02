import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectUploadType, KNOWLEDGE_MEDIA_TYPES } from '@weir/schemas';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { cleanText } from './clean';
import {
  assertZipWithinLimits,
  ExtractionError,
  extractDocumentText,
  isCompleteXml,
  pdfItemsToText,
} from './extract';
import { htmlToText } from './html';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'nqg');
const fixture = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const DOCX = KNOWLEDGE_MEDIA_TYPES['.docx'];

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExtractionError) return error.code;
    throw error;
  }
  throw new Error('Expected extraction to fail.');
}

describe('cleanText', () => {
  it('normalises line endings, spaces, control characters and blank lines', () => {
    expect(cleanText('﻿a\r\nb\u0007  c\t d\n\n\n\n e  f  ')).toBe('a\nb c d\n\n e f');
  });
});

describe('pdfItemsToText', () => {
  it('turns larger font sizes into headings and joins wrapped lines', () => {
    const item = (str: string, y: number, fontSize: number) => ({ str, y, fontSize, hasEOL: true });
    const text = pdfItemsToText([
      [
        item('Title', 800, 18),
        item('Section', 770, 13),
        item('First line of a long', 750, 11),
        item('paragraph.', 733, 11),
        item('Next paragraph after a gap.', 690, 11),
      ],
    ]);
    expect(cleanText(text)).toBe(
      '# Title\n\n## Section\n\nFirst line of a long paragraph.\n\nNext paragraph after a gap.',
    );
  });
});

describe('htmlToText', () => {
  it('keeps headings as Markdown and drops scripts, styles and head content', () => {
    const text = cleanText(
      htmlToText(
        '<html><head><title>T</title><script>alert(1)</script></head><body><h2>Rules &amp; fees</h2><p>One<br>two</p><style>p{}</style><ul><li>a</li><li>b</li></ul><table><tr><td>x</td><td>y</td></tr></table></body></html>',
      ),
    );
    expect(text).toBe('## Rules & fees\n\nOne\ntwo\n\n- a\n- b\n\nx y');
    expect(text).not.toContain('alert');
  });
});

describe('extractDocumentText (D-121)', () => {
  it('reads Markdown and text as they are', async () => {
    const md = await extractDocumentText(fixture('Check-in policy.md'), 'text/markdown');
    expect(md).toContain('## Check-in policy §2.2');
    expect(md).toContain('carries a £25 fee');
    const txt = await extractDocumentText(
      fixture('Maintenance SLA and contractors.txt'),
      'text/plain',
    );
    expect(txt).toContain('Cityflow Plumbing');
  });

  it('reads HTML without its script, style or images', async () => {
    const text = await extractDocumentText(fixture('Getting around.html'), 'text/html');
    expect(text).toContain('## Getting around §2 Airports');
    expect(text).toContain('- Heathrow: Elizabeth line from Liverpool Street');
    expect(text).not.toContain('never be indexed');
    expect(text).not.toContain('font-family');
    expect(text).not.toContain('images.example');
  });

  it('reads a PDF text layer', async () => {
    const bytes = fixture('House rules.pdf');
    expect(detectUploadType('House rules.pdf', bytes)).toEqual({
      ok: true,
      mediaType: 'application/pdf',
    });
    const text = await extractDocumentText(bytes, 'application/pdf');
    expect(text).toContain('# House rules\n\nThese rules keep Arvel buildings pleasant');
    expect(text).toContain('## House rules §1\n\nQuiet hours are 22:00 to 08:00.');
    // Wrapped lines join into one paragraph.
    expect(text).toContain('A £150 cleaning fee applies.');
  });

  it('reads Word headings as Markdown headings', async () => {
    const bytes = fixture('Cancellation and refund policy.docx');
    expect(detectUploadType('Cancellation and refund policy.docx', bytes)).toEqual({
      ok: true,
      mediaType: DOCX,
    });
    const text = await extractDocumentText(bytes, DOCX);
    expect(text).toContain('# Cancellation and refund policy');
    expect(text).toContain('## Refund policy §4\n\nAll refunds over £100 need Finance approval.');
  });

  it('fails unreadable, empty and invalid files with fixed codes', async () => {
    expect(await codeOf(extractDocumentText(new TextEncoder().encode('  \n '), 'text/plain'))).toBe(
      'empty',
    );
    expect(
      await codeOf(
        extractDocumentText(new TextEncoder().encode('%PDF-1.4 broken'), 'application/pdf'),
      ),
    ).toBe('unreadable');
    expect(await codeOf(extractDocumentText(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]), DOCX))).toBe(
      'unreadable',
    );
    expect(
      await codeOf(extractDocumentText(new Uint8Array([0xff, 0xfe, 0xfd]), 'text/plain')),
    ).toBe('unreadable');
    const html = new TextEncoder().encode('<script>only code</script>');
    expect(await codeOf(extractDocumentText(html, 'text/html'))).toBe('empty');
  });

  it('refuses a docx that would expand past the limits without inflating it', async () => {
    /** A docx of one part that claims to be `mib` MB in the central directory. */
    const claiming = async (part: string, mib: number) => {
      const zip = new JSZip();
      zip.file(part, '<w:document/>', { createFolders: false });
      const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < bytes.byteLength - 4; i++) {
        if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, mib * 1024 * 1024, true);
      }
      return bytes;
    };
    const bomb = await claiming('word/media/image1.bmp', 300);
    const longXml = await claiming('word/document.xml', 60);
    const picture = await claiming('word/media/image1.bmp', 60);
    expect(() =>
      assertZipWithinLimits(fixture('Cancellation and refund policy.docx')),
    ).not.toThrow();
    expect(() => assertZipWithinLimits(picture)).not.toThrow();
    expect(await codeOf(extractDocumentText(bomb, DOCX))).toBe('too_complex');
    expect(await codeOf(extractDocumentText(longXml, DOCX))).toBe('too_complex');
  });

  it('accepts only XML in which everything is closed', () => {
    for (const xml of [
      '<?xml version="1.0"?>\n<w:p a="1 > 0" b=\'"\'><!-- < --><![CDATA[a < b]]><w:t/>x &lt; y</w:p>',
      '',
    ]) {
      expect(isCompleteXml(xml), xml).toBe(true);
    }
    for (const xml of ['<a', '<a b="c>', '<a <b>', '<a><!-- x', '<a><![CDATA[x', '<!DOCTYPE a>']) {
      expect(isCompleteXml(xml), xml).toBe(false);
    }
  });
});

describe('detectUploadType', () => {
  const text = (s: string) => new TextEncoder().encode(s);
  it('takes the type from the extension and checks it against the bytes', () => {
    expect(detectUploadType('Rules.MD', text('# Rules'))).toEqual({
      ok: true,
      mediaType: 'text/markdown',
    });
    expect(detectUploadType('notes.exe', text('x'))).toEqual({
      ok: false,
      reason: 'unsupported_type',
    });
    expect(detectUploadType('fake.pdf', text('hello'))).toEqual({
      ok: false,
      reason: 'type_mismatch',
    });
    expect(detectUploadType('fake.docx', text('hello'))).toEqual({
      ok: false,
      reason: 'type_mismatch',
    });
    expect(detectUploadType('binary.txt', new Uint8Array([104, 0, 105]))).toEqual({
      ok: false,
      reason: 'not_text',
    });
    expect(detectUploadType('latin1.txt', new Uint8Array([0xa3, 0x32]))).toEqual({
      ok: false,
      reason: 'not_text',
    });
    expect(detectUploadType('empty.txt', new Uint8Array())).toEqual({ ok: false, reason: 'empty' });
    expect(detectUploadType('a/b.txt', text('x'))).toEqual({ ok: false, reason: 'bad_name' });
    expect(detectUploadType('big.txt', new Uint8Array(10 * 1024 * 1024 + 1).fill(97))).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });
});
