// HTML to text with Markdown headings (D-121), so the chunker can split HTML and Word documents
// on their headings. Parses only: nothing is fetched or executed (scripts, styles, images, frames
// and links are never loaded), and invisible content is dropped.

import { Parser } from 'htmlparser2';

/** Elements whose content is never text. */
const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'canvas',
  'select',
  'button',
]);

/** Elements that end a paragraph. */
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'blockquote',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'figure',
  'figcaption',
  'address',
  'hr',
  'form',
  'fieldset',
  'details',
  'summary',
]);

const HEADING = /^h([1-6])$/;

/** The text of an HTML document, with `#` headings, paragraphs, list items and table rows. */
export function htmlToText(html: string): string {
  const out: string[] = [];
  let skipDepth = 0;
  let preDepth = 0;
  let heading: { level: number; text: string[] } | null = null;

  const write = (text: string) => {
    if (heading) heading.text.push(text);
    else out.push(text);
  };
  const breakParagraph = () => {
    if (!heading) out.push('\n\n');
  };

  const parser = new Parser(
    {
      onopentag(name) {
        if (SKIP.has(name)) {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;
        const level = HEADING.exec(name)?.[1];
        if (level) {
          out.push('\n\n');
          heading = { level: Number(level), text: [] };
          return;
        }
        if (name === 'pre') {
          preDepth += 1;
          breakParagraph();
        } else if (name === 'br') write('\n');
        else if (name === 'li') {
          if (!heading) out.push('\n- ');
        } else if (name === 'tr') {
          if (!heading) out.push('\n');
        } else if (name === 'td' || name === 'th') write(' ');
        else if (BLOCK.has(name)) breakParagraph();
      },
      ontext(text) {
        if (skipDepth > 0) return;
        write(preDepth > 0 ? text : text.replace(/\s+/g, ' '));
      },
      onclosetag(name) {
        if (SKIP.has(name)) {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;
        if (heading && HEADING.test(name)) {
          const text = heading.text.join('').replace(/\s+/g, ' ').trim();
          if (text) out.push(`${'#'.repeat(heading.level)} ${text}\n\n`);
          heading = null;
          return;
        }
        if (name === 'pre') {
          preDepth = Math.max(0, preDepth - 1);
          breakParagraph();
        } else if (BLOCK.has(name)) breakParagraph();
      },
    },
    { decodeEntities: true, lowerCaseTags: true },
  );
  parser.write(html);
  parser.end();
  return out
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n');
}
