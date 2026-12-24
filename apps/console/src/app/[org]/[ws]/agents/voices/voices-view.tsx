'use client';

// Agents > Voices (D-230, D-231, D-232): a card per voice with a summary of how it sounds and the
// agents on it; "New voice", the editor (name and every reply setting, with "How this sounds"
// written by one of the workspace's agents), and delete with the typed name, which says which
// agents keep a copy. Live: voice and agent entries on the ledger refetch the list. View-only
// without `agents:write`.

import { useQuery } from '@tanstack/react-query';
import {
  DEFAULT_REPLY_STYLE,
  type ReplyStyle,
  replyStyleSummary,
  VOICE_COPY,
  VOICE_LIMITS,
  type VoicesPage,
  type VoiceView,
} from '@weir/schemas';
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import { AudioLines, ChevronRight, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  createVoiceAction,
  deleteVoiceAction,
  updateVoiceAction,
  type VoicesActionResult,
  voicesPageAction,
} from '../../../../../actions/voices';
import { type FormErrors, styleErrorKey, tidyStyle } from '../../../../../lib/agents/form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';
import { HowThisSounds } from '../_components/how-this-sounds';
import { ReplyStyleFields } from '../_components/reply-style-fields';
import { useAgentLive } from '../_components/use-agent-live';

