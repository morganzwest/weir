'use client';

// History tab (D-261) of the agent and Jev pages: every version newest first with what made it,
// the change note, the author and the time; a comparison of any two versions (the prompt as a
// text diff); and Restore, which confirms what will change (and any high-risk grant, FR-32) and
// then saves the old configuration as a new version. Restore needs `agents:write`.

import { useQuery } from '@tanstack/react-query';
import type { AgentHistory, AgentRestorePreview, AgentVersionRow } from '@weir/core';
import { AGENT_VERSION_COPY, agentVersionLabel } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  EmptyState,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  toast,
} from '@weir/ui';
import { GitCompare, History, Loader2, RotateCcw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import {
  compareAgentVersionsAction,
  previewAgentRestoreAction,
  restoreAgentVersionAction,
} from '../../../../../actions/agents';
import { formatDateTime } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { ChangeNote, noteOf } from '../_components/change-note';
import { VersionDiff } from './version-diff';

export const historyKey = (workspaceId: string, agentId: string) =>
  ['ws', workspaceId, 'agents', 'history', agentId] as const;

export function HistoryTab({
  params,
  workspaceId,
  agent,
  history,
  timeZone,
  canWrite,
  onRestored,
}: {
  params: TenantParams;
  workspaceId: string;
  agent: { id: string; name: string; updatedAt: string };
  history: AgentHistory | undefined;
  timeZone: string;
  canWrite: boolean;
  /** After a restore: refetch the page and the history. */
  onRestored: () => void;
}) {
  const ids = { from: useId(), to: useId() };
  const versions = history?.versions ?? [];
  const current = history?.current ?? null;
  const [pair, setPair] = useState<{ from: number; to: number } | null>(null);
  // Compare the newest change by default; follow new versions until a pair is chosen.
  const shown =
    pair ?? (current !== null && current > 1 ? { from: current - 1, to: current } : null);

  const comparison = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'compare', agent.id, shown?.from, shown?.to],
    queryFn: async () => {
      if (!shown) return null;
      const result = await compareAgentVersionsAction(params, agent.id, shown.from, shown.to);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    enabled: shown !== null,
  });

  const [restoring, setRestoring] = useState<AgentVersionRow | null>(null);

  if (!history) {
    return (
      <div className="grid gap-2" aria-hidden="true">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  const options = versions.map((v) => v.version);
  const selectVersion = (side: 'from' | 'to', value: string) => {
    const next = { ...(shown ?? { from: 1, to: current ?? 1 }), [side]: Number(value) };
    setPair(next);
  };

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <Card className="min-w-0">
        <CardHead
          title="Versions"
          description="Every saved change is kept. Turns and flow steps record the version they used."
        />
        <CardContent>
          {versions.length === 0 ? (
            <EmptyState
              icon={History}
              headingLevel={3}
              title="No versions yet"
              description="The next saved change creates the first version."
            />
          ) : (
            <ol className="flex flex-col" aria-label="Versions">
              {versions.map((version) => {
                const isCurrent = version.version === current;
                return (
                  <li
                    key={version.version}
                    className="flex min-w-0 flex-wrap items-start gap-3 border-b py-3 last:border-b-0"
                  >
                    <Badge variant={isCurrent ? 'success' : 'outline'} className="font-mono">
                      v{version.version}
                    </Badge>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words font-medium text-[13.5px]">
                          {agentVersionLabel({
                            change: version.change,
                            restoredFrom: version.restoredFrom,
                            sourceName: version.source?.name || null,
                          })}
                        </span>
                        {isCurrent ? <Badge variant="secondary">Current</Badge> : null}
                      </div>
                      {version.note ? (
                        <p className="break-words text-[13px]">“{version.note}”</p>
                      ) : null}
                      <p className="text-muted-foreground text-xs">
                        {version.author
                          ? `${version.author} · `
                          : version.change === 'initial'
                            ? ''
                            : 'Former member · '}
                        <time dateTime={version.createdAt}>
                          {formatDateTime(version.createdAt, timeZone)}
                        </time>
                      </p>
                    </div>
                    <div className="flex flex-none gap-1.5">
                      {current !== null && !isCurrent ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setPair({ from: version.version, to: current })}
                          aria-label={`Compare version ${version.version} with the current version`}
                        >
                          <GitCompare aria-hidden="true" />
                          Compare
                        </Button>
                      ) : null}
                      {canWrite && !isCurrent ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setRestoring(version)}
                          aria-label={`Restore version ${version.version}`}
                        >
                          <RotateCcw aria-hidden="true" />
                          Restore
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHead
          title="Compare versions"
          description="What changed from one version to another."
        />
        <CardContent className="grid gap-4">
          {options.length < 2 ? (
            <p className="text-[13px] text-muted-foreground">
              Only one version so far. Changes you save appear here.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor={ids.from}>From</Label>
                  <Select
                    value={shown ? String(shown.from) : undefined}
                    onValueChange={(value) => selectVersion('from', value)}
                  >
                    <SelectTrigger id={ids.from} className="w-full">
                      <SelectValue placeholder="Choose a version" />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((v) => (
                        <SelectItem key={v} value={String(v)}>
                          Version {v}
                          {v === current ? ' (current)' : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor={ids.to}>To</Label>
                  <Select
                    value={shown ? String(shown.to) : undefined}
                    onValueChange={(value) => selectVersion('to', value)}
                  >
                    <SelectTrigger id={ids.to} className="w-full">
                      <SelectValue placeholder="Choose a version" />
                    </SelectTrigger>
                    <SelectContent>
                      {options.map((v) => (
                        <SelectItem key={v} value={String(v)}>
                          Version {v}
                          {v === current ? ' (current)' : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div aria-live="polite" aria-busy={comparison.isFetching}>
                {comparison.isError ? (
                  <p className="text-[13px] text-danger">{comparison.error.message}</p>
                ) : comparison.data ? (
                  comparison.data.entries.length === 0 ? (
                    <p className="text-[13px] text-muted-foreground">
                      {AGENT_VERSION_COPY.noDifferences}
                    </p>
                  ) : (
                    <VersionDiff entries={comparison.data.entries} />
                  )
                ) : (
                  <Skeleton className="h-24 w-full" />
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {canWrite ? (
        <RestoreDialog
          params={params}
          agent={agent}
          version={restoring}
          current={current}
          onClose={() => setRestoring(null)}
          onRestored={() => {
            setRestoring(null);
            setPair(null);
            onRestored();
          }}
        />
      ) : null}
    </div>
  );
}

/** Confirms a restore: what it changes, what it cannot restore, high-risk grants, a note. */
function RestoreDialog({
  params,
  agent,
  version,
  current,
  onClose,
  onRestored,
}: {
  params: TenantParams;
  agent: { id: string; name: string; updatedAt: string };
  version: AgentVersionRow | null;
  current: number | null;
  onClose: () => void;
  onRestored: () => void;
}) {
  const riskId = useId();
  const [preview, setPreview] = useState<AgentRestorePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRisk, setConfirmRisk] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const target = version?.version ?? null;

  // A new target starts a new note; a save elsewhere while the dialog is open (a new
  // `updatedAt`) fetches the preview again and asks for the high-risk confirmation again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the target changes
  useEffect(() => setNote(''), [target]);
  const { org, ws } = params;
  useEffect(() => {
    setPreview(null);
    setError(null);
    setConfirmRisk(false);
    if (target === null || !agent.updatedAt) return;
    let live = true;
    void previewAgentRestoreAction({ org, ws }, agent.id, target).then((result) => {
      if (!live) return;
      if (result.ok) setPreview(result.value);
      else setError(result.error);
    });
    return () => {
      live = false;
    };
  }, [org, ws, agent.id, agent.updatedAt, target]);

  const highRisk = preview?.highRiskContracts ?? [];
  const nothing = preview !== null && preview.entries.length === 0;

  async function restore() {
    if (target === null || !preview) return;
    setBusy(true);
    const result = await restoreAgentVersionAction(params, agent.id, {
      version: target,
      expectedUpdatedAt: agent.updatedAt,
      ...(highRisk.length > 0 && confirmRisk ? { confirmHighRisk: true } : {}),
      ...noteOf(note),
    });
    setBusy(false);
    if (result.ok) {
      toast.success(`Version ${target} restored`, {
        description: AGENT_VERSION_COPY.restored(target, result.value.version),
      });
      onRestored();
      return;
    }
    toast.error('Could not restore the version', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') onRestored();
  }

  const next = (current ?? 0) + 1;
  return (
    <ConfirmDialog
      open={version !== null}
      onOpenChange={(open) => !open && onClose()}
      busy={busy}
      title={`Restore version ${target ?? ''}?`}
      description={`This saves the configuration of version ${target ?? ''} as version ${next}. ${agent.name} uses it from its next turn or step. No version is deleted.`}
      confirm="Restore version"
      confirmDisabled={!preview || nothing || (highRisk.length > 0 && !confirmRisk)}
      onConfirm={() => void restore()}
    >
      <div className="grid max-h-[50vh] gap-3 overflow-y-auto">
        {error ? (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        ) : !preview ? (
          <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            Checking what changes…
          </span>
        ) : nothing ? (
          <p className="text-[13px] text-muted-foreground">
            {AGENT_VERSION_COPY.sameAsCurrent(preview.version)}
          </p>
        ) : (
          <>
            <p className="font-medium text-[13px]">What changes</p>
            <VersionDiff entries={preview.entries} />
          </>
        )}
        {preview && (preview.skippedContracts.length > 0 || preview.skippedKnowledge.length > 0) ? (
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription>
              Not restored:{' '}
              {[
                ...preview.skippedContracts.map((name) => `${name} (deprecated contract)`),
                ...preview.skippedKnowledge.map((name) => `${name} (removed source)`),
              ].join(', ')}
              .
            </AlertDescription>
          </Alert>
        ) : null}
        {highRisk.length > 0 ? (
          <div className="flex items-start gap-2">
            <Checkbox
              id={riskId}
              className="mt-0.5"
              checked={confirmRisk}
              disabled={busy}
              onCheckedChange={(checked) => setConfirmRisk(checked === true)}
            />
            <Label htmlFor={riskId} className="font-normal">
              Grant <code className="font-mono">{highRisk.join(', ')}</code> again. It can move
              money or change bookings.
            </Label>
          </div>
        ) : null}
        {preview && !nothing ? (
          <ChangeNote value={note} onChange={setNote} disabled={busy} />
        ) : null}
      </div>
    </ConfirmDialog>
  );
}
