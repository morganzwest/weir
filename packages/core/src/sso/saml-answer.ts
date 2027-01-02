// The shape of a posted SAMLResponse, checked before it is parsed (FR-12, ADR 0003).

/**
 * Longest SAMLResponse accepted, in base64 characters: about 260 KB of XML. A usual answer has 5 to
 * 15 KB. Each group adds 100 to 300 bytes, so an answer with 500 groups stays under 165 KB.
 */
export const SAML_RESPONSE_MAX_CHARS = 350_000;

/**
 * Most of each in one answer. Without groups there are about 60 tags, at most 10 deep, with fewer
 * than 10 attributes each. A group takes two tags as one more value and four as its own attribute.
 */
const MOST = { tags: 2_500, tagChars: 8_000, attributes: 30, depth: 20 };

/** Where the tag that opens at `open` ends, or -1 if it does not end or is over a limit. */
function endOfTag(xml: string, open: number): number {
  const limit = Math.min(xml.length, open + MOST.tagChars);
  let quote = '';
  let values = 0;
  for (let at = open + 1; at < limit; at += 1) {
    const char = xml.charAt(at);
    if (char === '<') return -1;
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
      values += 1;
      if (values > MOST.attributes) return -1;
    } else if (char === '>') {
      return at;
    }
  }
  return -1;
}

/**
 * Whether `xml` is only tags and text after its XML declaration, within the limits above: no
 * document type, processing instruction, comment or CDATA, and no bracket outside a tag. This does
 * not show that the document is well formed, so a strict parser still has to read it.
 */
function hasAnswerShape(xml: string): boolean {
  let at = /^\s*<\?xml\s[^<>]*\?>/.exec(xml)?.[0].length ?? 0;
  let tags = 0;
  let depth = 0;
  for (;;) {
    const open = xml.indexOf('<', at);
    const text = xml.slice(at, open === -1 ? xml.length : open);
    if (text.includes('>')) return false;
    if (open === -1) return tags > 0 && depth === 0;
    const next = xml.charAt(open + 1);
    if (next === '!' || next === '?') return false;
    const end = endOfTag(xml, open);
    tags += 1;
    if (end === -1 || tags > MOST.tags) return false;
    if (next === '/') depth -= 1;
    else if (xml.charAt(end - 1) !== '/') depth += 1;
    if (depth < 0 || depth > MOST.depth) return false;
    at = end + 1;
  }
}

/** The XML in a posted SAMLResponse, or null if it is too long or does not have the right shape. */
export function readSamlAnswer(samlResponse: string): string | null {
  if (samlResponse.length > SAML_RESPONSE_MAX_CHARS) return null;
  // Decoded exactly as node-saml does it, so that both read the same text.
  const xml = Buffer.from(samlResponse, 'base64').toString('utf8');
  return hasAnswerShape(xml) ? xml : null;
}
