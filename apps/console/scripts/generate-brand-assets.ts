// Generates the console's favicon, app icons and Open Graph image from the Weir symbol (D-206).
// The outputs are committed; run this again only when the logo or the brand colours change:
//
//   node --experimental-strip-types apps/console/scripts/generate-brand-assets.ts
//
// PNGs are rendered with Playwright's Chromium (already installed for the E2E suite), with the
// self-hosted brand fonts, so nothing is fetched from the network.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { WEIR_SYMBOL, weirSymbolSvg } from '@weir/ui/logo-svg';

const app = new URL('../src/app/', import.meta.url);
const pub = new URL('../public/', import.meta.url);
const fonts = new URL('../node_modules/', import.meta.url);
const CARBON = '#16181D';

/** The app icon tile, as the brand page draws it: Carbon, 28/120 corner radius, Lime dot. */
const tile = (size: number, inset = 0.24) =>
  weirSymbolSvg({ size, tone: 'dark', background: CARBON, radius: (size * 28) / 120, inset });

/** An .ico holding PNG images (supported by every browser that reads .ico). */
function ico(pngs: { size: number; data: Buffer }[]): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = 6 + 16 * pngs.length;
  const entries = pngs.map(({ size, data }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

/** Inlined as a data URL: a page set with setContent may not load file:// fonts. */
function fontFace(family: string, file: string, weight: string): string {
  const data = readFileSync(new URL(file, fonts)).toString('base64');
  return `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${data}) format('woff2');font-weight:${weight}}`;
}

const OG_HTML = `<!doctype html><html><head><style>
${fontFace('Bricolage Grotesque', '@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-opsz-normal.woff2', '200 800')}
${fontFace('Hanken Grotesk', '@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2', '100 900')}
${fontFace('Space Mono', '@fontsource/space-mono/files/space-mono-latin-400-normal.woff2', '400')}
html,body{margin:0}
body{width:1200px;height:630px;background:${CARBON};color:#E8EAED;font-family:'Hanken Grotesk';position:relative;overflow:hidden}
.grid{position:absolute;inset:0;background-image:radial-gradient(#2C3038 1.2px,transparent 1.2px);background-size:28px 28px;-webkit-mask-image:radial-gradient(ellipse 70% 80% at 80% 20%,#000 20%,transparent 75%)}
.wrap{position:absolute;left:88px;right:88px;top:96px;bottom:80px;display:flex;flex-direction:column;justify-content:space-between}
.logo{display:inline-flex;align-items:baseline;gap:${(16.7 / 52) * 60}px}
.word{font-family:'Bricolage Grotesque';font-weight:800;font-size:60px;letter-spacing:-0.03em;line-height:1;display:inline-flex;align-items:baseline}
.i{display:inline-block;width:${(6.8 / 52) * 60}px;height:30px;border-radius:${(1.8 / 52) * 60}px;background:#E8EAED;position:relative;margin:0 ${(1.8 / 52) * 60}px}
.i span{position:absolute;left:50%;top:${(-14 / 52) * 60}px;width:${(9.9 / 52) * 60}px;height:${(9.9 / 52) * 60}px;margin-left:${(-4.95 / 52) * 60}px;border-radius:50%;background:#C6F432}
h1{font-family:'Bricolage Grotesque';font-weight:800;font-size:68px;line-height:1.02;letter-spacing:-0.04em;margin:0;max-width:900px}
h1 em{font-style:normal;color:#C6F432}
.foot{display:flex;justify-content:space-between;align-items:center;font-family:'Space Mono';font-size:20px;color:#9AA1AE}
</style></head><body><div class="grid"></div><div class="wrap">
<span class="logo"><svg width="${(39.8 / 52) * 60 * (39.5 / 24.5)}" height="${(39.8 / 52) * 60}" viewBox="3.5 13.5 39.5 24.5" fill="none"><circle cx="8" cy="29" r="4.5" fill="${WEIR_SYMBOL.dark.ink}"/><rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="${WEIR_SYMBOL.dark.ink}"/><circle cx="35.5" cy="21" r="7.5" fill="${WEIR_SYMBOL.dark.dot}"/></svg><span class="word">we<span class="i"><span></span></span>r</span></span>
<h1>Agents trigger durable, <em>auditable</em> workflows through typed contracts.</h1>
<div class="foot"><span>app.weir.morganwest.me</span><span>flow.run.completed</span></div>
</div></body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  async function png(svg: string, size: number): Promise<Buffer> {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<html><body style="margin:0;background:transparent">${svg}</body></html>`,
    );
    return page.screenshot({
      omitBackground: true,
      clip: { x: 0, y: 0, width: size, height: size },
    });
  }

  // Browser tab: the SVG favicon (sharp at any size), with an .ico fallback at 16 and 32 px, where
  // the symbol fills more of the tile so it stays legible.
  // A title, so the file itself is accessible (and passes Biome's a11y lint).
  const icon = tile(32, 0.12).replace(/^(<svg[^>]*>)/, '$1<title>Weir</title>');
  writeFileSync(new URL('icon.svg', app), `${icon}\n`);
  writeFileSync(
    new URL('favicon.ico', app),
    ico([
      { size: 16, data: await png(tile(16, 0.1), 16) },
      { size: 32, data: await png(tile(32, 0.12), 32) },
    ]),
  );
  // Home screens: Apple touch icon (iOS draws its own corners, so a square tile) and the web app
  // manifest icons.
  writeFileSync(
    new URL('apple-icon.png', app),
    await png(weirSymbolSvg({ size: 180, tone: 'dark', background: CARBON, inset: 0.24 }), 180),
  );
  writeFileSync(new URL('icon-192.png', pub), await png(tile(192), 192));
  writeFileSync(new URL('icon-512.png', pub), await png(tile(512), 512));

  // Link previews.
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.setContent(OG_HTML);
  await page.evaluate(() => document.fonts.ready);
  writeFileSync(new URL('opengraph-image.png', app), await page.screenshot({ type: 'png' }));
} finally {
  await browser.close();
}

process.stdout.write(`Brand assets written to ${fileURLToPath(app)} and ${fileURLToPath(pub)}\n`);
