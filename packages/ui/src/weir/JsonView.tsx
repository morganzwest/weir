import type * as React from 'react';
import { cn } from '../lib/utils';
import { type JsonToken, tokenizeJson } from './json-tokens';

const TOKEN_CLASS: Record<JsonToken['kind'], string | undefined> = {
  key: 'text-code-key',
  string: 'text-code-string',
  number: 'text-code-number',
  literal: 'text-code-literal',
  plain: undefined,
};

type JsonViewProps = Omit<React.ComponentProps<'section'>, 'children'> & {
  value: unknown;
  /** Accessible name for the scrollable region, for example "Event payload". */
  label?: string;
};

/**
 * Read-only, syntax-coloured JSON (prototype `pre.json`). Values are rendered as text nodes, never
 * as HTML. The block scrolls (max 420 px high) and is keyboard focusable so it can be scrolled
 * without a pointer.
 */
function JsonView({ value, label = 'JSON', className, ...props }: JsonViewProps) {
  const tokens = tokenizeJson(value);
  return (
    <section
      data-slot="json-view"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
      tabIndex={0}
      className={cn(
        'max-h-[420px] overflow-auto rounded-lg bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        className,
      )}
      {...props}
    >
      <pre className="w-fit min-w-full whitespace-pre px-3.5 py-3 font-mono text-[12.5px] leading-[1.6]">
        {tokens.map((token, i) => {
          const tokenClass = TOKEN_CLASS[token.kind];
          return tokenClass ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional and never reordered.
            <span key={i} className={tokenClass}>
              {token.text}
            </span>
          ) : (
            token.text
          );
        })}
      </pre>
    </section>
  );
}

export { JsonView, type JsonViewProps };
