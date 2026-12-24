'use client';

// Settings > Billing and usage, Spend alerts (SPEC FR-47, FR-102, D-284): rules on a workspace or
// one agent that tell owners and admins (bell, and Teams channels that hear spend alerts) the first
// time spend today or this month reaches an amount, or an agent's spend today reaches a share of
// its daily budget. Owners and admins add, edit, pause and delete them; everyone else reads them.
// A bell notification opens this card with its rule highlighted (`?alert=spa_…`).

import type { SpendAlertScopes, SpendAlertsView, SpendAlertView } from '@weir/core';
import {
  formatPence,
  SPEND_COPY,
  type SpendAlertKind,
  spendAlertConditionText,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@weir/ui';
import {
  BellRing,
  CircleCheck,
  CircleSlash,
  Loader2,
  type LucideIcon,
  MoreHorizontal,
  PauseCircle,
  TriangleAlert,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  createSpendAlertAction,
  deleteSpendAlertAction,
  setSpendAlertPausedAction,
  updateSpendAlertAction,
} from '../../../../../actions/spend';
import {
  parsePercent,
  parsePounds,
  penceInput,
  poundsLabel,
} from '../../../../../lib/settings/spend';
import { FieldError } from '../../contracts/_components/field-error';

export interface SpendAlertsCardProps {
  params: { org: string; ws: string };
  view: SpendAlertsView;
  canManage: boolean;
  /** The rule a notification pointed at, highlighted once. */
  highlight: string | null;
  timeZone: string;
}

const KIND_OPTIONS: { value: SpendAlertKind; label: string; hint: string }[] = [
  { value: 'daily', label: 'Daily spend reaches an amount', hint: 'Checked against spend today.' },
  {
    value: 'monthly',
    label: 'Monthly spend reaches an amount',
    hint: 'Checked against spend this month.',
  },
  {
    value: 'budget_percent',
    label: 'Spend today reaches a share of the daily budget',
    hint: 'For one agent. Its budget pauses it at 100%.',
  },
];

function lastReached(iso: string, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(iso));
  }
}

/** Status is always an icon and a word (CLAUDE.md, UI in brief). */
function status(rule: SpendAlertView): {
  label: string;
  variant: 'secondary' | 'warning' | 'success';
  icon: LucideIcon;
} {
  if (rule.agentDeleted) return { label: 'Agent deleted', variant: 'secondary', icon: CircleSlash };
  if (rule.status === 'paused') return { label: 'Paused', variant: 'secondary', icon: PauseCircle };
  if (rule.progress?.reached) return { label: 'Reached', variant: 'warning', icon: TriangleAlert };
  return { label: 'Active', variant: 'success', icon: CircleCheck };
}

function progressText(rule: SpendAlertView): string | null {
  const p = rule.progress;
  if (!p) return null;
  const spent = poundsLabel(p.spentMicroPence);
  if (rule.kind === 'budget_percent') {
    return `${spent} today of a ${formatPence(p.limitPence)} daily budget`;
  }
  return `${spent} ${rule.kind === 'monthly' ? 'this month' : 'today'}`;
}

