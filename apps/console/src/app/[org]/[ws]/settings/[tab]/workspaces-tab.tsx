'use client';

// Settings > Workspaces (T7.9, FR-04, FR-120, prototype gov-pages §4.2, D-159): a card per
// workspace with its counts, "Switch to", Rename and Archive; "New workspace" copies the current
// guardrail policies by default. Archive needs the workspace name typed, because the workspace
// leaves the console and stops accepting events. Archived workspaces are listed with "Restore".
// Members without `workspaces:manage` see the cards without the actions.

import type { WorkspaceCard } from '@weir/core';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  toast,
} from '@weir/ui';
import { Archive, CircleCheck, Loader2, Pencil, Plus, Star } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  archiveWorkspaceAction,
  renameWorkspaceAction,
  restoreWorkspaceAction,
} from '../../../../../actions/settings';
import { NewWorkspaceDialog } from '../../../../../components/shell/new-workspace-dialog';
import { workspaceBase, workspaceInitials } from '../../../../../lib/console-nav';
import { FieldError } from '../../contracts/_components/field-error';

export interface WorkspacesTabProps {
  params: { org: string; ws: string };
  orgSlug: string;
  currentId: string;
  currentName: string;
  cards: WorkspaceCard[];
  canManage: boolean;
}

const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`;

function eventsLabel(n: number) {
  return n > 10_000 ? '10,000+ events' : plural(n, 'event');
}

type Dialogs =
  | { kind: 'create' }
  | { kind: 'rename'; card: WorkspaceCard }
  | { kind: 'archive'; card: WorkspaceCard }
  | null;

export function WorkspacesTab(props: WorkspacesTabProps) {
  const { params, orgSlug, currentId, cards, canManage } = props;
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const active = cards.filter((card) => !card.archivedAt);
  const archived = cards.filter((card) => card.archivedAt);

  async function restore(card: WorkspaceCard) {
    setRestoring(card.id);
    const result = await restoreWorkspaceAction(params, card.id);
    setRestoring(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Workspace restored', { description: card.name });
    router.refresh();
  }

  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[640px] text-muted-foreground text-sm">
          Workspaces isolate agents, flows, events and ledgers inside the organisation, for example
          one per brand.
        </p>
        {canManage ? (
          <Button onClick={() => setDialog({ kind: 'create' })}>
            <Plus aria-hidden="true" />
            New workspace
          </Button>
        ) : null}
      </div>
      <h2 className="sr-only">Active workspaces</h2>
      <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-label="Workspaces">
        {active.map((card) => (
          <li key={card.id}>
            <Card className="h-full">
              <CardHeader>
                <div className="flex items-start gap-3">
                  <span
                    aria-hidden="true"
                    className="grid size-9 flex-none place-items-center rounded-md bg-muted font-semibold text-sm"
                  >
                    {workspaceInitials(card.name)}
                  </span>
                  <div className="grid min-w-0 gap-1">
                    <CardTitle>
                      <h3 className="truncate">{card.name}</h3>
                    </CardTitle>
                    <CardDescription className="truncate">
                      {card.description || 'No description'}
                    </CardDescription>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {card.id === currentId ? (
                    <Badge variant="success">
                      <CircleCheck aria-hidden="true" />
                      Current
                    </Badge>
                  ) : null}
                  {card.primary ? (
                    <Badge variant="outline">
                      <Star aria-hidden="true" />
                      Primary
                    </Badge>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent className="text-muted-foreground text-sm">
                {plural(card.agents, 'agent')} · {plural(card.flows, 'flow')} ·{' '}
                {eventsLabel(card.events)}
              </CardContent>
              <CardFooter className="mt-auto flex flex-wrap gap-2 border-t pt-4">
                {card.id !== currentId ? (
                  <Button asChild size="sm" variant="outline">
                    <Link
                      href={`${workspaceBase(orgSlug, card.id)}/settings/workspaces`}
                      aria-label={`Switch to ${card.name}`}
                    >
                      Switch to
                    </Link>
                  </Button>
                ) : null}
                {canManage ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Rename ${card.name}`}
                      onClick={() => setDialog({ kind: 'rename', card })}
                    >
                      <Pencil aria-hidden="true" />
                      Rename
                    </Button>
                    {!card.primary ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger hover:text-danger"
                        aria-label={`Archive ${card.name}`}
                        onClick={() => setDialog({ kind: 'archive', card })}
                      >
                        <Archive aria-hidden="true" />
                        Archive
                      </Button>
                    ) : null}
                  </>
                ) : null}
              </CardFooter>
            </Card>
          </li>
        ))}
      </ul>
      {archived.length > 0 ? (
        <section aria-labelledby="archived-workspaces" className="grid gap-3">
          <h2 id="archived-workspaces" className="font-semibold text-base">
            Archived
          </h2>
          <ul className="grid gap-2">
            {archived.map((card) => (
              <li
                key={card.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
              >
                <div className="grid min-w-0 gap-0.5">
                  <span className="truncate font-medium text-sm">{card.name}</span>
                  <span className="text-muted-foreground text-xs">
                    {plural(card.agents, 'agent')} · {plural(card.flows, 'flow')} ·{' '}
                    {eventsLabel(card.events)}
                  </span>
                </div>
                {canManage ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={restoring === card.id}
                    aria-label={`Restore ${card.name}`}
                    onClick={() => void restore(card)}
                  >
                    {restoring === card.id ? (
                      <Loader2 aria-hidden="true" className="animate-spin" />
                    ) : null}
                    Restore
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <NewWorkspaceDialog
        open={dialog?.kind === 'create'}
        onOpenChange={(open) => !open && setDialog(null)}
        params={params}
        currentName={props.currentName}
        onCreated={(created) => {
          setDialog(null);
          toast.success('Workspace created', { description: created.name });
          router.push(`${workspaceBase(orgSlug, created.id)}/settings/workspaces`);
        }}
      />
      <RenameDialog
        card={dialog?.kind === 'rename' ? dialog.card : null}
        onClose={() => setDialog(null)}
        params={params}
        onRenamed={() => {
          setDialog(null);
          router.refresh();
        }}
      />
      <ArchiveDialog
        card={dialog?.kind === 'archive' ? dialog.card : null}
        onClose={() => setDialog(null)}
        params={params}
        onArchived={(card, primaryWorkspaceId) => {
          setDialog(null);
          toast.success('Workspace archived', { description: card.name });
          if (card.id === currentId) {
            router.push(`${workspaceBase(orgSlug, primaryWorkspaceId)}/settings/workspaces`);
          } else {
            router.refresh();
          }
        }}
      />
    </div>
  );
}

function RenameDialog({
  card,
  onClose,
  params,
  onRenamed,
}: {
  card: WorkspaceCard | null;
  onClose: () => void;
  params: { org: string; ws: string };
  onRenamed: () => void;
}) {
  const base = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (card) {
      setName(card.name);
      setDescription(card.description ?? '');
      setError(undefined);
    }
  }, [card]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!card || busy) return;
    if (name.trim().length < 2) {
      setError('Name the workspace');
      return;
    }
    if (name.trim() === card.name && description.trim() === (card.description ?? '')) {
      toast('No changes to save');
      onClose();
      return;
    }
    setBusy(true);
    const result = await renameWorkspaceAction(params, {
      workspaceId: card.id,
      name,
      description,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.fieldErrors?.name ?? undefined);
      if (!result.fieldErrors?.name) toast.error(result.error);
      return;
    }
    if (!result.value.changed) {
      toast('No changes to save');
      onClose();
      return;
    }
    toast.success('Workspace renamed', { description: name.trim() });
    onRenamed();
  }

  return (
    <Dialog open={card !== null} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename workspace</DialogTitle>
            <DialogDescription>
              The new name shows in the switcher and on every page of this workspace.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${base}-name`}>Name</Label>
            <Input
              id={`${base}-name`}
              value={name}
              maxLength={60}
              onChange={(e) => {
                setName(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${base}-name-error` : undefined}
            />
            <FieldError id={`${base}-name-error`} message={error} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${base}-description`}>Description</Label>
            <Input
              id={`${base}-description`}
              value={description}
              maxLength={200}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ArchiveDialog({
  card,
  onClose,
  params,
  onArchived,
}: {
  card: WorkspaceCard | null;
  onClose: () => void;
  params: { org: string; ws: string };
  onArchived: (card: WorkspaceCard, primaryWorkspaceId: string) => void;
}) {
  const base = useId();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // Keeps naming the workspace while the dialog fades out after `card` clears.
  const lastCard = useRef(card);
  if (card) lastCard.current = card;
  const shown = card ?? lastCard.current;

  useEffect(() => {
    if (card) {
      setTyped('');
      setError(undefined);
    }
  }, [card]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!card || busy) return;
    if (typed.trim() !== card.name) {
      setError('Type the workspace name exactly to confirm.');
      return;
    }
    setBusy(true);
    const result = await archiveWorkspaceAction(params, {
      workspaceId: card.id,
      confirmName: typed,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.fieldErrors?.confirmName);
      if (!result.fieldErrors?.confirmName) toast.error(result.error);
      return;
    }
    onArchived(card, result.value.primaryWorkspaceId);
  }

  return (
    <Dialog open={card !== null} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Archive {shown?.name}?</DialogTitle>
            <DialogDescription>
              The workspace leaves the switcher and stops accepting events from API keys, webhooks,
              MCP, schedules and agents. Runs already in progress finish. Its data and ledger are
              kept, and an owner or admin can restore it here.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${base}-confirm`}>
              Type <span className="font-mono">{shown?.name}</span> to confirm
            </Label>
            <Input
              id={`${base}-confirm`}
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${base}-confirm-error` : undefined}
            />
            <FieldError id={`${base}-confirm-error`} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Archive workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
