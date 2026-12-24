import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WEIR_SYMBOL, WeirLogo, weirSymbolSvg } from './WeirLogo';

describe('WeirLogo (D-206, Brand.dc.html)', () => {
  it('draws the symbol exactly as the brand page does: pool, gate and dot', () => {
    const markup = renderToStaticMarkup(<WeirLogo />);
    expect(markup).toContain('<circle cx="8" cy="29" r="4.5"');
    expect(markup).toContain('<rect x="17" y="16" width="7.5" height="22" rx="3.75"');
    expect(markup).toContain('<circle cx="35.5" cy="21" r="7.5"');
    expect(markup).toContain('viewBox="3.5 13.5 39.5 24.5"');
  });

  it('is one image named Weir, with the wordmark hidden from screen readers', () => {
    const markup = renderToStaticMarkup(<WeirLogo />);
    expect(markup).toMatch(/^<span[^>]*role="img"[^>]*aria-label="Weir"/);
    expect(markup.match(/role="img"/g)).toHaveLength(1);
    // "we", the drawn i, "r": the dotted i is a stem with the accent dot above it.
    expect(markup.replace(/<[^>]+>/g, '')).toBe('wer');
  });

  it('follows the theme by default: Lime dot on dark, Olive on light, via the logo tokens', () => {
    const markup = renderToStaticMarkup(<WeirLogo />);
    expect(markup).toContain('fill="var(--logo-dot)"');
    expect(markup).toContain('fill="var(--logo-ink)"');
  });

  it('can be pinned to a background', () => {
    expect(renderToStaticMarkup(<WeirLogo tone="dark" />)).toContain('fill="#C6F432"');
    expect(renderToStaticMarkup(<WeirLogo tone="light" />)).toContain('fill="#5C7A00"');
  });

  it('has an icon-only variant for the collapsed sidebar', () => {
    const markup = renderToStaticMarkup(<WeirLogo variant="symbol" />);
    expect(markup).toContain('<svg');
    expect(markup).not.toContain('Bricolage');
    expect(markup.replace(/<[^>]+>/g, '')).toBe('');
    expect(markup).toContain('aria-label="Weir"');
  });

  it('exports the symbol as standalone SVG for favicons and app icons', () => {
    expect(WEIR_SYMBOL.dark.dot).toBe('#C6F432');
    const svg = weirSymbolSvg({ size: 48, tone: 'dark', background: '#16181D', radius: 11 });
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toContain('fill="#16181D"');
    expect(svg).toContain('fill="#C6F432"');
  });
});