export function SpendAlertsCard({
  params,
  view,
  canManage,
  highlight,
  timeZone,
}: SpendAlertsCardProps) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<SpendAlertView | null>(null);
  const [deleting, setDeleting] = useState<SpendAlertView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const highlighted = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (highlight && highlighted.current) {
      highlighted.current.scrollIntoView({ block: 'center' });
      highlighted.current.focus({ preventScroll: true });
    }
  }, [highlight]);

  async function togglePause(rule: SpendAlertView) {
    setBusy(rule.id);
    const result = await setSpendAlertPausedAction(params, rule.id, rule.status === 'active');
    setBusy(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(rule.status === 'active' ? 'Spend alert paused' : 'Spend alert resumed');
    router.refresh();
  }

  return (
    <Card id="spend-alerts">
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>
            <h2>Spend alerts</h2>
          </CardTitle>
          <CardDescription>
            Owners and admins get a notification, and Teams channels that hear spend alerts get a
            card, the first time a rule is reached each day or month.
          </CardDescription>
        </div>
        {canManage ? (
          <Button size="sm" onClick={() => setAdding(true)} disabled={view.workspaces.length === 0}>
            Add spend alert
          </Button>
        ) : null}
      </CardHeader>
      <CardContent>
        {view.rules.length === 0 ? (
          <EmptyState
            icon={BellRing}
            title="No spend alerts"
            description={
              canManage
                ? 'Add one to hear when spend today or this month reaches an amount, or an agent nears its daily budget.'
                : 'Owners and admins can add alerts for spend today, this month or against an agent’s daily budget.'
            }
          />
        ) : (
          <ul className="grid gap-2">
            {view.rules.map((rule) => {
              const s = status(rule);
              const Icon = s.icon;
              const isHighlighted = rule.id === highlight;
              const progress = progressText(rule);
              return (
                <li
                  key={rule.id}
                  ref={isHighlighted ? highlighted : undefined}
                  tabIndex={isHighlighted ? -1 : undefined}
                  aria-current={isHighlighted ? 'true' : undefined}
                  className={cn(
                    'flex flex-wrap items-center gap-3 rounded-lg border p-3 outline-none',
                    isHighlighted && 'border-ring ring-2 ring-ring/40',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-sm">{rule.condition}</div>
                    <div className="text-muted-foreground text-xs">
                      {rule.agentName
                        ? `${rule.agentName} in ${rule.workspaceName}`
                        : `All agents in ${rule.workspaceName}`}
                      {progress ? ` · ${progress}` : ''}
                      {rule.lastFiredAt
                        ? ` · Last reached ${lastReached(rule.lastFiredAt, timeZone)}`
                        : ''}
                    </div>
                  </div>
                  <Badge variant={s.variant}>
                    <Icon aria-hidden="true" />
                    {s.label}
                  </Badge>
                  {canManage ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Actions for ${rule.condition}, ${rule.agentName ?? rule.workspaceName}`}
                          disabled={busy === rule.id}
                        >
                          {busy === rule.id ? (
                            <Loader2 aria-hidden="true" className="animate-spin" />
                          ) : (
                            <MoreHorizontal aria-hidden="true" />
                          )}
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setEditing(rule)}>Edit</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void togglePause(rule)}>
                          {rule.status === 'active' ? 'Pause' : 'Resume'}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-danger focus:text-danger"
                          onSelect={() => setDeleting(rule)}
                        >
                          Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
      {canManage ? (
        <>
          <RuleDialog
            key={adding ? 'add-open' : 'add'}
            open={adding}
            onOpenChange={setAdding}
            params={params}
            workspaces={view.workspaces}
            rule={null}
          />
          <RuleDialog
            key={editing?.id ?? 'edit'}
            open={editing !== null}
            onOpenChange={(open) => !open && setEditing(null)}
            params={params}
            workspaces={view.workspaces}
            rule={editing}
          />
          <DeleteDialog rule={deleting} onClose={() => setDeleting(null)} params={params} />
        </>
      ) : null}
    </Card>
  );
}

const WHOLE_WORKSPACE = 'whole';

function RuleDialog({
  open,
  onOpenChange,
  params,
  workspaces,
  rule,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: { org: string; ws: string };
  workspaces: SpendAlertScopes[];
  rule: SpendAlertView | null;
}) {
  const router = useRouter();
  const base = useId();
  const [workspaceId, setWorkspaceId] = useState(rule?.workspaceId ?? workspaces[0]?.id ?? '');
  const [agentId, setAgentId] = useState<string>(rule?.agentId ?? WHOLE_WORKSPACE);
  const [kind, setKind] = useState<SpendAlertKind>(rule?.kind ?? 'daily');
  const [amount, setAmount] = useState(penceInput(rule?.thresholdPence ?? null));
  const [percent, setPercent] = useState(rule?.percent ? String(rule.percent) : '80');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const workspace = workspaces.find((w) => w.id === workspaceId);
  const agent =
    agentId === WHOLE_WORKSPACE ? null : (workspace?.agents.find((a) => a.id === agentId) ?? null);
  const hasAgent = rule ? rule.agentId !== null : agent !== null;
  const isAmount = kind !== 'budget_percent';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const thresholdPence = isAmount ? parsePounds(amount) : null;
    const share = isAmount ? null : parsePercent(percent);
    const local: Record<string, string> = {};
    if (isAmount && thresholdPence === null) local.thresholdPence = SPEND_COPY.amount;
    if (!isAmount && share === null) local.percent = SPEND_COPY.percent;
    if (!isAmount && !hasAgent) local.agentId = SPEND_COPY.percentNeedsAgent;
    if (!rule && !workspaceId) local.workspaceId = SPEND_COPY.workspace;
    setErrors(local);
    if (Object.keys(local).length > 0) return;
    setBusy(true);
    const condition = { kind, thresholdPence, percent: share };
    const result = rule
      ? await updateSpendAlertAction(params, rule.id, condition)
      : await createSpendAlertAction(params, {
          workspaceId,
          agentId: agent?.id ?? null,
          ...condition,
        });
    setBusy(false);
    if (!result.ok) {
      setErrors(result.fieldErrors ?? {});
      if (!result.fieldErrors || Object.keys(result.fieldErrors).length === 0) {
        toast.error(result.error);
      }
      return;
    }
    toast.success(rule ? 'Spend alert saved' : 'Spend alert added', {
      description: spendAlertConditionText(condition),
    });
    onOpenChange(false);
    router.refresh();
  }

  const error = (key: string) => errors[key];
  const describedBy = (key: string) => (errors[key] ? `${base}-${key}-error` : undefined);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{rule ? 'Edit spend alert' : 'Add spend alert'}</DialogTitle>
            <DialogDescription>
              {rule
                ? `Watches ${rule.agentName ?? `all agents in ${rule.workspaceName}`}${rule.agentName ? ` in ${rule.workspaceName}` : ''}. To watch something else, add another alert.`
                : 'Choose what to watch and when to tell owners and admins.'}
            </DialogDescription>
          </DialogHeader>
          {rule ? null : (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor={`${base}-workspace`}>Workspace</Label>
                <Select
                  value={workspaceId}
                  onValueChange={(value) => {
                    setWorkspaceId(value);
                    setAgentId(WHOLE_WORKSPACE);
                    setErrors({});
                  }}
                >
                  <SelectTrigger
                    id={`${base}-workspace`}
                    className="w-full"
                    aria-invalid={error('workspaceId') ? true : undefined}
                    aria-describedby={describedBy('workspaceId')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.map((w) => (
                      <SelectItem key={w.id} value={w.id}>
                        {w.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError id={`${base}-workspaceId-error`} message={error('workspaceId')} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${base}-agent`}>Agent</Label>
                <Select
                  value={agentId}
                  onValueChange={(value) => {
                    setAgentId(value);
                    if (value === WHOLE_WORKSPACE && kind === 'budget_percent') setKind('daily');
                    setErrors({});
                  }}
                >
                  <SelectTrigger
                    id={`${base}-agent`}
                    className="w-full"
                    aria-invalid={error('agentId') ? true : undefined}
                    aria-describedby={describedBy('agentId')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={WHOLE_WORKSPACE}>All agents in the workspace</SelectItem>
                    {(workspace?.agents ?? []).map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError id={`${base}-agentId-error`} message={error('agentId')} />
              </div>
            </>
          )}
          <fieldset className="grid gap-2">
            <legend className="mb-2 font-medium text-sm">Tell us when</legend>
            <RadioGroup
              value={kind}
              onValueChange={(value) => {
                setKind(value as SpendAlertKind);
                setErrors({});
              }}
              className="grid gap-2"
            >
              {KIND_OPTIONS.map((option) => {
                const disabled = option.value === 'budget_percent' && !hasAgent;
                return (
                  <div
                    key={option.value}
                    className={cn(
                      'flex items-start gap-3 rounded-lg border p-3',
                      disabled && 'opacity-60',
                    )}
                  >
                    <RadioGroupItem
                      id={`${base}-${option.value}`}
                      value={option.value}
                      disabled={disabled}
                      className="mt-0.5"
                    />
                    <Label htmlFor={`${base}-${option.value}`} className="grid gap-0.5 font-normal">
                      <span className="font-medium">{option.label}</span>
                      <span className="text-muted-foreground text-sm">
                        {disabled ? 'Choose an agent to use its daily budget.' : option.hint}
                      </span>
                    </Label>
                  </div>
                );
              })}
            </RadioGroup>
          </fieldset>
          {isAmount ? (
            <div className="grid gap-1.5">
              <Label htmlFor={`${base}-amount`}>Amount in pounds</Label>
              <div className="relative">
                <span
                  aria-hidden="true"
                  className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 text-muted-foreground text-sm"
                >
                  £
                </span>
                <Input
                  id={`${base}-amount`}
                  inputMode="decimal"
                  autoComplete="off"
                  className="pl-7"
                  value={amount}
                  placeholder="50.00"
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setErrors({});
                  }}
                  aria-invalid={error('thresholdPence') ? true : undefined}
                  aria-describedby={describedBy('thresholdPence')}
                />
              </div>
              <FieldError id={`${base}-thresholdPence-error`} message={error('thresholdPence')} />
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor={`${base}-percent`}>Share of the daily budget (%)</Label>
              <Input
                id={`${base}-percent`}
                inputMode="numeric"
                autoComplete="off"
                value={percent}
                onChange={(e) => {
                  setPercent(e.target.value);
                  setErrors({});
                }}
                aria-invalid={error('percent') ? true : undefined}
                aria-describedby={
                  describedBy('percent') ?? (agent ? `${base}-percent-hint` : undefined)
                }
              />
              {agent && !error('percent') ? (
                <p id={`${base}-percent-hint`} className="text-muted-foreground text-xs">
                  {agent.name}’s daily budget is {formatPence(agent.dailyBudgetPence)}.
                </p>
              ) : null}
              <FieldError id={`${base}-percent-error`} message={error('percent')} />
            </div>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {rule ? 'Save' : 'Add alert'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  rule,
  onClose,
  params,
}: {
  rule: SpendAlertView | null;
  onClose: () => void;
  params: { org: string; ws: string };
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (!rule || busy) return;
    setBusy(true);
    const result = await deleteSpendAlertAction(params, rule.id);
    setBusy(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Spend alert deleted');
    onClose();
    router.refresh();
  }

  return (
    <Dialog open={rule !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete spend alert?</DialogTitle>
          <DialogDescription>
            {rule
              ? `Owners and admins will no longer be told when ${rule.condition.charAt(0).toLowerCase()}${rule.condition.slice(1)} for ${rule.agentName ?? rule.workspaceName}. Notifications it already sent stay in the bell.`
              : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="button" variant="destructive" onClick={() => void remove()} disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Delete alert
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
