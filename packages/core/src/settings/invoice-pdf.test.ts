import { describe, expect, it } from 'vitest';
import {
  type InvoiceDocumentInput,
  invoiceDate,
  invoiceFileName,
  invoiceLines,
  invoicePdf,
  textWidth,
  wrapText,
} from './invoice-pdf';

const input: InvoiceDocumentInput = {
  number: 'INV-2026-011',
  orgName: 'Queens Investment Group (UK)',
  periodStart: '2026-11-01T00:00:00.000Z',
  periodEnd: '2026-11-30T00:00:00.000Z',
  issuedAt: '2026-12-01T09:30:00.000Z',
  amountPence: 120_000,
  status: 'issued',
  timeZone: 'Europe/London',
  generatedAt: '2026-12-08T10:00:00.000Z',
};

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

describe('invoice PDF (D-285)', () => {
  it('names the file after the invoice number', () => {
    expect(invoiceFileName('INV-2026-011')).toBe('weir-invoice-INV-2026-011.pdf');
    expect(invoiceFileName('INV/../X')).toBe('weir-invoice-INVX.pdf');
  });

  it('formats dates in a time zone, falling back to UTC', () => {
    expect(invoiceDate('2026-12-01T02:00:00.000Z', 'America/New_York')).toBe('30 November 2026');
    expect(invoiceDate('2026-12-01T02:00:00.000Z', 'Not/AZone')).toBe('1 December 2026');
    expect(invoiceDate('not a date', 'UTC')).toBe('');
  });

  it('shows the period as UTC calendar dates in any time zone', () => {
    const summer = {
      ...input,
      periodStart: '2026-09-01T00:00:00.000Z',
      periodEnd: '2026-09-30T23:59:59.000Z',
    };
    for (const timeZone of ['Europe/London', 'America/New_York', 'Asia/Tokyo']) {
      expect(invoiceLines({ ...summer, timeZone }).description).toBe(
        'Weir subscription, 1 September 2026 to 30 September 2026',
      );
    }
  });

  it('states what is due from the status', () => {
    expect(invoiceLines(input)).toMatchObject({
      description: 'Weir subscription, 1 November 2026 to 30 November 2026',
      total: '£1,200.00',
      due: '£1,200.00',
      status: 'Issued',
    });
    expect(invoiceLines({ ...input, status: 'paid' })).toMatchObject({
      due: '£0.00',
      status: 'Paid',
    });
    expect(invoiceLines({ ...input, status: 'void' })).toMatchObject({
      due: '£0.00',
      status: 'Void',
      note: 'This invoice was voided and is not payable.',
    });
  });

  it('measures text with the Helvetica widths', () => {
    expect(textWidth('0', 'regular', 10)).toBeCloseTo(5.56);
    expect(textWidth('£1', 'bold', 10)).toBeCloseTo(11.12);
    expect(textWidth('Ii', 'regular', 1000)).toBe(278 + 222);
  });

  it('wraps long text and cuts a word longer than the line', () => {
    expect(wrapText('aaa bbb ccc', 'regular', 10, textWidth('aaa bbb', 'regular', 10))).toEqual([
      'aaa bbb',
      'ccc',
    ]);
    const cut = wrapText('x'.repeat(40), 'regular', 10, 50);
    expect(cut.length).toBeGreaterThan(1);
    for (const line of cut) expect(textWidth(line, 'regular', 10)).toBeLessThanOrEqual(50);
  });

  it('writes a well-formed one-page PDF with a correct cross-reference table', () => {
    const bytes = invoicePdf(input);
    const pdf = latin1(bytes);
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('/Count 1');
    expect(pdf).toContain('(INV-2026-011)');
    // "£" is WinAnsi 0xA3, written in octal.
    expect(pdf).toContain('(\\2431,200.00)');
    const startxref = Number(/startxref\n(\d+)\n/.exec(pdf)?.[1]);
    expect(pdf.slice(startxref).startsWith('xref\n0 8\n')).toBe(true);
    const offsets = [...pdf.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1]),
    );
    expect(offsets).toHaveLength(7);
    offsets.forEach((offset, i) => {
      expect(pdf.slice(offset).startsWith(`${i + 1} 0 obj\n`)).toBe(true);
    });
    const length = Number(/\/Length (\d+) >>\nstream\n/.exec(pdf)?.[1]);
    const start = pdf.indexOf('stream\n') + 'stream\n'.length;
    expect(pdf.slice(start + length)).toMatch(/^\nendstream/);
    // Only ASCII bytes: everything else is escaped.
    expect([...bytes].every((b) => b < 128)).toBe(true);
  });

  it('escapes parentheses and backslashes and replaces characters it cannot show', () => {
    const pdf = latin1(invoicePdf({ ...input, orgName: 'A (B) \\ C 日本' }));
    expect(pdf).toContain('(A \\(B\\) \\\\ C ??)');
  });
});
