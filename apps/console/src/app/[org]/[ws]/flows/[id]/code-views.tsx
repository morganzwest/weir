'use client';

// The builder's Code and Definition views (T5.6, SPEC FR-63, prototype build-pages §3.12 and
// §3.13, D-186): read-only, highlighted, with line numbers and Copy; the Code view also downloads
// the TypeScript as a .ts file. Both follow the draft as it is edited.

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  type CodeToken,
  CodeView,
  toast,
  tokenizeJsonCode,
  tokenizeTypeScript,
} from '@weir/ui';
import { Braces, Code, Copy, Download } from 'lucide-react';
import { type ReactNode, useMemo } from 'react';
import { CODE_VIEW_COPY, codeFileName } from '../../../../../lib/flow-builder/code-view';
import { PUBLISH_COPY } from '../../../../../lib/flow-builder/publish';

async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error(CODE_VIEW_COPY.copyFailed);
  }
}

function ViewFrame({
  icon,
  title,
  body,
  actions,
  tokens,
  label,
}: {
  icon: ReactNode;
  title: string;
  body: ReactNode;
  actions: ReactNode;
  tokens: readonly CodeToken[];
  label: string;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-4">
      <Alert variant="info">
        {icon}
        <AlertTitle className="text-foreground">{title}</AlertTitle>
        <AlertDescription className="text-foreground">{body}</AlertDescription>
      </Alert>
      <div className="flex flex-wrap justify-end gap-2">{actions}</div>
      <CodeView tokens={tokens} label={label} className="min-h-0 flex-1" />
    </div>
  );
}

/** Code view (build-pages §3.12): the draft as TypeScript with @weirlabs/sdk. */
export function FlowCodeView({ code, flowName }: { code: string; flowName: string }) {
  const tokens = useMemo(() => tokenizeTypeScript(code), [code]);
  const download = () => {
    const file = codeFileName(flowName);
    const url = URL.createObjectURL(new Blob([code], { type: 'text/typescript;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = file;
    link.click();
    // Revoke after the click has started the download.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    toast.success(CODE_VIEW_COPY.downloaded(file));
  };
  return (
    <ViewFrame
      icon={<Code aria-hidden="true" />}
      title={CODE_VIEW_COPY.title}
      body={CODE_VIEW_COPY.body}
      tokens={tokens}
      label={CODE_VIEW_COPY.region}
      actions={
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void copyText(code, CODE_VIEW_COPY.copied)}
          >
            <Copy aria-hidden="true" />
            {CODE_VIEW_COPY.copy}
          </Button>
          <Button size="sm" variant="outline" onClick={download}>
            <Download aria-hidden="true" />
            {CODE_VIEW_COPY.download}
          </Button>
        </>
      }
    />
  );
}

/** Definition (JSON) view (build-pages §3.13, FR-63): read-only, with a copy button. */
export function DefinitionView({ value }: { value: unknown }) {
  const tokens = useMemo(() => tokenizeJsonCode(value), [value]);
  return (
    <ViewFrame
      icon={<Braces aria-hidden="true" />}
      title={PUBLISH_COPY.definitionTitle}
      body={PUBLISH_COPY.definitionBody}
      tokens={tokens}
      label="Flow definition"
      actions={
        <Button
          size="sm"
          variant="outline"
          onClick={() => void copyText(JSON.stringify(value, null, 2), PUBLISH_COPY.copied)}
        >
          <Copy aria-hidden="true" />
          Copy
        </Button>
      }
    />
  );
}
