'use client';

// Plain code blocks of the Developers tabs: a shell command or request in mono, without line
// numbers or highlighting (the TypeScript samples use CodeView). `CommandBlock` adds the copy
// button beside a one-line command, as the HTTP API and SDK tabs show it.

import { Button } from '@weir/ui';
import { Copy } from 'lucide-react';
import { copyText } from '../../contracts/[id]/copy';

export function CodeBlock({ label, code }: { label: string; code: string }) {
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
      tabIndex={0}
      className="overflow-auto rounded-lg bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <pre className="w-fit min-w-full whitespace-pre px-3.5 py-3 font-mono text-[12.5px] leading-[1.6]">
        {code}
      </pre>
    </section>
  );
}

export function CommandBlock({
  label,
  command,
  copyLabel,
}: {
  label: string;
  command: string;
  /** Accessible name of the copy button, for example "Copy the install command". */
  copyLabel: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">
        <CodeBlock label={label} code={command} />
      </div>
      <Button
        variant="outline"
        size="xs"
        aria-label={copyLabel}
        onClick={() => void copyText(command, 'Command copied')}
      >
        <Copy aria-hidden="true" />
      </Button>
    </div>
  );
}
