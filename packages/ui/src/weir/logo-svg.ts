// The Weir symbol as data and as a standalone SVG document (D-206), shared by the WeirLogo
// component and the brand asset generator (apps/console/scripts/generate-brand-assets.ts, which
// runs this file directly under Node, so it imports nothing).

/** Symbol bounding box in the brand page's 48-unit drawing: the lockup's viewBox. */
export const WEIR_SYMBOL_BOX = { x: 3.5, y: 13.5, width: 39.5, height: 24.5 } as const;

/** Brand colours of the logo on each background. */
export const WEIR_SYMBOL = {
  dark: { ink: '#E8EAED', dot: '#C6F432' },
  light: { ink: '#16181D', dot: '#5C7A00' },
} as const;

export function symbolShapes(ink: string, dot: string): string {
  return `<circle cx="8" cy="29" r="4.5" fill="${ink}"/><rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="${ink}"/><circle cx="35.5" cy="21" r="7.5" fill="${dot}"/>`;
}

/**
 * The symbol as a standalone SVG document, for favicons, app icons and the OG image. Centred in a
 * square of `size` px; `inset` is the share of the width left clear on each side, and `background`
 * with `radius` draws the app-icon tile behind it.
 */
export function weirSymbolSvg({
  size,
  tone,
  background,
  radius = 0,
  inset = 0.24,
}: {
  size: number;
  tone: 'dark' | 'light';
  background?: string;
  radius?: number;
  inset?: number;
}): string {
  const { ink, dot } = WEIR_SYMBOL[tone];
  const box = WEIR_SYMBOL_BOX;
  const scale = (size * (1 - 2 * inset)) / box.width;
  const dx = (size - box.width * scale) / 2 - box.x * scale;
  const dy = (size - box.height * scale) / 2 - box.y * scale;
  const tile = background
    ? `<rect width="${size}" height="${size}" rx="${radius}" fill="${background}"/>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${tile}<g transform="translate(${round(dx)} ${round(dy)}) scale(${round(scale)})">${symbolShapes(ink, dot)}</g></svg>`;
}

export function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
