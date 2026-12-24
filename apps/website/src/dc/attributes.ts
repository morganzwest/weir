import type { CSSProperties } from 'react';

/** Event attributes as the HTML parser gives them (lower case), mapped to React's names. */
const EVENTS: Readonly<Record<string, string>> = {
  onclick: 'onClick',
  ondblclick: 'onDoubleClick',
  oncontextmenu: 'onContextMenu',
  onmouseenter: 'onMouseEnter',
  onmouseleave: 'onMouseLeave',
  onmousemove: 'onMouseMove',
  onmousedown: 'onMouseDown',
  onmouseup: 'onMouseUp',
  onmouseover: 'onMouseOver',
  onmouseout: 'onMouseOut',
  onpointerdown: 'onPointerDown',
  onpointerup: 'onPointerUp',
  onpointermove: 'onPointerMove',
  onwheel: 'onWheel',
  onscroll: 'onScroll',
  onkeydown: 'onKeyDown',
  onkeyup: 'onKeyUp',
  oninput: 'onInput',
  onchange: 'onChange',
  onsubmit: 'onSubmit',
  onfocus: 'onFocus',
  onblur: 'onBlur',
  ontoggle: 'onToggle',
};

/** HTML attributes whose React name is not the attribute name. */
const RENAMED: Readonly<Record<string, string>> = {
  class: 'className',
  for: 'htmlFor',
  tabindex: 'tabIndex',
  readonly: 'readOnly',
  maxlength: 'maxLength',
  minlength: 'minLength',
  autocomplete: 'autoComplete',
  autofocus: 'autoFocus',
  autocapitalize: 'autoCapitalize',
  crossorigin: 'crossOrigin',
  spellcheck: 'spellCheck',
  contenteditable: 'contentEditable',
  inputmode: 'inputMode',
  enterkeyhint: 'enterKeyHint',
  datetime: 'dateTime',
  colspan: 'colSpan',
  rowspan: 'rowSpan',
  srcset: 'srcSet',
  referrerpolicy: 'referrerPolicy',
  fetchpriority: 'fetchPriority',
  allowfullscreen: 'allowFullScreen',
  playsinline: 'playsInline',
  novalidate: 'noValidate',
  formnovalidate: 'formNoValidate',
  frameborder: 'frameBorder',
  popovertarget: 'popoverTarget',
  'accept-charset': 'acceptCharset',
  'http-equiv': 'httpEquiv',
  'xlink:href': 'xlinkHref',
  'xml:space': 'xmlSpace',
  'xml:lang': 'xmlLang',
  'xmlns:xlink': 'xmlnsXlink',
};

const BOOLEAN = new Set([
  'allowfullscreen',
  'async',
  'autofocus',
  'autoplay',
  'checked',
  'controls',
  'default',
  'defer',
  'disabled',
  'formnovalidate',
  'hidden',
  'inert',
  'loop',
  'multiple',
  'muted',
  'novalidate',
  'open',
  'playsinline',
  'readonly',
  'required',
  'reversed',
  'selected',
]);

/** Form fields keep their own value once the visitor types: the template's value is the default. */
const FIELDS = new Set(['input', 'textarea', 'select']);

const camel = (name: string): string =>
  name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** The React prop name for an attribute, or null when the attribute is not passed on. */
export function reactPropName(tag: string, name: string): string | null {
  if (name.startsWith('on')) return EVENTS[name] ?? null;
  if (name.startsWith('aria-') || name.startsWith('data-')) return name;
  if (FIELDS.has(tag) && name === 'value') return 'defaultValue';
  if (FIELDS.has(tag) && name === 'checked') return 'defaultChecked';
  const renamed = RENAMED[name];
  if (renamed !== undefined) return renamed;
  // SVG presentation attributes such as stroke-width.
  return name.includes('-') ? camel(name) : name;
}

/** Splits a declaration list at semicolons outside quotes and brackets (data: URLs carry `;`). */
function declarations(css: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      out.push(css.slice(start, i));
      start = i + 1;
    }
  }
  out.push(css.slice(start));
  return out;
}

function stylePropName(prop: string): string {
  if (prop.startsWith('--')) return prop;
  const lower = prop.toLowerCase();
  if (lower.startsWith('-ms-')) return camel(lower.slice(1));
  if (lower.startsWith('-')) {
    const vendor = camel(lower.slice(1));
    return vendor.charAt(0).toUpperCase() + vendor.slice(1);
  }
  return camel(lower);
}

const styleCache = new Map<string, CSSProperties>();

/** Parses an inline style attribute into a React style object (cached: pages re-render often). */
export function parseStyle(css: string): CSSProperties {
  const cached = styleCache.get(css);
  if (cached !== undefined) return cached;
  const style: Record<string, string> = {};
  for (const decl of declarations(css)) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim();
    const value = decl
      .slice(colon + 1)
      .replace(/!important\s*$/i, '')
      .trim();
    if (prop === '' || value === '') continue;
    style[stylePropName(prop)] = value;
  }
  styleCache.set(css, style);
  return style;
}

/** Converts one attribute's value (already resolved from its bindings) into a React prop value. */
export function reactPropValue(name: string, value: unknown): unknown {
  if (name === 'style') return typeof value === 'string' ? parseStyle(value) : value;
  if (name === 'ref' || name.startsWith('on'))
    return typeof value === 'function' ? value : undefined;
  if (BOOLEAN.has(name)) {
    if (value === '' || value === name || value === true || value === 'true') return true;
    if (value === false || value === 'false' || value === null || value === undefined) return false;
    return Boolean(value);
  }
  return value;
}
