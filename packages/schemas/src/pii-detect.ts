// Free-text personal data detector (D-268, FR-45, SEC-09). Finds person names, postal addresses,
// UK postcodes, dates of birth, passport and ID numbers, card numbers and IBANs in text, so the
// masker (pii-mask.ts) can replace them with placeholders before the text reaches a model
// provider. Local and deterministic: word lists and context words (pii-names.ts) and validated
// patterns (Luhn for card numbers and Swedish personal numbers, ISO 7064 mod 97 for IBANs, real
// dates for Danish CPR numbers, the Royal Mail postcode format). No model call, no I/O, no clock
// and no randomness, so nothing leaves the tenant and the same text always masks the same way.
//
// The work grows in proportion to the length of the text: repetition is bounded, or a lookbehind
// keeps a pattern from starting again inside the run of characters it has just read.

import {
  AMBIGUOUS_NAMES,
  GIVEN_NAMES,
  HONORIFICS,
  NAME_PARTICLES,
  NOT_NAME_WORDS,
  PLACE_PREFIXES,
  PLACE_WORDS,
  SIGN_OFFS,
  STOP_WORDS,
} from './pii-names';

/** What the detector finds; also the masker's placeholder key (`[person]`, `[iban#2]`). */
const PII_DETECT_KINDS = [
  'iban',
  'card',
  'idNumber',
  'passport',
  'dateOfBirth',
  'address',
  'postcode',
  'person',
] as const;
export type PiiDetectKind = (typeof PII_DETECT_KINDS)[number];

export interface PiiFinding {
  kind: PiiDetectKind;
  /** Offsets in the text (end exclusive). */
  start: number;
  end: number;
  value: string;
}

const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';

// ---------------------------------------------------------------------------------------------
// IBAN: country, check digits and the country's length, valid under ISO 7064 mod 97.

const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AT: 20,
  BE: 16,
  BG: 22,
  CH: 21,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IS: 26,
  IT: 27,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MT: 31,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  QA: 29,
  RO: 24,
  SA: 24,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  TR: 26,
};
const IBAN_START = new RegExp(`${B}[A-Za-z]{2}\\d{2}`, 'gu');

