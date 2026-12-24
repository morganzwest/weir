'use client';

// "Test retrieval" card (T3.7, SPEC FR-53, agents-pages §6, D-122): ask a question over every
// source of the workspace or one source and see exactly which chunks an agent would get, with the
// hybrid relevance score (green above 0.7, amber above 0.5, grey otherwise), the chunk's heading,
// text and source. The question is remembered for the browser session; "Search this source" in a
// row's menu sets the scope and focuses the question. Every member may test.

import {
  type KnowledgeSourceRow,
  RETRIEVAL_COPY,
  type RetrievalResult,
  retrievalScoreTone,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { Info, Loader2, Search } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { testRetrievalAction } from '../../../../../actions/knowledge-retrieval';
import { ProviderSettingsText } from '../../../../../components/provider-settings-text';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';

/** The scope select's value for every source. */
export const ALL_SOURCES = 'all';

const TONE_VARIANT = { success: 'success', warning: 'warning', neutral: 'secondary' } as const;

const storageKey = (workspaceId: string) => `weir:knowledge:test-query:${workspaceId}`;

export function TestRetrievalCard({
  params,
  workspaceId,
  sources,
  scope,
  onScopeChange,
  focusRequest,
}: {
  params: TenantParams;
  workspaceId: string;
  sources: readonly KnowledgeSourceRow[];
  /** `all` or a source ID. */
  scope: string;
  onScopeChange: (scope: string) => void;
  /** Increments when "Search this source" asks for the question to be focused. */
  focusRequest: number;
}) {
  const ids = { query: useId(), scope: useId(), error: useId(), results: useId() };
  const [query, setQuery] = useState<string>(RETRIEVAL_COPY.defaultQuery);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [result, setResult] = useState<RetrievalResult | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // Remembered per workspace for this browser session.
  useEffect(() => {
    const saved = window.sessionStorage.getItem(storageKey(workspaceId));
    if (saved !== null) setQuery(saved);
  }, [workspaceId]);
  useEffect(() => {
    if (focusRequest === 0) return;
    // After the menu has closed and released focus.
    const timer = window.setTimeout(() => {
      input.current?.focus();
      input.current?.scrollIntoView({ block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focusRequest]);

  // Sources with chunks to search (live tools have none; agents-pages §6).
  const searchable = sources.filter((s) => s.kind !== 'live' && s.chunkCount > 0);
  const scoped =
    scope === ALL_SOURCES || searchable.some((s) => s.id === scope) ? scope : ALL_SOURCES;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const question = query.trim();
    if (!question) {
      setError(RETRIEVAL_COPY.emptyQuery);
      toast.error(RETRIEVAL_COPY.emptyQuery);
      input.current?.focus();
      return;
    }
    window.sessionStorage.setItem(storageKey(workspaceId), question);
    setBusy(true);
    setError(undefined);
    try {
      const response = await testRetrievalAction(params, {
        query: question,
        sourceId: scoped === ALL_SOURCES ? null : scoped,
      });
      if (response.ok) setResult(response.value);
      else {
        setResult(null);
        setError(response.error);
      }
    } catch {
      setResult(null);
      setError('Something went wrong. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="font-semibold text-base">{RETRIEVAL_COPY.title}</h2>
        </CardTitle>
        <CardDescription>{RETRIEVAL_COPY.description}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-[13px]">
        <form className="grid gap-3" onSubmit={submit} noValidate>
          <div className="grid gap-1.5">
            <Label htmlFor={ids.query}>{RETRIEVAL_COPY.queryLabel}</Label>
            <Input
              ref={input}
              id={ids.query}
              value={query}
              maxLength={2000}
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
              aria-invalid={error === RETRIEVAL_COPY.emptyQuery || undefined}
              aria-describedby={error ? ids.error : undefined}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={ids.scope}>{RETRIEVAL_COPY.scopeLabel}</Label>
            <Select value={scoped} onValueChange={onScopeChange} disabled={busy}>
              <SelectTrigger id={ids.scope} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_SOURCES}>{RETRIEVAL_COPY.allSources}</SelectItem>
                {searchable.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <FieldError
            id={ids.error}
            message={
              error ? (
                <ProviderSettingsText text={error} base={`/${params.org}/${params.ws}`} />
              ) : undefined
            }
          />
          <Button type="submit" className="w-full" disabled={busy} aria-disabled={busy}>
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Search aria-hidden="true" />
            )}
            {RETRIEVAL_COPY.retrieve}
          </Button>
        </form>
        <section aria-label="Retrieved chunks" aria-live="polite" aria-busy={busy}>
          {result ? (
            result.chunks.length === 0 ? (
              <p className="text-muted-foreground">{RETRIEVAL_COPY.none}</p>
            ) : (
              <>
                <h3 id={ids.results} className="mb-2 font-medium text-[13px]">
                  {RETRIEVAL_COPY.results(result.chunks.length)}
                </h3>
                {result.keywordOnlyModels.length > 0 || result.mode === 'keyword' ? (
                  <p role="note" className="mb-2 flex items-start gap-1.5 text-muted-foreground">
                    <Info aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
                    <span>
                      {result.keywordOnlyModels.length > 0
                        ? RETRIEVAL_COPY.keywordOnly
                        : RETRIEVAL_COPY.keywordIndex}
                    </span>
                  </p>
                ) : null}
                <ol className="grid gap-2" aria-labelledby={ids.results}>
                  {result.chunks.map((chunk) => {
                    const score = chunk.score.toFixed(2);
                    return (
                      <li
                        key={chunk.id}
                        data-chunk-id={chunk.id}
                        className="grid gap-1 rounded-md border p-2.5"
                      >
                        <div className="flex items-start gap-2">
                          <Badge
                            variant={TONE_VARIANT[retrievalScoreTone(chunk.score)]}
                            className="font-mono tabular-nums"
                            aria-label={RETRIEVAL_COPY.scoreLabel(score)}
                          >
                            {score}
                          </Badge>
                          <span className="min-w-0 break-words font-medium">{chunk.title}</span>
                        </div>
                        <p className="line-clamp-4 break-words text-muted-foreground">
                          {chunk.text}
                        </p>
                        <p className="truncate text-muted-foreground text-xs">{chunk.sourceName}</p>
                      </li>
                    );
                  })}
                </ol>
              </>
            )
          ) : null}
        </section>
      </CardContent>
    </Card>
  );
}
