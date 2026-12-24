import type * as React from 'react';
import { cn } from '../lib/utils';

/**
 * The Weir logo (D-206), drawn as .mockups/weir-brand/Brand.dc.html draws it: the symbol (a pool,
 * a gate and the accent dot) and the wordmark "weir" in Bricolage Grotesque 800 at -0.03em, whose
 * i is a drawn stem carrying the same accent dot. Lime dot on dark, Olive on light; ink is Fog on
 * dark and Carbon on light. By default it follows the theme through the `--logo-ink` and
 * `--logo-dot` tokens; `tone` pins it to a background (the OG image, the app icon).
 *
 * The brand page's proportions, measured at a 52 px wordmark: symbol 64.1 × 39.8 px, gap 16.7 px,
 * i stem 6.8 × 26 px with a 1.8 px radius and margin, dot 9.9 px, 14 px above the stem.
 */

import { round, WEIR_SYMBOL, WEIR_SYMBOL_BOX } from './logo-svg';

export { WEIR_SYMBOL, WEIR_SYMBOL_BOX, weirSymbolSvg } from './logo-svg';

type Tone = 'auto' | 'dark' | 'light';

function colours(tone: Tone): { ink: string; dot: string } {
  return tone === 'auto' ? { ink: 'var(--logo-ink)', dot: 'var(--logo-dot)' } : WEIR_SYMBOL[tone];
}

function LogoSymbol({ height, ink, dot }: { height: number; ink: string; dot: string }) {
  const box = WEIR_SYMBOL_BOX;
  return (
    <svg
      width={round((height * box.width) / box.height)}
      height={height}
      viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flex: 'none' }}
    >
      <circle cx="8" cy="29" r="4.5" fill={ink} />
      <rect x="17" y="16" width="7.5" height="22" rx="3.75" fill={ink} />
      <circle cx="35.5" cy="21" r="7.5" fill={dot} />
    </svg>
  );
}

type WeirLogoProps = Omit<React.ComponentProps<'span'>, 'children'> & {
  /** `full`: symbol and wordmark. `symbol`: the symbol alone (collapsed sidebar). */
  variant?: 'full' | 'symbol';
  /** Wordmark font size in px; the symbol scales with it. */
  size?: number;
  /** `auto` follows the theme; `dark` or `light` pins it to that background. */
  tone?: Tone;
};

function WeirLogo({
  variant = 'full',
  size = 22,
  tone = 'auto',
  className,
  ...props
}: WeirLogoProps) {
  const { ink, dot } = colours(tone);
  // Brand page ratios (see the header comment), relative to the wordmark size.
  const symbolHeight = round(size * (39.8 / 52));
  const px = (ratio: number) => `${round(size * ratio)}px`;
  return (
    <span
      role="img"
      aria-label="Weir"
      data-slot="weir-logo"
      className={cn('inline-flex flex-none items-baseline', className)}
      style={{ gap: px(16.7 / 52) }}
      {...props}
    >
      <LogoSymbol height={symbolHeight} ink={ink} dot={dot} />
      {variant === 'full' && (
        <span
          aria-hidden="true"
          style={{
            fontFamily: "var(--font-weir-heading), 'Bricolage Grotesque', system-ui, sans-serif",
            fontWeight: 800,
            fontSize: `${size}px`,
            letterSpacing: '-0.03em',
            lineHeight: 1,
            color: ink,
            display: 'inline-flex',
            alignItems: 'baseline',
          }}
        >
          we
          <span
            style={{
              display: 'inline-block',
              width: px(6.8 / 52),
              height: px(26 / 52),
              borderRadius: px(1.8 / 52),
              background: ink,
              position: 'relative',
              margin: `0 ${px(1.8 / 52)}`,
            }}
          >
            <span
              style={{
                position: 'absolute',
                left: '50%',
                top: px(-14 / 52),
                width: px(9.9 / 52),
                height: px(9.9 / 52),
                marginLeft: px(-4.95 / 52),
                borderRadius: '50%',
                background: dot,
              }}
            />
          </span>
          r
        </span>
      )}
    </span>
  );
}

export { WeirLogo, type WeirLogoProps };
