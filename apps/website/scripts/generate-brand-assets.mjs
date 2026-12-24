// Generates the files the Brand page offers (public/brand, D-216): the logo on light and on dark
// as SVG and PNG, the app icon, the favicon and a press kit that zips them with a short readme.
// The outputs are committed; run this again only when the logo or the brand colours change:
//
//   node apps/website/scripts/generate-brand-assets.mjs
//
// The logo is drawn as the Brand page draws it (design/Brand.dc.html): the symbol, then "we", the
// stem-and-dot i and "r" in Bricolage Grotesque ExtraBold. Chromium (Playwright's, installed for
// the end-to-end tests) lays it out and renders the PNGs. The SVGs place the letters where
// Chromium put them and embed the two glyphs' font subset, so they render the same anywhere SVG
// fonts load, with no network.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(appDir, 'public', 'brand');

const CARBON = '#16181D';
const FOG = '#E8EAED';
const LIME = '#C6F432';
const OLIVE = '#5C7A00';

const TONES = {
  'on-light': { ink: CARBON, dot: OLIVE },
  'on-dark': { ink: FOG, dot: LIME },
};

const FONT_CSS =
  'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,800&text=wer&display=block';

async function fontSubset() {
  // A modern User-Agent so the CSS names a woff2 file.
  const css = await (
    await fetch(FONT_CSS, { headers: { 'User-Agent': 'Mozilla/5.0 Chrome/140 Safari/537.36' } })
  ).text();
  const url = /url\((https:[^)]+)\)/.exec(css)?.[1];
  if (!url) throw new Error('no font URL in the Google Fonts CSS');
  return Buffer.from(await (await fetch(url)).arrayBuffer()).toString('base64');
}

/** The Brand page's logo at 52 px type, in one tone. */
function logoHtml(tone, font) {
  const { ink, dot } = TONES[tone];
  return `<!doctype html><html><head><style>
@font-face{font-family:'Bricolage Grotesque';src:url(data:font/woff2;base64,${font}) format('woff2');font-weight:800}
html,body{margin:0;background:transparent}
#logo{display:inline-flex;align-items:baseline;gap:16.7px;padding:12px}
#word{font-family:'Bricolage Grotesque';font-weight:800;font-size:52px;letter-spacing:-0.03em;line-height:1;color:${ink};display:inline-flex;align-items:baseline}
#stem{display:inline-block;width:6.8px;height:26px;border-radius:1.8px;background:${ink};position:relative;margin:0 1.8px}
#dot{position:absolute;left:50%;top:-14px;width:9.9px;height:9.9px;margin-left:-4.9px;border-radius:50%;background:${dot}}
#base{display:inline-block;width:0;height:0}
</style></head><body><span id="logo"><svg id="sym" width="64.1" height="39.8" viewBox="3.5 13.5 39.5 24.5" fill="none" style="display:block;flex:none"><circle cx="8" cy="29" r="4.5" fill="${ink}"/><rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="${ink}"/><circle cx="35.5" cy="21" r="7.5" fill="${dot}"/></svg><span id="word"><span id="we">we</span><span id="stem"><span id="dot"></span></span><span id="r">r</span><span id="base"></span></span></span></body></html>`;
}

const round = (n) => Math.round(n * 100) / 100;

/** Measures the laid-out logo, then writes it as SVG with the same geometry. */
async function logoSvg(page, tone, font) {
  const box = await page.evaluate(() => {
    const r = (id) => {
      const b = document.getElementById(id).getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    };
    // Ink bounds: the symbol, the letters' glyph boxes and the dot.
    return {
      logo: r('logo'),
      sym: r('sym'),
      we: r('we'),
      stem: r('stem'),
      dot: r('dot'),
      r: r('r'),
      base: r('base'),
    };
  });
  const { ink, dot } = TONES[tone];
  const pad = 12;
  const left = box.sym.x;
  const top = Math.min(box.dot.y, box.sym.y, box.we.y);
  const right = box.r.x + box.r.w;
  const bottom = Math.max(box.base.y, box.sym.y + box.sym.h);
  const w = round(right - left + pad * 2);
  const h = round(bottom - top + pad * 2);
  const ox = pad - left;
  const oy = pad - top;
  const s = box.sym.w / 39.5;
  const text = (id, str) =>
    `<text x="${round(box[id].x + ox)}" y="${round(box.base.y + oy)}" font-family="Bricolage Grotesque" font-weight="800" font-size="52" letter-spacing="-1.56" fill="${ink}">${str}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Weir">
  <title>Weir</title>
  <style>@font-face{font-family:'Bricolage Grotesque';font-weight:800;src:url(data:font/woff2;base64,${font}) format('woff2')}</style>
  <g transform="translate(${round(box.sym.x + ox)} ${round(box.sym.y + oy)}) scale(${round(s * 1000) / 1000}) translate(-3.5 -13.5)">
    <circle cx="8" cy="29" r="4.5" fill="${ink}"/>
    <rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="${ink}"/>
    <circle cx="35.5" cy="21" r="7.5" fill="${dot}"/>
  </g>
  ${text('we', 'we')}
  <rect x="${round(box.stem.x + ox)}" y="${round(box.stem.y + oy)}" width="${round(box.stem.w)}" height="${round(box.stem.h)}" rx="1.8" fill="${ink}"/>
  <circle cx="${round(box.dot.x + box.dot.w / 2 + ox)}" cy="${round(box.dot.y + box.dot.h / 2 + oy)}" r="${round(box.dot.w / 2)}" fill="${dot}"/>
  ${text('r', 'r')}
</svg>
`;
}

