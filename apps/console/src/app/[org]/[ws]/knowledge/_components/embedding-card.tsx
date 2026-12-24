'use client';

// "Embedding model" card (D-121): which model indexes this organisation's knowledge. Automatic
// takes the first connected provider with embeddings. Owners and Admins (`providers:manage`)
// change it; everyone else reads it. Saving does not re-index: sources keep their index until
// they are re-indexed.

import {
  EMBEDDING_MODELS,
  type EmbeddingProviderId,
  embeddingProviderLabel,
  KNOWLEDGE_COPY,
  type KnowledgeEmbeddingView,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { useId, useState } from 'react';
import { setEmbeddingModelAction } from '../../../../../actions/knowledge';
import { ProviderSettingsText } from '../../../../../components/provider-settings-text';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';

const AUTO = 'auto';

const label = (provider: EmbeddingProviderId, model: string) =>
  `${embeddingProviderLabel(provider)} · ${model}`;

export function EmbeddingCard({
  view,
  params,
  canManage,
  keyRefused = false,
  base,
  onSaved,
}: {
  view: KnowledgeEmbeddingView;
  params: TenantParams;
  canManage: boolean;
  /** The last index pass failed because the provider refused the key (R5, D-213). */
  keyRefused?: boolean;
  base: string;
  onSaved: () => void;
}) {
  const ids = { select: useId(), note: useId(), error: useId() };
  const current = view.setting ? `${view.setting.provider}/${view.setting.model}` : AUTO;
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const options = view.available.flatMap((provider) =>
    EMBEDDING_MODELS[provider].map((m) => ({
      value: `${provider}/${m.model}`,
      text: label(provider, m.model),
    })),
  );
  // A saved choice whose provider was disconnected still shows, so the select is never blank.
  if (current !== AUTO && !options.some((o) => o.value === current) && view.setting?.provider) {
    options.push({ value: current, text: `${current} (not connected)` });
  }
  const effective = view.effective
    ? `${label(view.effective.provider, view.effective.model)}${view.effective.automatic ? ' (automatic)' : ''}`
    : null;

  const save = async () => {
    const [provider, ...rest] = value === AUTO ? [] : value.split('/');
    setBusy(true);
    setError(undefined);
    try {
      const result = await setEmbeddingModelAction(params, {
        provider: provider ?? null,
        model: rest.length ? rest.join('/') : null,
      });
      if (result.ok) {
        toast.success('Embedding model saved', {
          description: 'Sources keep their current index until they are re-indexed.',
        });
        onSaved();
      } else {
        setError(result.fieldErrors?.provider ?? result.fieldErrors?.model ?? result.error);
      }
    } catch {
      setError('Something went wrong. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="font-semibold text-base">Embedding model</h2>
        </CardTitle>
        <CardDescription>Turns your documents into vectors for retrieval.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-[13px]">
        {effective ? (
          <p>
            <span className="text-muted-foreground">In use: </span>
            <span className="font-medium">{effective}</span>
          </p>
        ) : (
          <p role="note" className="text-warning">
            {KNOWLEDGE_COPY.noEmbeddingProvider}
          </p>
        )}
        {keyRefused ? (
          <p role="note" className="text-danger">
            <ProviderSettingsText text={KNOWLEDGE_COPY.keyRefusedText} base={base} />
          </p>
        ) : null}
        {canManage ? (
          <div className="grid gap-1.5">
            <Label htmlFor={ids.select}>Model</Label>
            <Select value={value} onValueChange={setValue} disabled={busy}>
              <SelectTrigger
                id={ids.select}
                className="w-full"
                aria-describedby={error ? `${ids.note} ${ids.error}` : ids.note}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTO}>Automatic</SelectItem>
                {options.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.text}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={ids.note} className="text-muted-foreground">
              Changing it does not re-index. Re-index a source to use the new model.
            </p>
            <FieldError id={ids.error} message={error} />
            <Button
              type="button"
              variant="outline"
              className="justify-self-start"
              onClick={save}
              disabled={busy || value === current}
              aria-disabled={busy || value === current}
            >
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