function unwrap<T>(result: VoicesActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

type Editing = { kind: 'new' } | { kind: 'edit'; voice: VoiceView } | null;

export function VoicesView({
  params,
  base,
  workspaceId,
  canWrite,
  initialPage,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canWrite: boolean;
  initialPage: VoicesPage;
}) {
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<VoiceView | null>(null);
  const restoreEditFocus = useReturnFocus(editing !== null);
  const page = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'voices'],
    queryFn: async () => unwrap(await voicesPageAction(params)),
    initialData: initialPage,
  });
  const refetch = page.refetch;
  useAgentLive(useCallback(() => void refetch(), [refetch]));
  const { voices, agents } = page.data;

  const newVoice = (label: string) => (
    <Button onClick={() => setEditing({ kind: 'new' })}>
      <Plus aria-hidden="true" />
      {label}
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Voices"
        description="Shared reply styles. Agents that use a voice reply with it from their next turn, and each agent can still change single settings for itself."
        actions={canWrite ? newVoice('New voice') : undefined}
      />
      {voices.length === 0 ? (
        <EmptyState
          icon={AudioLines}
          headingLevel={2}
          title="No voices yet"
          description="A voice holds how agents reply: tone, length, language, spelling, words to use and avoid, and example replies. Every agent that picks it sounds the same."
          action={canWrite ? newVoice('Create a voice') : undefined}
        />
      ) : (
        <ul
          aria-label="Voices"
          className="grid grid-cols-1 gap-4 sm:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[repeat(3,minmax(0,1fr))]"
        >
          {voices.map((voice) => (
            <li key={voice.id} className="min-w-0">
              <VoiceCard
                voice={voice}
                base={base}
                canWrite={canWrite}
                onEdit={() => setEditing({ kind: 'edit', voice })}
                onDelete={() => setDeleting(voice)}
              />
            </li>
          ))}
        </ul>
      )}
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent onCloseAutoFocus={restoreEditFocus} size="wide">
          {editing ? (
            <VoiceEditor
              key={editing.kind === 'edit' ? editing.voice.id : 'new'}
              params={params}
              base={base}
              editing={editing}
              agents={agents}
              canWrite={canWrite}
              onDone={(saved, created) => {
                setEditing(null);
                toast.success(created ? 'Voice created' : 'Voice saved', {
                  description: created
                    ? 'Pick it on an agent’s Configuration tab.'
                    : saved.agents.length > 0
                      ? `${saved.agents.length} ${saved.agents.length === 1 ? 'agent replies' : 'agents reply'} with it from the next turn.`
                      : 'No agent uses it yet.',
                });
                void refetch();
              }}
              onStale={() => void refetch()}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      {canWrite ? (
        <DeleteVoiceDialog
          params={params}
          voice={deleting}
          onOpenChange={(open) => !open && setDeleting(null)}
          onDeleted={(name, switched) => {
            setDeleting(null);
            toast.success(`${name} deleted`, {
              description:
                switched > 0
                  ? `${switched} ${switched === 1 ? 'agent keeps' : 'agents keep'} how it sounded as custom settings.`
                  : 'Its settings stay in the audit ledger.',
            });
            void refetch();
          }}
        />
      ) : null}
    </>
  );
}

function VoiceCard({
  voice,
  base,
  canWrite,
  onEdit,
  onDelete,
}: {
  voice: VoiceView;
  base: string;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const titleId = useId();
  return (
    <Card aria-labelledby={titleId} className="h-full">
      <CardContent className="grid gap-2 pt-5">
        <h2 id={titleId} className="m-0 truncate font-semibold text-base">
          {voice.name}
        </h2>
        <p className="m-0 text-[13px] text-muted-foreground">{replyStyleSummary(voice.style)}</p>
        {voice.agents.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-foreground">No agent uses this voice.</p>
        ) : (
          <div className="grid gap-1 text-[13px]">
            <span className="font-medium">
              Used by {voice.agents.length} {voice.agents.length === 1 ? 'agent' : 'agents'}
            </span>
            <ul className="m-0 flex flex-wrap gap-x-2 gap-y-1 p-0" aria-label="Agents">
              {voice.agents.map((agent) => (
                <li key={agent.id} className="list-none">
                  <Link
                    href={`${base}/agents/${encodeURIComponent(agent.id)}?tab=config`}
                    className="underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {agent.name}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
      <CardFooter className="mt-auto gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onEdit}
          aria-label={`${canWrite ? 'Edit' : 'View'} ${voice.name}`}
        >
          <Pencil aria-hidden="true" />
          {canWrite ? 'Edit' : 'View'}
        </Button>
        {canWrite ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDelete}
            aria-label={`Delete ${voice.name}`}
          >
            <Trash2 aria-hidden="true" />
            Delete
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  );
}

const FIELD_ORDER = [
  'name',
  'signOff',
  'wordsToUse',
  'wordsToAvoid',
  'instructions',
  'examples',
] as const;

function VoiceEditor({
  params,
  base,
  editing,
  agents,
  canWrite,
  onDone,
  onStale,
}: {
  params: TenantParams;
  base: string;
  editing: NonNullable<Editing>;
  agents: VoicesPage['agents'];
  canWrite: boolean;
  onDone: (voice: VoiceView, created: boolean) => void;
  onStale: () => void;
}) {
  const ids = { form: useId(), name: useId(), agent: useId(), viewOnly: useId(), tryIt: useId() };
  // Trying the voice is optional, so it starts folded away (D-310).
  const [tryOpen, setTryOpen] = useState(false);
  const err = (key: string) => `${ids.form}-${key}-error`;
  const existing = editing.kind === 'edit' ? editing.voice : null;
  const [name, setName] = useState(existing?.name ?? '');
  const [style, setStyleState] = useState<ReplyStyle>(() =>
    existing ? { ...existing.style } : { ...DEFAULT_REPLY_STYLE },
  );
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState(false);
  const [agentId, setAgentId] = useState<string | null>(
    existing?.agents[0]?.id ?? agents[0]?.id ?? null,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const disabled = !canWrite || busy;

  const setStyle = (patch: Partial<ReplyStyle>) => {
    setStyleState((s) => ({ ...s, ...patch }));
    // A style change clears the style errors; a name error stays until the name changes.
    setErrors((e) => (e.name === undefined ? {} : { name: e.name }));
  };

  const focusFirst = (found: FormErrors) => {
    const first = FIELD_ORDER.find((key) => key in found);
    if (!first) return;
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
    });
  };

  function check(): FormErrors {
    const found: FormErrors = {};
    const trimmed = name.trim();
    if (trimmed.length < VOICE_LIMITS.nameMin) found.name = VOICE_COPY.nameShort;
    else if (trimmed.length > VOICE_LIMITS.nameMax) found.name = VOICE_COPY.nameLong;
    return found;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    const found = check();
    if (Object.keys(found).length > 0) {
      setErrors(found);
      focusFirst(found);
      return;
    }
    setBusy(true);
    const input = { name: name.trim(), style: tidyStyle(style) };
    const result = existing
      ? await updateVoiceAction(params, existing.id, {
          ...input,
          expectedUpdatedAt: existing.updatedAt,
        })
      : await createVoiceAction(params, input);
    setBusy(false);
    if (result.ok) {
      onDone(result.value, !existing);
      return;
    }
    const mapped: FormErrors = {};
    for (const [path, message] of Object.entries(result.fieldErrors ?? {})) {
      const [group, ...rest] = path.split('.');
      if (group === 'name') mapped.name ??= message;
      if (group === 'style') mapped[styleErrorKey(rest)] ??= message;
    }
    if (result.code === 'conflict' && result.error === VOICE_COPY.nameTaken) {
      mapped.name = result.error;
    }
    if (Object.keys(mapped).length > 0) {
      setErrors(mapped);
      focusFirst(mapped);
      return;
    }
    toast.error('Could not save the voice', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') onStale();
  }

  const used = existing?.agents.length ?? 0;

  return (
    <form
      ref={formRef}
      onSubmit={submit}
      noValidate
      className="grid gap-4"
      aria-describedby={canWrite ? undefined : ids.viewOnly}
    >
      <DialogHeader>
        <DialogTitle>{existing ? existing.name : 'New voice'}</DialogTitle>
        <DialogDescription>
          {existing
            ? used > 0
              ? `Used by ${used} ${used === 1 ? 'agent' : 'agents'}. They reply with your changes from their next turn, except for settings an agent changed for itself.`
              : 'No agent uses this voice yet. Pick it on an agent’s Configuration tab.'
            : 'A voice holds how agents reply. Only a name is needed: everything else starts with a sensible default you can change now or later.'}
        </DialogDescription>
      </DialogHeader>
      {canWrite ? null : (
        <p id={ids.viewOnly} className="text-[13px] text-muted-foreground">
          {VOICE_COPY.viewOnly}
        </p>
      )}
      <div className="grid gap-1.5 sm:max-w-sm">
        <Label htmlFor={ids.name}>
          Name <span className="font-normal text-muted-foreground">(required)</span>
        </Label>
        <Input
          id={ids.name}
          data-field="name"
          maxLength={VOICE_LIMITS.nameMax}
          placeholder="For example: Warm concierge"
          value={name}
          disabled={disabled}
          onChange={(e) => {
            setName(e.target.value);
            setErrors(({ name: _, ...rest }) => rest);
          }}
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? err('name') : undefined}
        />
        <FieldError id={err('name')} message={errors.name} />
      </div>
      <ReplyStyleFields
        style={style}
        errors={errors}
        errorId={err}
        disabled={disabled}
        onChange={setStyle}
        legend="How agents with this voice reply"
        collapseMore
        guidanceHint="Applies to every reply of every agent with this voice. An agent can change any of these for itself, and a flow's agent step for that step."
      />
      {canWrite ? (
        <div className="grid gap-3 border-t pt-4">
          <button
            type="button"
            className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-expanded={tryOpen}
            aria-controls={ids.tryIt}
            onClick={() => setTryOpen((open) => !open)}
          >
            <ChevronRight
              aria-hidden="true"
              className={`size-4 transition-transform ${tryOpen ? 'rotate-90' : ''}`}
            />
            Hear how it sounds
            <span className="font-normal text-muted-foreground">Optional</span>
          </button>
          <div id={ids.tryIt} className={tryOpen ? undefined : 'hidden'}>
            <HowThisSounds
              params={params}
              base={base}
              agentId={agentId}
              style={style}
              agentPicker={
                agents.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">
                    Create an agent to hear how this voice sounds.
                  </p>
                ) : (
                  <div className="grid gap-1.5 sm:max-w-sm">
                    <Label htmlFor={ids.agent}>Write it with</Label>
                    <Select value={agentId ?? undefined} onValueChange={setAgentId}>
                      <SelectTrigger id={ids.agent} className="w-full">
                        <SelectValue placeholder="Choose an agent" />
                      </SelectTrigger>
                      <SelectContent>
                        {agents.map((agent) => (
                          <SelectItem key={agent.id} value={agent.id}>
                            {agent.name} · {agent.model}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-[12.5px] text-muted-foreground">
                      Uses that agent’s model and system prompt, and counts towards its spend today.
                    </p>
                  </div>
                )
              }
            />
          </div>
        </div>
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={busy}>
            {canWrite ? 'Cancel' : 'Close'}
          </Button>
        </DialogClose>
        {canWrite ? (
          <Button type="submit" disabled={busy} aria-disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {existing ? 'Save voice' : 'Create voice'}
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  );
}

function DeleteVoiceDialog({
  params,
  voice,
  onOpenChange,
  onDeleted,
}: {
  params: TenantParams;
  voice: VoiceView | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: (name: string, switched: number) => void;
}) {
  const open = voice !== null;
  const restoreFocus = useReturnFocus(open);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const matches = voice !== null && typed.trim() === voice.name;

  useEffect(() => {
    if (!open) {
      setTyped('');
      setError(undefined);
    }
  }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !voice) return;
    if (!matches) {
      setError(VOICE_COPY.confirmName(voice.name));
      return;
    }
    setBusy(true);
    const result = await deleteVoiceAction(params, voice.id, { confirmName: typed.trim() });
    setBusy(false);
    if (result.ok) {
      onDeleted(result.value.name, result.value.agentsSwitched.length);
    } else {
      setError(result.error);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        {voice ? (
          <form onSubmit={submit} noValidate className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Delete {voice.name}?</DialogTitle>
              <DialogDescription>
                {voice.agents.length > 0
                  ? VOICE_COPY.deleteUsed(
                      voice.agents.length,
                      voice.agents.map((a) => a.name).join(', '),
                    )
                  : VOICE_COPY.deleteUnused}{' '}
                This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1.5">
              <Label htmlFor={inputId}>
                Type <span className="font-mono">{voice.name}</span> to confirm
              </Label>
              <Input
                id={inputId}
                autoComplete="off"
                value={typed}
                onChange={(e) => {
                  setTyped(e.target.value);
                  setError(undefined);
                }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : hintId}
              />
              <span id={hintId} className="sr-only">
                {VOICE_COPY.confirmName(voice.name)}
              </span>
              <FieldError id={errorId} message={error} />
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline" disabled={busy}>
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" variant="destructive" disabled={busy || !matches}>
                {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                Delete voice
              </Button>
            </DialogFooter>
          </form>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