/** ISO 7064 mod 97-10 of an IBAN without spaces: valid when the remainder is 1. */
export function ibanValid(compact: string): boolean {
  const upper = compact.toUpperCase();
  const country = upper.slice(0, 2);
  if (IBAN_LENGTHS[country] !== upper.length || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(upper)) {
    return false;
  }
  const moved = `${upper.slice(4)}${upper.slice(0, 4)}`;
  let remainder = 0;
  for (const ch of moved) {
    const value = ch >= 'A' ? ch.charCodeAt(0) - 55 : ch.charCodeAt(0) - 48;
    remainder = (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

function ibans(text: string, out: PiiFinding[]): void {
  for (const match of text.matchAll(IBAN_START)) {
    const start = match.index;
    const length = IBAN_LENGTHS[match[0].slice(0, 2).toUpperCase()];
    if (!length) continue;
    // Collect the country's length of letters and digits, allowing one space between groups.
    let i = start;
    let compact = '';
    while (i < text.length && compact.length < length) {
      const ch = text[i] as string;
      if (/[A-Za-z0-9]/.test(ch)) compact += ch;
      else if (ch !== ' ' || text[i - 1] === ' ') break;
      i += 1;
    }
    if (compact.length !== length || /[\p{L}\p{N}]/u.test(text[i] ?? '')) continue;
    if (ibanValid(compact)) out.push({ kind: 'iban', start, end: i, value: text.slice(start, i) });
  }
}

// ---------------------------------------------------------------------------------------------
// Card numbers: 13 to 19 digits (spaces or dashes allowed), a card network's first digit, Luhn.

const CARD = new RegExp(`${B}\\d(?:[ -]?\\d){12,18}${E}`, 'gu');

/** The Luhn checksum over a string of digits. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function cards(text: string, out: PiiFinding[]): void {
  for (const match of text.matchAll(CARD)) {
    const digits = match[0].replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !/^[2-6]/.test(digits)) continue;
    if (!luhnValid(digits)) continue;
    out.push({
      kind: 'card',
      start: match.index,
      end: match.index + match[0].length,
      value: match[0],
    });
  }
}

// ---------------------------------------------------------------------------------------------
// ID numbers: UK National Insurance numbers, UK driving licence numbers, Danish CPR and Swedish
// personal numbers, and any number after an ID context ("ID card number", "CPR", "SSN").

const NINO = new RegExp(
  `${B}(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\\d{2} ?\\d{2} ?\\d{2} ?[A-D]${E}`,
  'gu',
);
const UK_DRIVING_LICENCE = new RegExp(`${B}[A-Z9]{5}\\d{6}[A-Z9]{2}\\d[A-Z]{2}${E}`, 'gu');
const PERSONAL_NUMBER = new RegExp(`${B}((?:19|20)?)(\\d{6})[-+](\\d{4})${E}`, 'gu');
const ID_CONTEXT = new RegExp(
  `${B}(?:national\\s+insurance(?:\\s+(?:number|no\\.?))?|ni\\s+(?:number|no\\.?)|(?:national\\s+)?id(?:entity)?\\s+card(?:\\s+(?:number|no\\.?))?|national\\s+id(?:\\s+(?:number|no\\.?))?|id\\s+(?:number|no\\.?|nr\\.?)|identity\\s+(?:number|no\\.?)|driv(?:ing|er'?s)\\s+licen[cs]e(?:\\s+(?:number|no\\.?))?|residence\\s+permit(?:\\s+(?:number|no\\.?))?|document\\s+(?:number|no\\.?)|cpr(?:\\s*(?:number|no\\.?|nr\\.?))?|personnummer|personal\\s+(?:id\\s+)?number|social\\s+security(?:\\s+number)?|ssn|tax\\s+(?:id|number))\\s*(?:is\\s+|:\\s*|-\\s*|=\\s*|#\\s*)?([A-Za-z0-9][A-Za-z0-9-]{4,24})${E}`,
  'giu',
);
/** "booking ID number", "reservation ID no." are references, not identity documents. */
const NOT_ID_BEFORE =
  /(?:booking|reservation|order|confirmation|ticket|guest|room|transaction|reference|invoice|customer|member|account|stay)\s+$/i;

const realDate = (dd: number, mm: number) => dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12;

function idNumbers(text: string, out: PiiFinding[]): void {
  const push = (start: number, value: string) =>
    out.push({ kind: 'idNumber', start, end: start + value.length, value });
  for (const m of text.matchAll(NINO)) push(m.index, m[0]);
  for (const m of text.matchAll(UK_DRIVING_LICENCE)) push(m.index, m[0]);
  for (const m of text.matchAll(PERSONAL_NUMBER)) {
    const six = m[2] as string;
    const four = m[3] as string;
    // Danish CPR: DDMMYY-SSSS. Swedish personnummer: YYMMDD-NNNN with a Luhn check digit.
    const cpr = realDate(Number(six.slice(0, 2)), Number(six.slice(2, 4)));
    const swedish =
      realDate(Number(six.slice(4, 6)), Number(six.slice(2, 4))) && luhnValid(`${six}${four}`);
    if (cpr || swedish) push(m.index, m[0]);
  }
  for (const m of text.matchAll(ID_CONTEXT)) {
    const token = (m[1] as string).replace(/-+$/, '');
    if ((token.match(/\d/g)?.length ?? 0) < 3) continue;
    if (NOT_ID_BEFORE.test(text.slice(Math.max(0, m.index - 20), m.index))) continue;
    push(m.index + m[0].lastIndexOf(m[1] as string), token);
  }
}

// ---------------------------------------------------------------------------------------------
// Passport numbers: 6 to 10 letters and digits (at least two digits) after "passport".

const PASSPORT = new RegExp(
  `${B}passport(?:\\s+(?:no\\.?|number|num|nr\\.?|#))?\\s*(?:is\\s+|:\\s*|-\\s*|=\\s*|#\\s*)?([A-Za-z0-9]{6,10})${E}`,
  'giu',
);

function passports(text: string, out: PiiFinding[]): void {
  for (const m of text.matchAll(PASSPORT)) {
    const token = m[1] as string;
    if ((token.match(/\d/g)?.length ?? 0) < 2) continue;
    const start = m.index + m[0].length - token.length;
    out.push({ kind: 'passport', start, end: start + token.length, value: token });
  }
}

// ---------------------------------------------------------------------------------------------
// Dates of birth: any date after a birth context ("date of birth", "DOB", "born on"), and a full
// date in the years 1900 to 2010 anywhere (stays, arrivals and bookings are never that old).

const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE = new RegExp(
  `${B}(?:\\d{1,2}[./-]\\d{1,2}[./-](\\d{4}|\\d{2})|(\\d{4})-\\d{1,2}-\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?(?:\\s+of)?\\s+${MONTH}\\.?,?\\s+(\\d{4})|${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+(\\d{4}))${E}`,
  'giu',
);
const BIRTH_CONTEXT =
  /(?:date\s+of\s+birth|birth\s*date|d\.?\s?o\.?\s?b\.?|born(?:\s+on)?|birthday(?:\s+is)?|fødselsdato|født|geburtsdatum|geboren)[\s:,-]*(?:is|was|on)?[\s:,-]*$/i;

function datesOfBirth(text: string, out: PiiFinding[]): void {
  for (const m of text.matchAll(DATE)) {
    const year = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const birthLike = year.length === 4 && Number(year) >= 1900 && Number(year) <= 2010;
    if (!birthLike && !BIRTH_CONTEXT.test(before)) continue;
    out.push({
      kind: 'dateOfBirth',
      start: m.index,
      end: m.index + m[0].length,
      value: m[0],
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Postal addresses: a house number and a street ("Flat 3, 27 Leman Street", "221B Baker St") or a
// Nordic or German street and number ("Vesterbrogade 12, 2. tv"). UK postcodes on their own.

const STREET_SUFFIX =
  '(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Close|Way|Place|Pl|Square|Sq|Terrace|Crescent|Court|Ct|Gardens|Gdns|Grove|Hill|Mews|Row|Walk|Parade|Wharf|Quay|Embankment|Boulevard|Blvd|Rise)';
const STREET_ADDRESS = new RegExp(
  `${B}(?:(?:Flat|Apartment|Apt|Unit)\\.?\\s{1,2}\\d{1,4}[A-Za-z]?,?\\s{1,2})?\\d{1,4}[A-Za-z]?(?:[-–]\\d{1,4}[A-Za-z]?)?,?\\s{1,2}(?:\\p{Lu}[\\p{L}'’-]{0,30}\\s{1,2}){0,3}\\p{Lu}[\\p{L}'’-]{0,30}\\s{1,2}${STREET_SUFFIX}\\.?${E}`,
  'gu',
);
const NORDIC_ADDRESS = new RegExp(
  `${B}\\p{Lu}\\p{Ll}{2,30}(?:gade|vej|allé|alle|plads|stræde|torv|gatan|vägen|väg|gata|veien|vegen|straße|strasse|weg|gasse|platz|straat|gracht|laan)\\s{1,2}\\d{1,4}[A-Za-z]?(?:,?\\s{1,2}\\d{1,2}\\.?\\s?(?:th|tv|mf|sal)\\.?)?(?:,?\\s{1,2}\\d{4}\\s{1,2}\\p{Lu}[\\p{L}]{1,30}(?:\\s[A-ZØ]{1,2})?)?${E}`,
  'gu',
);
const UK_POSTCODE = new RegExp(
  `${B}(?:GIR ?0AA|[A-PR-UWYZ][A-HK-Y]?\\d[A-Z\\d]? ?\\d[ABD-HJLNP-UW-Z]{2})${E}`,
  'giu',
);

function addresses(text: string, out: PiiFinding[]): void {
  for (const pattern of [STREET_ADDRESS, NORDIC_ADDRESS]) {
    for (const m of text.matchAll(pattern)) {
      out.push({ kind: 'address', start: m.index, end: m.index + m[0].length, value: m[0] });
    }
  }
  for (const m of text.matchAll(UK_POSTCODE)) {
    // A lower-case match must look like a postcode, not a word: both halves all one case.
    if (m[0] !== m[0].toUpperCase() && m[0] !== m[0].toLowerCase()) continue;
    // "b1 2nd floor": an ordinal, not an inward code.
    if (/\d(?:st|nd|rd|th)$/i.test(m[0])) continue;
    out.push({ kind: 'postcode', start: m.index, end: m.index + m[0].length, value: m[0] });
  }
}

// ---------------------------------------------------------------------------------------------
// Person names, from word lists and context:
// - a capitalised given name anywhere ("Sarah"), unless it names a place ("Charlotte Street",
//   "the Elizabeth line", "St John's Wood");
// - any capitalised word after an honorific ("Mrs Okafor") or "my name is";
// - a listed name after "I'm", "this is" (also in lower case: "this is sarah");
// - a capitalised word that signs off a line after "Thanks," or "Best wishes,";
// - the value of a name key in JSON text ("guest_name": "…", "lastName": "…").
// A name takes the capitalised surnames after it ("Sarah van der Berg", "Tom O'Neill-Hart").

interface Token {
  text: string;
  lower: string;
  /** Lower case without a possessive `'s`. */
  base: string;
  start: number;
  end: number;
  cap: boolean;
}

const TOKEN = /\p{L}[\p{L}\p{M}'’-]*/gu;
/** Apostrophes and hyphens that end a word, read once from the first of them. */
const TOKEN_TAIL = /(?<!['’-])['’-]+$/;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const raw = m[0].replace(TOKEN_TAIL, '');
    const lower = raw.toLowerCase().replace(/’/g, "'");
    tokens.push({
      text: raw,
      lower,
      base: lower.replace(/['’]s$/, ''),
      start: m.index,
      end: m.index + raw.length,
      cap: /^\p{Lu}/u.test(raw) && raw.length > 1 && /\p{Ll}/u.test(raw.slice(1)),
    });
  }
  return tokens;
}

const plainWord = (t: Token) =>
  !NOT_NAME_WORDS.has(t.base) && !STOP_WORDS.has(t.lower) && !HONORIFICS.has(t.lower);

/** The words of `phrase` end right before token `i`, separated by whitespace only. */
function preceded(text: string, tokens: Token[], i: number, phrase: readonly string[]): boolean {
  if (i < phrase.length) return false;
  for (let k = 0; k < phrase.length; k += 1) {
    const token = tokens[i - phrase.length + k] as Token;
    if (token.lower !== phrase[k]) return false;
    const next = tokens[i - phrase.length + k + 1] as Token;
    if (!/^\s{1,3}$|^:\s{0,2}$/.test(text.slice(token.end, next.start))) return false;
  }
  return true;
}

const STRONG_INTROS: readonly (readonly string[])[] = [
  ['my', 'name', 'is'],
  ['name', 'is'],
  ["name's"],
  ['name'],
  ['under', 'the', 'name'],
  ['under', 'the', 'name', 'of'],
  ['guest', 'name'],
];
const WEAK_INTROS: readonly (readonly string[])[] = [
  ['called'],
  ['named'],
  ['this', 'is'],
  ["it's"],
  ['it', 'is'],
  ["i'm"],
  ['im'],
  ['i', 'am'],
];

const NAME_KEYS =
  /"(?:(?:first|last|given|family|full|guest|contact|customer|holder|booker|traveller|traveler|person|lead[_ ]?guest|primary[_ ]?guest|card[_ ]?holder)[_ -]?name|surname|forename|cardholder)"\s*:\s*"([^"\\\n]{2,100})"/giu;

function names(text: string, out: PiiFinding[]): void {
  const tokens = tokenize(text);
  const gap = (a: number, b: number) =>
    text.slice((tokens[a] as Token).end, (tokens[b] as Token).start);
  // Particles and capitalised surnames after token `i`, up to three.
  const lastOfName = (i: number): number => {
    let end = i;
    let j = i + 1;
    let added = 0;
    while (j < tokens.length && added < 3) {
      let k = j;
      while (
        k < tokens.length &&
        NAME_PARTICLES.has((tokens[k] as Token).lower) &&
        !(tokens[k] as Token).cap &&
        gap(k - 1, k) === ' '
      ) {
        k += 1;
      }
      const next = tokens[k];
      if (!next || gap(k - 1, k) !== ' ' || !next.cap || !plainWord(next)) break;
      end = k;
      j = k + 1;
      added += 1;
    }
    return end;
  };
  const push = (from: number, to: number) => {
    const start = (tokens[from] as Token).start;
    const end = (tokens[to] as Token).end;
    out.push({ kind: 'person', start, end, value: text.slice(start, end) });
  };

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i] as Token;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const place =
      (prev && PLACE_PREFIXES.has(prev.lower) && /^\.?\s$/.test(gap(i - 1, i))) ||
      (next && PLACE_WORDS.has(next.base) && gap(i, i + 1) === ' ');
    let start = false;
    if (prev && HONORIFICS.has(prev.lower) && /^\.?\s{1,2}$/.test(gap(i - 1, i))) {
      start = t.cap && plainWord(t);
    } else if (STRONG_INTROS.some((p) => preceded(text, tokens, i, p))) {
      start = plainWord(t) && (t.cap || GIVEN_NAMES.has(t.base));
    } else if (!place) {
      if (WEAK_INTROS.some((p) => preceded(text, tokens, i, p))) {
        start = GIVEN_NAMES.has(t.base) || (t.cap && AMBIGUOUS_NAMES.has(t.base));
      }
      if (!start) start = t.cap && GIVEN_NAMES.has(t.base);
      if (
        !start &&
        prev &&
        SIGN_OFFS.has(prev.lower) &&
        /^[,!.]?[ \t]*\n\s*$|^,[ \t]{1,3}$/.test(gap(i - 1, i)) &&
        t.cap &&
        plainWord(t)
      ) {
        // A sign-off names the sender at the end of a line: "Thanks,\nSarah", "Best wishes, Tom".
        const end = lastOfName(i);
        start = /^[ \t.!)]*(?:\n|$)/.test(text.slice((tokens[end] as Token).end));
      }
    }
    if (!start) {
      i += 1;
      continue;
    }
    const end = lastOfName(i);
    push(i, end);
    i = end + 1;
  }

  for (const m of text.matchAll(NAME_KEYS)) {
    const value = (m[1] as string).trim();
    if (!/\p{L}/u.test(value)) continue;
    const start = m.index + m[0].lastIndexOf(m[1] as string) + (m[1] as string).indexOf(value);
    out.push({ kind: 'person', start, end: start + value.length, value });
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * Emails, links and the masker's placeholders: never searched for anything else. An email is read
 * from the start of its run of characters only; emails that touch ("a@b.com_c@d.com") are one match.
 */
const SKIP =
  /(?<![\p{L}\p{N}._%+-])(?:[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,})+|https?:\/\/\S+|www\.\S+|\[[^[\]\s]{1,80}\]/gu;

const PRIORITY: Readonly<Record<PiiDetectKind, number>> = Object.fromEntries(
  PII_DETECT_KINDS.map((kind, i) => [kind, i]),
) as Record<PiiDetectKind, number>;

/**
 * Personal data in `text`, in text order, never overlapping: where two findings overlap, the
 * stronger kind (validated numbers first, names last) and then the longer one wins.
 */
export function detectPii(text: string): PiiFinding[] {
  if (text.length < 2) return [];
  const found: PiiFinding[] = [];
  ibans(text, found);
  cards(text, found);
  idNumbers(text, found);
  passports(text, found);
  datesOfBirth(text, found);
  addresses(text, found);
  names(text, found);
  // One mark per character already taken by a skipped part or a stronger finding.
  const taken = new Uint8Array(text.length);
  for (const m of text.matchAll(SKIP)) taken.fill(1, m.index, m.index + m[0].length);
  const kept: PiiFinding[] = [];
  const ranked = found
    .filter((f) => f.end > f.start)
    .sort(
      (a, b) =>
        PRIORITY[a.kind] - PRIORITY[b.kind] ||
        b.end - b.start - (a.end - a.start) ||
        a.start - b.start,
    );
  for (const finding of ranked) {
    if (taken.subarray(finding.start, finding.end).includes(1)) continue;
    taken.fill(1, finding.start, finding.end);
    kept.push(finding);
  }
  return kept.sort((a, b) => a.start - b.start);
}
