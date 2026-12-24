// Invoice download (FR-120, D-159, D-285): a one-page A4 PDF drawn from the stored invoice row on
// request, with no object storage and no dependency. It uses the standard Helvetica fonts every
// PDF reader has (WinAnsiEncoding), so it embeds nothing; text outside that character set is
// shown as "?". The document states only what the invoice record holds: number, organisation,
// dates, status and amount. No VAT, address or legal entity is invented.

import { formatPence, type InvoiceStatus } from '@weir/schemas';

export interface InvoiceDocumentInput {
  number: string;
  orgName: string;
  /** ISO timestamps as finance recorded them; the period is shown as UTC calendar dates. */
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  amountPence: number;
  status: InvoiceStatus;
  /** The organisation's time zone, for the issue and generation dates (as the invoice list). */
  timeZone: string;
  /** When the document was generated (the request's clock). */
  generatedAt: string;
}

const STATUS_WORDS: Record<InvoiceStatus, string> = {
  issued: 'Issued',
  paid: 'Paid',
  void: 'Void',
};

/** `weir-invoice-INV-2026-011.pdf`; invoice numbers are capitals, digits and hyphens. */
export const invoiceFileName = (number: string): string =>
  `weir-invoice-${number.replace(/[^A-Z0-9-]/g, '')}.pdf`;

/** "1 November 2026" in `timeZone` (UTC when the zone is unknown). */
export function invoiceDate(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(date);
  }
}

// Advance widths (1/1000 em) of Helvetica and Helvetica-Bold for codes 32 to 126 (Adobe AFM);
// other WinAnsi characters are measured as 556, the width of "£" and the digits.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
  222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667,
  611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556,
  278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

type Font = 'regular' | 'bold';

/** WinAnsi codes of the few characters above Latin-1 that invoices may contain. */
const WIN_ANSI_EXTRA: Record<string, number> = {
  '€': 0x80,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
};

/** The WinAnsi byte of each character; anything else becomes "?". */
function winAnsi(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text.normalize('NFC')) {
    const code = char.codePointAt(0) ?? 63;
    if (code >= 32 && code <= 126) bytes.push(code);
    else if (code >= 0xa0 && code <= 0xff) bytes.push(code);
    else bytes.push(WIN_ANSI_EXTRA[char] ?? 63);
  }
  return bytes;
}

/** Width of `text` in points at `size`. */
export function textWidth(text: string, font: Font, size: number): number {
  const table = font === 'bold' ? HELVETICA_BOLD : HELVETICA;
  let units = 0;
  for (const byte of winAnsi(text)) {
    units += byte >= 32 && byte <= 126 ? (table[byte - 32] ?? 556) : 556;
  }
  return (units * size) / 1000;
}

/** A PDF string literal: printable ASCII as is, `\`, `(` and `)` escaped, the rest in octal. */
function pdfString(text: string): string {
  let out = '(';
  for (const byte of winAnsi(text)) {
    if (byte === 0x5c || byte === 0x28 || byte === 0x29) out += `\\${String.fromCharCode(byte)}`;
    else if (byte >= 32 && byte <= 126) out += String.fromCharCode(byte);
    else out += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return `${out})`;
}

/** Splits `text` into lines no wider than `width` points (a long word is cut). */
export function wrapText(text: string, font: Font, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, font, size) <= width) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    let rest = word;
    while (textWidth(rest, font, size) > width && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && textWidth(rest.slice(0, cut), font, size) > width) cut -= 1;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line) lines.push(line);
  return lines;
}

const PAGE = { width: 595.28, height: 841.89 } as const;
const LEFT = 56;
const RIGHT = PAGE.width - 56;

const n = (value: number): string => (Math.round(value * 100) / 100).toString();

/** Drawing operators for one page. */
class Page {
  readonly ops: string[] = [];

  text(x: number, y: number, text: string, font: Font, size: number, grey = false): void {
    const name = font === 'bold' ? 'F2' : 'F1';
    this.ops.push(
      `BT ${grey ? '0.42 g' : '0 g'} /${name} ${n(size)} Tf ${n(x)} ${n(y)} Td ${pdfString(text)} Tj ET`,
    );
  }