/** The app icon tile as the Brand page shows it: Carbon, rounded, the symbol in Fog and Lime. */
function tileSvg(size) {
  const inset = size * 0.24;
  const inner = size - inset * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" rx="${round((size * 28) / 120)}" fill="${CARBON}"/><svg x="${inset}" y="${inset}" width="${inner}" height="${inner}" viewBox="0 0 48 48"><circle cx="8" cy="29" r="4.5" fill="${FOG}"/><rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="${FOG}"/><circle cx="35.5" cy="21" r="7.5" fill="${LIME}"/></svg></svg>`;
}

/** An .ico holding PNG images (every browser that reads .ico supports PNG entries). */
function ico(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = 6 + 16 * pngs.length;
  const entries = pngs.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

/** A zip archive (deflate) of { name, data } files, with a fixed date so reruns are identical. */
function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 8;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const body = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(DOS_TIME, 10);
    head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    local.push(head, nameBuf, body);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(DOS_TIME, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += head.length + nameBuf.length + body.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dirBuf, end]);
}

const README = `Weir press kit
==============

Logo
  weir-logo-on-light.svg / .png   for light backgrounds (Carbon ink, Olive dot)
  weir-logo-on-dark.svg / .png    for dark backgrounds (Fog ink, Lime dot)
  Use the full logo wherever there is room. Keep clear space of at least the
  height of the dot on every side, and do not stretch, recolour or outline it.

Symbol
  weir-app-icon.png               app icon, 512 x 512
  weir-favicon.ico                16, 32 and 48 px

Colours
  Carbon  #16181D   Fog    #E8EAED   Lime   #C6F432
  Olive   #5C7A00   Steel  #545A68   Ember  #FF7A59

Type
  Bricolage Grotesque (headings), Hanken Grotesk (text), Space Mono (code)

Press: legal@weir.morganwest.me
`;

const font = await fontSubset();
mkdirSync(outDir, { recursive: true });
const written = {};
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 4 });
  for (const tone of Object.keys(TONES)) {
    await page.setContent(logoHtml(tone, font));
    await page.evaluate(() => document.fonts.ready);
    const svg = await logoSvg(page, tone, font);
    written[`weir-logo-${tone}.svg`] = Buffer.from(svg);
    // The PNG is the SVG rendered by Chromium, so the two match exactly.
    const [w, h] = (/viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg) ?? []).slice(1).map(Number);
    await page.setViewportSize({ width: Math.ceil(w), height: Math.ceil(h) });
    await page.setContent(
      `<html><body style="margin:0;background:transparent">${svg}</body></html>`,
    );
    await page.evaluate(() => document.fonts.ready);
    written[`weir-logo-${tone}.png`] = await page
      .locator('svg')
      .screenshot({ omitBackground: true });
  }
  const one = await browser.newPage({ deviceScaleFactor: 1 });
  const tile = async (size) => {
    await one.setViewportSize({ width: size, height: size });
    await one.setContent(
      `<html><body style="margin:0;background:transparent">${tileSvg(size)}</body></html>`,
    );
    return one.locator('svg').first().screenshot({ omitBackground: true });
  };
  written['weir-app-icon.png'] = await tile(512);
  written['weir-favicon.ico'] = ico([
    { size: 16, data: await tile(16) },
    { size: 32, data: await tile(32) },
    { size: 48, data: await tile(48) },
  ]);
} finally {
  await browser.close();
}
const kit = Object.entries(written).map(([name, data]) => ({
  name: `weir-press-kit/${name}`,
  data,
}));
kit.push({ name: 'weir-press-kit/README.txt', data: Buffer.from(README) });
written['weir-press-kit.zip'] = zip(kit);
for (const [name, data] of Object.entries(written)) writeFileSync(path.join(outDir, name), data);
process.stdout.write(
  `generate-brand-assets: ${Object.keys(written).length} files -> public/brand\n`,
);
