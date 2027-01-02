// The shape a SAMLResponse must have before it is parsed (FR-12, ADR 0003).

import { describe, expect, it } from 'vitest';
import { readSamlAnswer, SAML_RESPONSE_MAX_CHARS } from './saml-answer';

const base64 = (xml: string) => Buffer.from(xml).toString('base64');
const read = (xml: string) => readSamlAnswer(base64(xml));
const repeat = (count: number, part: string) => `<a>${part.repeat(count)}</a>`;
const nested = (depth: number) => '<a>'.repeat(depth) + '</a>'.repeat(depth);
const withAttributes = (count: number) =>
  `<a ${Array.from({ length: count }, (_, n) => `b${n}=""`).join(' ')}/>`;

describe('readSamlAnswer', () => {
  it.each([
    ['tags and text', '<a b="1"><c/>text &amp; &#65;</a>'],
    ['an XML declaration', '<?xml version="1.0" encoding="UTF-8"?>\n<a/>'],
    ['a byte order mark and blank lines', '\uFEFF\n<?xml version="1.0"?>\n<a/>\n'],
    ['a closing bracket and quotes in an attribute', `<a b="x > y's" c='"'/>`],
    ['quotes in text', `<a>it's "quoted"</a>`],
    ['2,500 tags', repeat(2_498, '<b/>')],
    ['20 levels', nested(20)],
    ['30 attributes in a tag', withAttributes(30)],
    ['a tag of 8,000 characters', `<a b="${'x'.repeat(7_991)}"/>`],
  ])('reads an answer with %s', (_, xml) => {
    expect(read(xml)).toBe(xml);
  });

  it.each([
    ['no tags', 'text'],
    ['a document type', '<!DOCTYPE a><a/>'],
    ['a document type in lower case', '<!doctype a><a/>'],
    ['a processing instruction', '<a><?b c?></a>'],
    ['a processing instruction after the declaration', '<?xml version="1.0"?><?b c?><a/>'],
    ['a second XML declaration', '<?xml version="1.0"?><?xml version="1.0"?><a/>'],
    ['a processing instruction that does not end', '<a><?b '],
    ['a comment', '<a><!-- b --></a>'],
    ['CDATA', '<a><![CDATA[b]]></a>'],
    ['an opening bracket in text', '<a>b < c</a>'],
    ['a closing bracket in text', '<a>b > c</a>'],
    ['a closing bracket after the root element', '<a/>>'],
    ['an opening bracket in an attribute', '<a b="<"/>'],
    ['a tag that does not end', '<a><b'],
    ['a quote that does not end', '<a b="></a>'],
    ['a missing end tag', '<a><b></a>'],
    ['an end tag too many', '<a/></a>'],
    ['more than 2,500 tags', repeat(2_499, '<b/>')],
    ['more than 20 levels', nested(21)],
    ['more than 30 attributes in a tag', withAttributes(31)],
    ['a tag of more than 8,000 characters', `<a b="${'x'.repeat(7_992)}"/>`],
  ])('refuses an answer with %s', (_, xml) => {
    expect(read(xml)).toBeNull();
  });

  it('refuses an answer that is longer than the limit', () => {
    const ofLength = (chars: number) => base64(`<a>${'x'.repeat((chars / 4) * 3 - 7)}</a>`);
    expect(ofLength(SAML_RESPONSE_MAX_CHARS)).toHaveLength(SAML_RESPONSE_MAX_CHARS);
    expect(readSamlAnswer(ofLength(SAML_RESPONSE_MAX_CHARS))).not.toBeNull();
    expect(readSamlAnswer(ofLength(SAML_RESPONSE_MAX_CHARS + 4))).toBeNull();
  });
});