  right(xRight: number, y: number, text: string, font: Font, size: number, grey = false): void {
    this.text(xRight - textWidth(text, font, size), y, text, font, size, grey);
  }

  rule(y: number, weight = 0.5): void {
    this.ops.push(`0.8 G ${n(weight)} w ${n(LEFT)} ${n(y)} m ${n(RIGHT)} ${n(y)} l S`);
  }
}

/** The invoice's lines, for the PDF and its tests. */
export function invoiceLines(input: InvoiceDocumentInput): {
  description: string;
  total: string;
  due: string;
  status: string;
  note: string;
} {
  // Finance records the period as calendar dates (midnight or end of day UTC, D-159).
  const period = `${invoiceDate(input.periodStart, 'UTC')} to ${invoiceDate(input.periodEnd, 'UTC')}`;
  const due = input.status === 'issued' ? input.amountPence : 0;
  return {
    description: `Weir subscription, ${period}`,
    total: formatPence(input.amountPence),
    due: formatPence(due),
    status: STATUS_WORDS[input.status] ?? 'Issued',
    note:
      input.status === 'void'
        ? 'This invoice was voided and is not payable.'
        : input.status === 'paid'
          ? 'This invoice has been paid. Thank you.'
          : 'Payment is due on the terms of your agreement with Weir.',
  };
}

/** The invoice as a PDF file. */
export function invoicePdf(input: InvoiceDocumentInput): Uint8Array {
  const lines = invoiceLines(input);
  const page = new Page();
  let y = PAGE.height - 72;
  page.text(LEFT, y, 'Weir', 'bold', 22);
  page.right(RIGHT, y, 'Invoice', 'bold', 22);
  y -= 22;
  page.right(RIGHT, y, input.number, 'regular', 11, true);
  y -= 20;
  page.rule(y);

  // Billed to (left) and the invoice details (right).
  const top = y - 28;
  page.text(LEFT, top, 'Billed to', 'bold', 10, true);
  let left = top - 16;
  for (const line of wrapText(input.orgName, 'regular', 12, 230).slice(0, 3)) {
    page.text(LEFT, left, line, 'regular', 12);
    left -= 15;
  }
  const details: [string, string][] = [
    ['Invoice number', input.number],
    ['Issued', invoiceDate(input.issuedAt, input.timeZone)],
    ['Status', lines.status],
  ];
  let right = top;
  for (const [label, value] of details) {
    page.text(330, right, label, 'regular', 10, true);
    page.right(RIGHT, right, value, 'regular', 10);
    right -= 16;
  }

  // The line and the totals.
  y = Math.min(left, right) - 28;
  page.text(LEFT, y, 'Description', 'bold', 10, true);
  page.right(RIGHT, y, 'Amount', 'bold', 10, true);
  y -= 8;
  page.rule(y);
  y -= 18;
  const description = wrapText(lines.description, 'regular', 11, 360);
  page.right(RIGHT, y, lines.total, 'regular', 11);
  for (const line of description) {
    page.text(LEFT, y, line, 'regular', 11);
    y -= 15;
  }
  y -= 3;
  page.rule(y);
  y -= 22;
  page.text(360, y, 'Total', 'bold', 11);
  page.right(RIGHT, y, lines.total, 'bold', 11);
  y -= 18;
  page.text(360, y, 'Amount due', 'regular', 11);
  page.right(RIGHT, y, lines.due, 'regular', 11);
  y -= 36;
  page.text(LEFT, y, lines.note, 'regular', 10);

  // Footer.
  let footer = 96;
  const generated = `Generated by Weir on ${invoiceDate(input.generatedAt, input.timeZone)} from the invoice record. Amounts are in pounds sterling (GBP).`;
  for (const line of wrapText(generated, 'regular', 9, RIGHT - LEFT)) {
    page.text(LEFT, footer, line, 'regular', 9, true);
    footer -= 12;
  }

  const content = page.ops.join('\n');
  const created = input.generatedAt.replace(/[-:T]/g, '').slice(0, 14);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(PAGE.width)} ${n(PAGE.height)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Title ${pdfString(`Invoice ${input.number}`)} /Producer (Weir) /CreationDate (D:${created}Z) >>`,
  ];
  // Everything above is ASCII, so string offsets are byte offsets.
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${offset.toString().padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
