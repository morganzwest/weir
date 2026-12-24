import type * as React from 'react';
import { cn } from '../lib/utils';
import { type CodeToken, tokenLines } from './code-tokens';

/** Token colours (prototype `.ck`, `.cs`, `.cc`, `.cf`), each AA on the card background. */
const TOKEN_CLASS: Record<CodeToken['kind'], string | undefined> = {
  comment: 'text-code-comment italic',
  string: 'text-code-string',
  keyword: 'text-code-keyword',
  number: 'text-code-number',
  literal: 'text-code-literal',
  key: 'text-code-key',
  call: 'text-code-call',
  plain: undefined,
};

type CodeViewProps = Omit<React.ComponentProps<'section'>, 'children'> & {
  tokens: readonly CodeToken[];
  /** Accessible name for the scrollable region, for example "Flow code". */
  label: string;
};

/**
 * Read-only, highlighted code with line numbers (flow builder Code and Definition views, D-186).
 * Line numbers are not selectable, so selecting and copying takes the code only. The block is
 * keyboard focusable so it can be scrolled without a pointer.
 */
function CodeView({ tokens, label, className, ...props }: CodeViewProps) {
  const lines = tokenLines(tokens);
  const gutter = `${String(lines.length).length + 1}ch`;
  return (
    <section
      data-slot="code-view"
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
      tabIndex={0}
      className={cn(
        'overflow-auto rounded-lg border bg-card outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        className,
      )}
      {...props}
    >
      <pre className="w-fit min-w-full py-3 font-mono text-[12.5px] leading-[1.6]">
        {lines.map((line, n) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional and never reordered.
          <div key={n} className="flex whitespace-pre pr-4">
            <span
              aria-hidden="true"
              className="sticky left-0 flex-none select-none bg-card pr-4 pl-3 text-right text-muted-foreground"
              style={{ width: `calc(${gutter} + 1.75rem)` }}
            >
              {n + 1}
            </span>
            <code>
              {line.length === 0
                ? ' '
                : line.map((token, i) => {
                    const tokenClass = TOKEN_CLASS[token.kind];
                    return tokenClass ? (
                      // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional.
                      <span key={i} className={tokenClass}>
                        {token.text}
                      </span>
                    ) : (
                      token.text
                    );
                  })}
            </code>
          </div>
        ))}
      </pre>
    </section>
  );
}

export { CodeView, type CodeViewProps };
