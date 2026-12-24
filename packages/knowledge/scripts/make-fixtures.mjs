// Builds the binary NQG fixtures (D-121) from the text below: `House rules.pdf` (a hand-written
// PDF 1.4 with Helvetica text, as a word processor's "Save as PDF" would produce) and
// `Cancellation and refund policy.docx` (a minimal WordprocessingML package with Heading 1 and
// Heading 2 styles). Deterministic output; run from the repository root after editing the text:
//   node packages/knowledge/scripts/make-fixtures.mjs

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'nqg');

const HOUSE_RULES = [
  ['h1', 'House rules'],
  ['p', 'These rules keep Arvel buildings pleasant for every guest and for our neighbours.'],
  ['h2', 'House rules §1'],
  ['p', 'Quiet hours are 22:00 to 08:00. Parties and events are not permitted.'],
  ['h2', 'House rules §2'],
  [
    'p',
    'The number of guests may not exceed the occupancy on the booking. Visitors must leave by 22:00.',
  ],
  ['h2', 'House rules §3'],
  [
    'p',
    'Smoking, including e-cigarettes, is not permitted in apartments or on balconies. A £150 cleaning fee applies.',
  ],
  ['h2', 'House rules §4'],
  [
    'p',
    'Pets are not allowed, except assistance dogs. Tell us before arrival so we can prepare the apartment.',
  ],
];

const REFUND_POLICY = [
  ['h1', 'Cancellation and refund policy'],
  ['p', 'This policy applies to direct bookings with Arvel Apartments.'],
  ['h2', 'Refund policy §1'],
  ['p', 'Cancellations more than 14 days before arrival receive a full refund.'],
  ['h2', 'Refund policy §2'],
  [
    'p',
    'For early departures, unused nights are refundable at 50% when notified 24 hours in advance, or in full for documented emergencies.',
  ],
  ['h2', 'Refund policy §3'],
  [
    'p',
    'Cancellations within 14 days of arrival are refunded at 50%, and not at all within 48 hours.',
  ],
  ['h2', 'Refund policy §4'],
  [
    'p',
    'All refunds over £100 need Finance approval. Refunds are returned to the original payment method within 5 to 10 working days.',
  ],
];

// ---------------------------------------------------------------------------------------------
// PDF

const pdfString = (text) =>
  `(${text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;

function wrap(text, width) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && `${line} ${word}`.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function makePdf(blocks) {
  const ops = ['BT', '50 790 Td'];
  for (const [kind, text] of blocks) {
    const size = kind === 'h1' ? 18 : kind === 'h2' ? 13 : 11;
    const font = kind === 'p' ? '/F1' : '/F2';
    ops.push(`${font} ${size} Tf`, `${size + 6} TL`);
    if (kind !== 'h1') ops.push('T*');
    for (const line of wrap(text, 90)) ops.push(`${pdfString(line)} Tj`, 'T*');
  }
  ops.push('ET');
  const content = Buffer.from(ops.join('\n'), 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    null,
    '<< /Title (House rules) /Producer (Weir fixtures) >>',
  ];
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let length = parts[0].length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk =
      body === null
        ? Buffer.concat([
            Buffer.from(`${i + 1} 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'),
            content,
            Buffer.from('\nendstream\nendobj\n', 'latin1'),
          ])
        : Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
    parts.push(chunk);
    length += chunk.length;
  });
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R /Info 7 0 R >>`,
    'startxref',
    String(length),
    '%%EOF',
    '',
  ].join('\n');
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------
// DOCX

const xmlEscape = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function makeDocx(blocks) {
  const style = { h1: 'Heading1', h2: 'Heading2' };
  const body = blocks
    .map(([kind, text]) => {
      const props = style[kind] ? `<w:pPr><w:pStyle w:val="${style[kind]}"/></w:pPr>` : '';
      return `<w:p>${props}<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
    })
    .join('');
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const zip = new JSZip();
  const date = new Date('2026-12-01T00:00:00Z');
  const add = (name, text) => zip.file(name, text, { date });
  add(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
  );
  add(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  add(
    'word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  );
  add(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`,
  );
  add(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

writeFileSync(join(out, 'House rules.pdf'), makePdf(HOUSE_RULES));
writeFileSync(join(out, 'Cancellation and refund policy.docx'), await makeDocx(REFUND_POLICY));
process.stdout.write('Wrote House rules.pdf and Cancellation and refund policy.docx\n');
