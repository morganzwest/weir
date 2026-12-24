'use client';

// Settings > Integrations (D-338), Microsoft Teams card (D-219): channels that hear a chosen set of
// notices through a Teams Workflows webhook. Add (name, webhook URL, notices), Send test card,
// Edit (name, notices, replace the URL), Pause and Resume, and Remove. Approvals are still decided
// in the Weir inbox (SPEC §11); cards only link to it. The URL is a secret: it is sealed by the
// vault and only its host comes back.

import {
  INTEGRATION_COPY,
  parseTeamsWebhookUrl,
  TEAMS_DEFAULT_KINDS,
  TEAMS_NOTICE_KINDS,
  TEAMS_NOTICE_LABELS,
  type TeamsNoticeKind,
  type TeamsTargetView,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  StatusBadge,
  Switch,
  toast,
} from '@weir/ui';
import {
  BellRing,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Send,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import {
  createTeamsTargetAction,
  deleteTeamsTargetAction,
  sendTeamsTestCardAction,
  updateTeamsTargetAction,
} from '../../../../../actions/integrations';
import { Ago } from '../../../../../components/ago';
import {
  BrowseList,
  BrowseRow,
  useBrowse,
  useBrowseEntries,
} from '../../../../../components/browse/browse';
import {
  type OverflowAction,
  OverflowActions,
} from '../../../../../components/overflow/overflow-actions';
import { teamsEntry } from '../../../../../lib/developers/browse-entries';
import {
  INTEGRATIONS_COPY,
  noticeLabels,
  splitErrors,
  teamsChanges,
  teamsStatusBadge,
  toggleKind,
} from '../../../../../lib/developers/integrations';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import {
  FieldError,
  type FieldErrors,
  FormAlert,
  focusFirstInvalid,
  TextField,
  withoutError,
} from './integration-form';

const COPY = INTEGRATIONS_COPY.teams;
const RULES = INTEGRATION_COPY;
const FIELDS = ['name', 'url', 'kinds'] as const;

type Pending = { kind: 'pause' | 'remove'; target: TeamsTargetView } | null;
type Editing = { mode: 'add' } | { mode: 'edit'; target: TeamsTargetView } | null;

export function TeamsCard({
  params,
  initial,
  timeZone,
  renderedAt,
}: {
  params: TenantParams;
  initial: TeamsTargetView[];
  timeZone: string;
  renderedAt: number;
}) {
  const ids = useId();
  const [targets, setTargets] = useState(initial);
  const [now, setNow] = useState(renderedAt);
  const [editing, setEditing] = useState<Editing>(null);
  const [editCount, setEditCount] = useState(0);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState<string | null>(null);

  /** Puts a changed channel in its place (new ones last, as the server orders them). */
  const replace = (next: TeamsTargetView) => {
    setTargets((list) =>
      list.some((t) => t.id === next.id)
        ? list.map((t) => (t.id === next.id ? next : t))
        : [...list, next],
    );
    setNow(Date.now());
  };

  const open = (next: NonNullable<Editing>) => {
    setEditCount((n) => n + 1);
    setEditing(next);
  };

  async function test(target: TeamsTargetView) {
    setBusy(`test:${target.id}`);
    const result = await sendTeamsTestCardAction(params, target.id);
    setBusy(null);
    if (!result.ok) {
      toast.error('Test card not sent', { description: result.error });
      return;
    }
    replace(result.value);
    toast.success(COPY.testSent, { description: COPY.testSentDescription });
  }

  async function setStatus(target: TeamsTargetView, status: 'active' | 'paused') {
    setBusy(`status:${target.id}`);
    const result = await updateTeamsTargetAction(params, target.id, { status });
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error(status === 'paused' ? 'Could not pause it' : 'Could not resume it', {
        description: result.error,
      });
      return;
    }
    replace(result.value);
    toast.success(`${target.name} ${status === 'paused' ? 'paused' : 'resumed'}`, {
      description: 'Recorded on the ledger.',
    });
  }

  async function remove(target: TeamsTargetView) {
    setBusy(`delete:${target.id}`);
    const result = await deleteTeamsTargetAction(params, target.id);
    setBusy(null);
    setPending(null);
    if (!result.ok) {
      toast.error('Could not remove it', { description: result.error });
      return;
    }
    setTargets((list) => list.filter((t) => t.id !== target.id));
    toast.success(`${target.name} removed`, { description: 'Recorded on the ledger.' });
  }

  useBrowseEntries('teams', targets.map(teamsEntry));
  const { sourceShown } = useBrowse();
  if (!sourceShown('teams')) return null;

  return (
    <Card role="region" aria-labelledby={`${ids}-title`}>
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2 id={`${ids}-title`}>{COPY.title}</h2>
          </CardTitle>
          <CardDescription>{COPY.description}</CardDescription>
        </div>
        <CardAction>
          <Button type="button" size="sm" onClick={() => open({ mode: 'add' })}>
            <Plus aria-hidden="true" />
            {COPY.add}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="grid gap-4">
        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>{COPY.warning}</AlertDescription>
        </Alert>
        {targets.length === 0 ? (
          <EmptyState
            icon={BellRing}
            headingLevel={3}
            title={COPY.empty.title}
            description={COPY.empty.description}
          />
        ) : (
          <BrowseList items={targets} idOf={(target) => target.id}>
            {(target) => {
              const badge = teamsStatusBadge(target.status);
              const disabled = busy !== null;
              return (
                <BrowseRow
                  key={target.id}
                  id={target.id}
                  data-teams-target-id={target.id}
                  headingId={`${ids}-${target.id}`}
                  title={target.name}
                  badge={<StatusBadge status={badge.status} label={badge.label} />}
                  summary={
                    <>
                      <span className="font-mono">{target.urlHost}</span> ·{' '}
                      {target.lastDeliveredAt ? (
                        <Ago
                          iso={target.lastDeliveredAt}
                          now={now}
                          timeZone={timeZone}
                          prefix="Last delivered "
                        />
                      ) : (
                        'Nothing delivered yet'
                      )}
                    </>
                  }
                  actions={
                    <OverflowActions
                      label={`More actions for ${target.name}`}
                      actions={
                        [
                          {
                            key: 'test',
                            label: 'Send test card',
                            icon: Send,
                            disabled,
                            busy: busy === `test:${target.id}`,
                            onSelect: () => void test(target),
                            ariaLabel: `Send a test card to ${target.name}`,
                          },
                          {
                            key: 'edit',
                            label: 'Edit',
                            icon: Pencil,
                            disabled,
                            onSelect: () => open({ mode: 'edit', target }),
                            ariaLabel: `Edit ${target.name}`,
                          },
                          target.status === 'active'
                            ? {
                                key: 'pause',
                                label: 'Pause',
                                icon: Pause,
                                disabled,
                                onSelect: () => setPending({ kind: 'pause', target }),
                                ariaLabel: `Pause ${target.name}`,
                              }
                            : {
                                key: 'resume',
                                label: 'Resume',
                                icon: Play,
                                disabled,
                                busy: busy === `status:${target.id}`,
                                onSelect: () => void setStatus(target, 'active'),
                                ariaLabel: `Resume ${target.name}`,
                              },
                          {
                            key: 'remove',
                            label: 'Remove',
                            icon: Trash2,
                            tone: 'destructive',
                            disabled,
                            onSelect: () => setPending({ kind: 'remove', target }),
                            ariaLabel: `Remove ${target.name}`,
                          },
                        ] satisfies OverflowAction[]
                      }
                    />
                  }
                >
                  <ul aria-label={`Notices ${target.name} hears`} className="flex flex-wrap gap-1">
                    {noticeLabels(target.kinds).map((label) => (
                      <li key={label}>
                        <Badge variant="outline">{label}</Badge>
                      </li>
                    ))}
                  </ul>
                </BrowseRow>
              );
            }}
          </BrowseList>
        )}
      </CardContent>

      {editing ? (
        <TeamsTargetDialog
          key={`${editing.mode === 'edit' ? editing.target.id : 'add'}:${editCount}`}
          target={editing.mode === 'edit' ? editing.target : null}
          onClose={() => setEditing(null)}
          params={params}
          onSaved={(target) => {
            replace(target);
            setEditing(null);
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pending?.kind === 'pause'}
        onOpenChange={(next) => !next && setPending(null)}
        busy={busy !== null}
        title={`Pause ${pending?.target.name ?? ''}?`}
        description={COPY.pauseDescription}
        confirm="Pause"
        onConfirm={() => pending && void setStatus(pending.target, 'paused')}
      />
      <ConfirmDialog
        open={pending?.kind === 'remove'}
        onOpenChange={(next) => !next && setPending(null)}
        busy={busy !== null}
        title={`Remove ${pending?.target.name ?? ''}?`}
        description={COPY.removeDescription}
        confirm="Remove channel"
        destructive
        onConfirm={() => pending && void remove(pending.target)}
      />
    </Card>
  );
}

/** Add a channel (`target` null) or edit one: name, notices and, when replacing it, the URL. */
function TeamsTargetDialog({
  target,
  onClose,
  params,
  onSaved,
}: {
  target: TeamsTargetView | null;
  onClose: () => void;
  params: TenantParams;
  onSaved: (target: TeamsTargetView) => void;
}) {
  const id = useId();
  const formId = `${id}-teams`;
  const adding = target === null;
  const [name, setName] = useState(target?.name ?? '');
  const [url, setUrl] = useState('');
  const [replacing, setReplacing] = useState(adding);
  const [kinds, setKinds] = useState<TeamsNoticeKind[]>(
    target ? [...target.kinds] : [...TEAMS_DEFAULT_KINDS],
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clear = (field: string) => setErrors((current) => withoutError(current, field));
  const kindsId = `${formId}-kinds`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const local: FieldErrors = {};
    if (name.trim().length < 3) local.name = RULES.nameShort;
    if (replacing && parseTeamsWebhookUrl(url) === null) local.url = RULES.teams.url;
    if (kinds.length === 0) local.kinds = RULES.teams.kinds;
    setErrors(local);
    if (Object.keys(local).length > 0) {
      focusFirstInvalid(formId);
      return;
    }
    let result: Awaited<ReturnType<typeof createTeamsTargetAction>>;
    if (target === null) {
      setBusy(true);
      result = await createTeamsTargetAction(params, { name: name.trim(), url: url.trim(), kinds });
    } else {
      const changes = teamsChanges(target, { name, kinds, ...(replacing ? { url } : {}) });
      if (Object.keys(changes).length === 0) {
        toast('No changes to save');
        onClose();
        return;
      }
      setBusy(true);
      result = await updateTeamsTargetAction(params, target.id, changes);
    }
    setBusy(false);
    if (!result.ok) {
      const split = splitErrors(result, FIELDS);
      setErrors(split.fields);
      setFormError(split.form);
      focusFirstInvalid(formId);
      return;
    }
    onSaved(result.value);
    if (adding) {
      toast.success('Teams channel added', {
        description: 'Send a test card to check it reaches the channel.',
      });
    } else {
      toast.success('Teams channel updated', { description: 'Recorded on the ledger.' });
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{adding ? 'Add Teams channel' : `Edit ${target.name}`}</DialogTitle>
          <DialogDescription>
            {adding
              ? 'Weir posts a card to the channel for each notice you choose.'
              : 'Rename the channel, change its notices or paste a new webhook URL.'}
          </DialogDescription>
        </DialogHeader>
        <form
          id={formId}
          className="grid gap-4"
          onSubmit={(event) => void submit(event)}
          noValidate
        >
          <TextField
            formId={formId}
            name="name"
            label="Name"
            placeholder="Approvers"
            autoFocus={adding}
            value={name}
            error={errors.name}
            onChange={(value) => {
              setName(value);
              clear('name');
            }}
          />
          {adding ? null : (
            <div className="grid gap-2">
              <p className="text-[13px]">
                Webhook on <span className="break-all font-mono">{target.urlHost}</span>
              </p>
              <div className="flex items-center gap-2">
                <Switch
                  id={`${formId}-replace`}
                  checked={replacing}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    setReplacing(checked);
                    if (!checked) {
                      setUrl('');
                      clear('url');
                    }
                  }}
                />
                <Label htmlFor={`${formId}-replace`}>Replace webhook URL</Label>
              </div>
            </div>
          )}
          {replacing ? (
            <>
              <ol className="grid list-decimal gap-1 pl-5 text-[13px] text-muted-foreground">
                {COPY.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
              <TextField
                formId={formId}
                name="url"
                label="Webhook URL"
                type="url"
                mono
                autoFocus={!adding}
                placeholder="https://…logic.azure.com/…"
                hint={COPY.urlHint}
                value={url}
                error={errors.url}
                onChange={(value) => {
                  setUrl(value);
                  clear('url');
                }}
              />
            </>
          ) : null}
          <fieldset
            className="grid gap-2"
            aria-describedby={errors.kinds ? `${kindsId}-error` : undefined}
          >
            <legend className="mb-1 font-medium text-sm">Notices</legend>
            {TEAMS_NOTICE_KINDS.map((kind) => {
              const checkboxId = `${kindsId}-${kind}`;
              return (
                <div key={kind} className="flex items-center gap-2">
                  <Checkbox
                    id={checkboxId}
                    checked={kinds.includes(kind)}
                    disabled={busy}
                    aria-invalid={errors.kinds ? true : undefined}
                    onCheckedChange={(checked) => {
                      setKinds((current) => toggleKind(current, kind, checked === true));
                      clear('kinds');
                    }}
                  />
                  <Label htmlFor={checkboxId} className="font-normal">
                    {TEAMS_NOTICE_LABELS[kind]}
                  </Label>
                </div>
              );
            })}
            <FieldError id={`${kindsId}-error`} message={errors.kinds} />
          </fieldset>
          <FormAlert message={formError} />
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form={formId} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {adding ? 'Add channel' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
