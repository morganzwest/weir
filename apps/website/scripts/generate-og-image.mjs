// Generates the website's link-preview image, public/og-image.png (1200 x 630, D-334), in the
// console's Open Graph style (apps/console/scripts/generate-brand-assets.ts) with the site's
// headline. The output is committed; run this again only when the headline or brand changes:
//
//   node apps/website/scripts/generate-og-image.mjs
//
// Chromium (Playwright's, installed for the end-to-end tests) renders it with the brand fonts from
// Google Fonts, inlined so the page waits for them.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(appDir, 'public', 'og-image.png');

const FONTS =
  'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,800&family=Hanken+Grotesk:wght@500&family=Space+Mono&display=block';

/** The Google Fonts CSS with every font file inlined as a data URL. */
async function inlineFonts() {
  const ua = { 'User-Agent': 'Mozilla/5.0 Chrome/140 Safari/537.36' };
  let css = await (await fetch(FONTS, { headers: ua })).text();
  for (const url of new Set(css.match(/https:[^)]+\.woff2/g) ?? [])) {
    const data = Buffer.from(await (await fetch(url)).arrayBuffer()).toString('base64');
    css = css.replaceAll(url, `data:font/woff2;base64,${data}`);
  }
  return css;
}

const s = 60 / 52;
const html = (fonts) => `<!doctype html><html><head><style>
${fonts}
html,body{margin:0}
body{width:1200px;height:630px;background:#C6F432;color:#16181D;font-family:'Hanken Grotesk';position:relative;overflow:hidden}
.grid{position:absolute;inset:0;background-image:radial-gradient(rgba(22,24,29,.16) 1.3px,transparent 1.3px);background-size:22px 22px;-webkit-mask-image:radial-gradient(ellipse 70% 80% at 85% 15%,#000 15%,transparent 70%)}
.ring{position:absolute;right:-180px;top:-180px;width:620px;height:620px;border-radius:50%;border:1.5px solid rgba(22,24,29,.13)}
.ring.b{right:-300px;top:-300px;width:860px;height:860px;border-style:dashed;border-color:rgba(22,24,29,.1)}
.wrap{position:absolute;left:88px;right:88px;top:88px;bottom:76px;display:flex;flex-direction:column;justify-content:space-between}
.logo{display:inline-flex;align-items:baseline;gap:${16.7 * s}px}
.word{font-family:'Bricolage Grotesque';font-weight:800;font-size:60px;letter-spacing:-0.03em;line-height:1;display:inline-flex;align-items:baseline}
.i{display:inline-block;width:${6.8 * s}px;height:30px;border-radius:${1.8 * s}px;background:#16181D;position:relative;margin:0 ${1.8 * s}px}
.i span{position:absolute;left:50%;top:${-14 * s}px;width:${9.9 * s}px;height:${9.9 * s}px;margin-left:${-4.95 * s}px;border-radius:50%;background:#5C7A00}
h1{font-family:'Bricolage Grotesque';font-weight:800;font-size:92px;line-height:.98;letter-spacing:-0.045em;margin:0}
p{margin:18px 0 0;font-size:28px;color:#2E3B00}
.foot{display:flex;justify-content:space-between;align-items:center;font-family:'Space Mono';font-size:20px;color:#3F5200}
.pill{display:inline-flex;align-items:center;gap:10px;padding:8px 16px;border-radius:999px;background:#16181D;color:#C6F432}
.pill i{width:8px;height:8px;border-radius:4px;background:#C6F432}
</style></head><body><div class="grid"></div><div class="ring"></div><div class="ring b"></div><div class="wrap">
<span class="logo"><svg width="${39.8 * s * (39.5 / 24.5)}" height="${39.8 * s}" viewBox="3.5 13.5 39.5 24.5" fill="none"><circle cx="8" cy="29" r="4.5" fill="#16181D"/><rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="#16181D"/><circle cx="35.5" cy="21" r="7.5" fill="#5C7A00"/></svg><span class="word">we<span class="i"><span></span></span>r</span></span>
<div><h1>The control layer<br>for AI agents.</h1><p>Let AI do the work without letting go of the decisions.</p></div>
<div class="foot"><span class="pill"><i></i>approval.granted</span><span>Self-host it, free</span></div>
</div></body></html>`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    deviceScaleFactor: 1,
    viewport: { width: 1200, height: 630 },
  });
  await page.setContent(html(await inlineFonts()));
  await page.evaluate(() => document.fonts.ready);
  writeFileSync(out, await page.screenshot({ type: 'png' }));
} finally {
  await browser.close();
}
process.stdout.write(`generate-og-image: ${path.relative(appDir, out)}\n`);
