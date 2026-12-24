'use client';

// "How this sounds" (D-232): writes a sample reply to an editable sample guest message with an
// agent's provider and model and the reply settings on screen, saved or not. The call counts
// against the agent's spend today like a Playground message; nothing else is kept. Shown on the
// Configuration tab and in the voice editor to people with `agents:write`.

import {
  PREVIEW_COPY,
  PREVIEW_SAMPLE_MESSAGE,
  type ReplyPreview,
  type ReplyStyle,
  replyStyleSchema,
  VOICE_LIMITS,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@weir/ui';
import { CircleAlert, Loader2, MessageSquareText, Sparkles } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { previewReplyAction } from '../../../../../actions/voices';
import { ProviderSettingsText } from '../../../../../components/provider-settings-text';
import type { TenantParams } from '../../../../../server/tenant-context';
import { spendAmount } from './spend-bar';

type WrittenAs = 'chat' | 'email';

export function HowThisSounds({
  params,
  base,
  agentId,
  style,
  agentPicker,
}: {
  params: TenantParams;
  /** `/{org}/{ws}`, for the Settings, Providers link in provider errors. */
  base: string;
  /** The agent whose model writes it; null while none is chosen. */
  agentId: string | null;
  style: ReplyStyle;
  /** The voice editor's "Write it with" agent select. */
  agentPicker?: ReactNode;
}) {
  const ids = { message: useId(), writtenAs: useId(), hint: useId(), status: useId() };
  const [message, setMessage] = useState(PREVIEW_SAMPLE_MESSAGE);
  const [writtenAs, setWrittenAs] = useState<WrittenAs>('chat');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ReplyPreview | null>(null);

  async function write() {
    if (busy || !agentId) return;
    const parsed = replyStyleSchema.safeParse(style);
    if (!parsed.success) {
      setError('Some reply settings are not valid. Fix them, then try again.');
      return;
    }
    if (!message.trim()) {
      setError(PREVIEW_COPY.messageEmpty);
      return;
    }
    setBusy(true);
    setError(null);
    const result = await previewReplyAction(params, agentId, {
      style: parsed.data,
      message,
      ...(parsed.data.format === 'channel' ? { writtenAs } : {}),
    });
    setBusy(false);
    if (result.ok) {
      setPreview(result.value);
      return;
    }
    setError(result.error);
  }

  return (
    <section aria-labelledby={`${ids.message}-title`} className="grid gap-3">
      <div className="grid gap-0.5">
        <h3 id={`${ids.message}-title`} className="font-semibold text-sm">
          How this sounds
        </h3>
        <p id={ids.hint} className="text-[13px] text-muted-foreground">
          Writes a sample reply with these settings, saved or not. It counts towards the agent’s
          spend today. Nothing is sent to anyone.
        </p>
      </div>
      {agentPicker}
      <div className="grid gap-1.5">
        <Label htmlFor={ids.message}>Sample guest message</Label>
        <Textarea
          id={ids.message}
          rows={3}
          maxLength={VOICE_LIMITS.sampleMax}
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            setError(null);
          }}
          aria-describedby={ids.hint}
        />
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {style.format === 'channel' ? (
          <div className="grid gap-1.5">
            <Label htmlFor={ids.writtenAs}>Show it as</Label>
            <Select value={writtenAs} onValueChange={(v) => setWrittenAs(v as WrittenAs)}>
              <SelectTrigger id={ids.writtenAs} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="chat">A chat</SelectItem>
                <SelectItem value="email">An email</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <Button
          type="button"
          variant="outline"
          onClick={write}
          disabled={busy || !agentId}
          aria-disabled={busy || !agentId}
          aria-describedby={ids.status}
        >
          {busy ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : (
            <Sparkles aria-hidden="true" />
          )}
          {busy ? 'Writing a reply…' : preview ? 'Write another' : 'Write a sample reply'}
        </Button>
      </div>
      <div id={ids.status} aria-live="polite" className="grid gap-2">
        {error ? (
          <Alert variant="danger">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>
              <span className="font-medium">Error:</span>{' '}
              <ProviderSettingsText text={error} base={base} />
            </AlertDescription>
          </Alert>
        ) : null}
        {busy ? <p className="sr-only">Writing a sample reply.</p> : null}
        {preview && !busy ? (
          <figure className="m-0 grid gap-2 rounded-[10px] border bg-muted/40 p-3">
            <figcaption className="flex flex-wrap items-center gap-x-2 text-[12.5px] text-muted-foreground">
              <MessageSquareText aria-hidden="true" className="size-3.5" />
              <span>Sample {preview.writtenAs === 'email' ? 'email' : 'chat reply'}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">{preview.model}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {preview.tokens.toLocaleString('en-GB')} tokens,{' '}
                {spendAmount(preview.costMicroPence)}
              </span>
            </figcaption>
            <p className="m-0 whitespace-pre-wrap text-sm">{preview.text}</p>
          </figure>
        ) : null}
      </div>
    </section>
  );
}
