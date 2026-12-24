// The visual side of the sign-in pages (.mockups/weir-brand/Sign-in.dc.html): Carbon panel with a
// faded grid, a stack of approval cards that drift in and out, and a line about the product. The
// cards are an illustration (aria-hidden) and stop moving under prefers-reduced-motion. D-AUTH: the
// mockup's attributed customer quote is replaced by an unattributed product line, because a
// signed-out page in the product must not carry a testimonial from a person who did not give it.

const CARDS = [
  {
    title: 'Refund £180 · HH-24790',
    who: 'Finance',
    chip: '#FF7A59',
    note: 'Revenue agent recommends partial',
  },
  {
    title: 'Early check-in 09:30 · HH-24811',
    who: 'Duty manager',
    chip: '#FF7A59',
    note: 'Needs review, under 2 hours',
  },
  {
    title: 'Quote ready · CL-2207',
    who: 'Account manager',
    chip: '#9DB7FF',
    note: 'Three Dublin suppliers shortlisted',
  },
] as const;

export function AuthArt() {
  return (
    <>
      <svg
        aria-hidden="true"
        focusable="false"
        className="pointer-events-none absolute inset-0 h-full w-full"
        style={{
          maskImage: 'radial-gradient(ellipse 70% 60% at 60% 40%, #000 10%, transparent 75%)',
          WebkitMaskImage: 'radial-gradient(ellipse 70% 60% at 60% 40%, #000 10%, transparent 75%)',
        }}
      >
        <defs>
          <pattern id="weir-auth-grid" width="32" height="32" patternUnits="userSpaceOnUse">
            <path d="M32 0H0V32" fill="none" stroke="#2A2E35" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#weir-auth-grid)" />
      </svg>
      <div className="relative flex max-w-[480px] flex-col gap-7">
        <div aria-hidden="true" className="flex flex-col gap-7">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[#9AA1AE] text-[13px]">
              Waiting for you in Arvel
            </span>
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#C6F432] text-xs">
              <span className="wa-pulse size-[7px] rounded-full bg-[#C6F432]" />
              Live
            </span>
          </div>
          <div className="flex flex-col gap-3">
            {CARDS.map((card, index) => (
              <div
                key={card.title}
                className="wa-stack flex flex-col gap-2.5 rounded-2xl border border-[#2C3038] bg-[#22252C] px-[18px] py-4"
                style={{ animationDelay: `${index * 0.6}s` }}
              >
                <div className="flex items-center justify-between gap-2.5">
                  <span className="font-bold text-[#E8EAED] text-[14.5px]">{card.title}</span>
                  <span
                    className="wa-mono inline-flex items-center whitespace-nowrap rounded-full px-[9px] py-[3px] text-[#16181D] text-[11px]"
                    style={{ background: card.chip }}
                  >
                    {card.who}
                  </span>
                </div>
                <span className="text-[#9AA1AE] text-[13px]">{card.note}</span>
                <div className="flex gap-2">
                  <span className="rounded-full bg-[#C6F432] px-3 py-1.5 font-bold text-[#16181D] text-xs">
                    Approve
                  </span>
                  <span className="rounded-full border border-[#9AA1AE] px-3 py-1.5 font-semibold text-[#E8EAED] text-xs">
                    Review
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
        <figure className="mt-3 flex flex-col gap-3.5">
          <blockquote
            className="m-0 font-semibold text-[#E8EAED] text-[22px] leading-[1.35] tracking-[-0.01em]"
            style={{ fontFamily: 'var(--wa-display)' }}
          >
            Approve fees from your phone between check-ins. Everything else just runs.
          </blockquote>
          <figcaption className="text-[#9AA1AE] text-sm">
            Agents do the work. People approve what matters.
          </figcaption>
        </figure>
      </div>
    </>
  );
}
