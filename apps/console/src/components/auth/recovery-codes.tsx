'use client';

// Ten recovery codes with Download (.txt), Copy and the required "I’ve saved these codes" before
// "Continue" (D-36). Shared by authenticator set-up and "Regenerate recovery codes" (T7.2).

import { AUTH_COPY } from '@weir/schemas';
import { Button, Checkbox, Label } from '@weir/ui';
import { Copy, Download } from 'lucide-react';
import { useId, useState } from 'react';

export function RecoveryCodes({
  codes,
  onContinue,
  continueLabel = 'Continue',
}: {
  codes: string[];
  onContinue: () => void;
  continueLabel?: string;
}) {
  const [saved, setSaved] = useState(false);
  const [savedError, setSavedError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const id = useId();
  const savedId = `${id}-saved`;

  const codesText = () => `Weir recovery codes\nEach code works once.\n\n${codes.join('\n')}\n`;

  function download() {
    const url = URL.createObjectURL(new Blob([codesText()], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'weir-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(url);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(codesText());
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  function finish() {
    if (!saved) {
      setSavedError(AUTH_COPY.savedCodesRequired);
      return;
    }
    onContinue();
  }

  return (
    <>
      <ul
        aria-label="Recovery codes"
        className="mb-4 grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border bg-muted/40 p-4 text-center font-mono text-sm"
      >
        {codes.map((recoveryCode) => (
          <li key={recoveryCode}>{recoveryCode}</li>
        ))}
      </ul>
      <div className="mb-5 grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" onClick={download}>
          <Download aria-hidden="true" />
          Download
        </Button>
        <Button type="button" variant="outline" onClick={() => void copy()}>
          <Copy aria-hidden="true" />
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <div className="mb-5 space-y-1.5">
        <div className="flex items-center gap-2">
          <Checkbox
            id={savedId}
            checked={saved}
            onCheckedChange={(value) => {
              setSaved(value === true);
              setSavedError(undefined);
            }}
            aria-invalid={savedError ? true : undefined}
            aria-describedby={savedError ? `${savedId}-error` : undefined}
          />
          <Label htmlFor={savedId} className="font-normal">
            I’ve saved these codes
          </Label>
        </div>
        {savedError ? (
          <p id={`${savedId}-error`} role="alert" className="text-danger text-xs">
            {savedError}
          </p>
        ) : null}
      </div>
      <Button type="button" size="lg" className="w-full" onClick={finish}>
        {continueLabel}
      </Button>
    </>
  );
}
