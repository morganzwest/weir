// The Weir mark and wordmark as drawn in .mockups/weir-brand/Sign-in.dc.html: three gates (a
// small round, a tall pill and a raised accent round) and "weir" whose i is a gate post with the
// accent dot. Ink follows the text colour; the accent is Olive on light and Lime on Weir dark.

export function WeirWordmark({ size = 24 }: { size?: number }) {
  const scale = size / 24;
  return (
    <span className="inline-flex items-baseline" style={{ gap: 7.7 * scale }}>
      <svg
        width={29.6 * scale}
        height={18.4 * scale}
        viewBox="3.5 13.5 39.5 24.5"
        fill="none"
        aria-hidden="true"
        focusable="false"
        className="block flex-none"
      >
        <circle cx="8" cy="29" r="4.5" fill="currentColor" />
        <rect x="17" y="16" width="7.5" height="22" rx="3.75" fill="currentColor" />
        <circle cx="35.5" cy="21" r="7.5" fill="var(--wa-accent)" />
      </svg>
      <span
        aria-hidden="true"
        className="inline-flex items-baseline"
        style={{
          fontFamily: 'var(--wa-display)',
          fontWeight: 800,
          fontSize: size,
          letterSpacing: '-0.03em',
          lineHeight: 1,
        }}
      >
        we
        <span
          className="relative inline-block bg-current"
          style={{
            width: 3.1 * scale,
            height: 12 * scale,
            borderRadius: 0.8 * scale,
            margin: `0 ${0.8 * scale}px`,
          }}
        >
          <span
            className="absolute left-1/2 rounded-full"
            style={{
              top: -6.5 * scale,
              width: 4.6 * scale,
              height: 4.6 * scale,
              marginLeft: -2.3 * scale,
              background: 'var(--wa-accent)',
            }}
          />
        </span>
        r
      </span>
      <span className="sr-only">Weir</span>
    </span>
  );
}
