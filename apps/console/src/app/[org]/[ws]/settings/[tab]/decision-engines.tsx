'use client';

// Settings > Model providers, "Decision engines" (D-307, D-309): below the model providers, a card
// per decision engine (today Jev, TypeSafe's decision model) with what it is, its status, its key
// hint, its model and its decision agents. "Set up Jev" takes the TypeSafe API key, which the
// service tests before it is sealed; an engine set up before keys were needed shows "Needs an API
// key" with "Add API key". "Rotate key" replaces the key after the same test; the model select
// offers the aliases and the versions the key can use. "Turn off" confirms, naming how many
// decision agents it pauses. Members without `providers:manage` see the status only; the services
// check again.

import {
  DECISION_ENGINE_COPY,
  DECISION_ENGINE_DEFAULT_MODELS,
  type DecisionEngineSummary,
  PROVIDER_KEY_LIMITS,
} from '@weir/schemas';
import {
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  toast,
} from '@weir/ui';
import { CircleX, Info, KeyRound, ListChecks, Loader2, Power } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useId, useRef, useState } from 'react';
import {
  listDecisionEngineModelsAction,
  rotateDecisionEngineKeyAction,
  setDecisionEngineModelAction,
  setUpDecisionEngineAction,
  turnOffDecisionEngineAction,
} from '../../../../../actions/providers';
import {
  engineModelOptions,
  turnedOffToast,
  turnOffConsequence,
} from '../../../../../lib/agents/decision-agents';
import { plural } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';
import { useReturnFocus } from '../../events/use-return-focus';

export function DecisionEnginesSection({
  params,
  initial,
  canManage,
  agentsHref,
}: {
  params: TenantParams;
  initial: DecisionEngineSummary[];
  canManage: boolean;
  /** The Agents page's Decision agents tab. */
  agentsHref: string;
}) {
  const [engines, setEngines] = useState(initial);
  const [turningOff, setTurningOff] = useState<DecisionEngineSummary | null>(null);
  const headingId = useId();

  const replace = (next: DecisionEngineSummary) =>
    setEngines((current) => current.map((e) => (e.engine === next.engine ? next : e)));

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <h2 id={headingId} className="font-heading font-semibold text-base">
        {DECISION_ENGINE_COPY.sectionTitle}
      </h2>
      <p className="mt-1 mb-4 text-[13.5px] text-muted-foreground">
        {DECISION_ENGINE_COPY.sectionBody}
      </p>
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Decision engines">
        {engines.map((engine) => (
          <li key={engine.engine} className="flex">
            <EngineCard
              params={params}
              engine={engine}
              canManage={canManage}
              agentsHref={agentsHref}
              onSetUp={replace}
              onTurnOff={() => setTurningOff(engine)}
            />
          </li>
        ))}
      </ul>
      {turningOff ? (
        <TurnOffDialog
          params={params}
          engine={turningOff}
          onClose={() => setTurningOff(null)}
          onDone={(paused) => {
            const id = turningOff.engine;
            setEngines((current) =>
              current.map((e) =>
                e.engine === id
                  ? {
                      ...e,
                      status: 'not_set_up',
                      enabledAt: null,
                      keyHint: null,
                      model: null,
                      activeAgents: Math.max(0, e.activeAgents - paused),
                    }
                  : e,
              ),
            );
            setTurningOff(null);
          }}
        />
      ) : null}
    </section>
  );
}

type KeyMode = 'set_up' | 'add' | 'rotate';

function EngineCard({
  params,
  engine: e,
  canManage,
  agentsHref,
  onSetUp,
  onTurnOff,
}: {
  params: TenantParams;
  engine: DecisionEngineSummary;
  canManage: boolean;
  agentsHref: string;
  onSetUp: (next: DecisionEngineSummary) => void;
  onTurnOff: () => void;
}) {
  const setUp = e.status === 'set_up';
  const needsKey = e.status === 'needs_key';
  const titleId = useId();
  const [keyMode, setKeyMode] = useState<KeyMode | null>(null);

  return (
    <Card className="w-full gap-4" aria-labelledby={titleId} data-decision-engine={e.engine}>
      <CardHeader className="flex flex-row flex-nowrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="flex size-9 flex-none items-center justify-center rounded-full bg-muted">
            <ListChecks aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <CardTitle id={titleId}>{e.label}</CardTitle>
            <CardDescription>{e.description}</CardDescription>
          </div>
        </div>
        <StatusBadge status={e.status} className="flex-none" />
      </CardHeader>
      <CardContent className="grid grow gap-3 text-[13px]">
        {setUp || needsKey ? (
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1.5">
            <dt className="text-muted-foreground">API key</dt>
            <dd className="font-mono text-[12.5px]">{e.keyHint ?? 'None'}</dd>
            <dt className="text-muted-foreground">Model</dt>
            <dd>
              {setUp && canManage ? (
                <ModelSelect params={params} engine={e} labelledBy={titleId} onSaved={onSetUp} />
              ) : (
                <span className="font-mono text-[12.5px]">
                  {e.model ?? DECISION_ENGINE_DEFAULT_MODELS[e.engine]}
                </span>
              )}
            </dd>
            <dt className="text-muted-foreground">Decision agents</dt>
            <dd>
              {e.agents === 0
                ? 'None yet'
                : `${plural(e.agents, 'decision agent')}, ${e.activeAgents} active`}
            </dd>
          </dl>
        ) : (
          <p className="text-muted-foreground">
            {e.agents === 0
              ? `Not set up. Set it up with your TypeSafe API key to create decision agents that use ${e.label}.`
              : `Not set up. Its ${plural(e.agents, 'decision agent')} stay paused until you set it up again.`}
          </p>
        )}
        {needsKey ? (
          <p className="flex items-start gap-1.5 text-warning">
            <KeyRound aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
            <span>
              Add your TypeSafe API key. Until then, rules that ask {e.label} questions are skipped.
            </span>
          </p>
        ) : null}
        {setUp ? (
          <p className="flex items-start gap-1.5 text-muted-foreground">
            <Info aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
            <span>{DECISION_ENGINE_COPY.grantHint}</span>
          </p>
        ) : null}
      </CardContent>
      {canManage || setUp ? (
        <CardFooter className="flex-wrap justify-end gap-2">
          {canManage && (setUp || needsKey) ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onTurnOff}
              aria-label={`Turn off ${e.label}`}
            >
              Turn off
            </Button>
          ) : null}
          {canManage && setUp ? (
            <Button variant="outline" size="sm" onClick={() => setKeyMode('rotate')}>
              Rotate key
            </Button>
          ) : null}
          {setUp || needsKey ? (
            <Button variant="outline" size="sm" asChild>
              <Link href={agentsHref}>Open decision agents</Link>
            </Button>
          ) : null}
          {canManage && needsKey ? (
            <Button size="sm" onClick={() => setKeyMode('add')}>
              Add API key
            </Button>
          ) : null}
          {canManage && e.status === 'not_set_up' ? (
            <Button size="sm" onClick={() => setKeyMode('set_up')}>
              Set up {e.label}
            </Button>
          ) : null}
        </CardFooter>
      ) : null}
      {keyMode ? (
        <KeyDialog
          params={params}
          engine={e}
          mode={keyMode}
          onClose={() => setKeyMode(null)}
          onSaved={(next) => {
            setKeyMode(null);
            onSetUp(next);
          }}
        />
      ) : null}
    </Card>
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

const KEY_DIALOG_TITLES: Record<KeyMode, (label: string) => string> = {
  set_up: (label) => `Set up ${label}`,
  add: (label) => `Add an API key for ${label}`,
  rotate: (label) => `Rotate key for ${label}`,
};

/** Set up, add a key or rotate: the key is tested with TypeSafe before it is saved (D-309). */
function KeyDialog({
  params,
  engine: e,
  mode,
  onClose,
  onSaved,
}: {
  params: TenantParams;
  engine: DecisionEngineSummary;
  mode: KeyMode;
  onClose: () => void;
  onSaved: (next: DecisionEngineSummary) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ apiKey?: string; form?: string }>({});
  const keyRef = useRef<HTMLInputElement>(null);
  const restoreFocus = useReturnFocus(true);
  const ids = { key: useId(), keyErr: useId(), form: useId() };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const apiKey = String(new FormData(event.currentTarget).get('apiKey') ?? '').trim();
    if (apiKey.length < PROVIDER_KEY_LIMITS.min) {
      setErrors({ apiKey: 'Paste the whole API key.' });
      keyRef.current?.focus();
      return;
    }
    setErrors({});
    setBusy(true);
    const result =
      mode === 'rotate'
        ? await rotateDecisionEngineKeyAction(params, { engine: e.engine, apiKey })
        : await setUpDecisionEngineAction(params, { engine: e.engine, apiKey });
    setBusy(false);
    if (result.ok) {
      toast.success(
        mode === 'rotate'
          ? `${e.label} key rotated`
          : mode === 'add'
            ? `${e.label} API key added`
            : `${e.label} set up`,
        {
          description:
            mode === 'rotate'
              ? 'Decision agents and flows use the new key from their next question.'
              : 'Decision agents now show on the Agents page, and agents can be granted Ask Jev.',
        },
      );
      onSaved(result.value);
      return;
    }
    const apiKeyError =
      result.fields?.apiKey ?? (result.code === 'provider' ? result.error : undefined);
    setErrors(apiKeyError ? { apiKey: apiKeyError } : { form: result.error });
    keyRef.current?.focus();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>{KEY_DIALOG_TITLES[mode](e.label)}</DialogTitle>
          <DialogDescription>
            Paste your TypeSafe API key. Weir checks it with TypeSafe before saving it, encrypts it
            with your tenant key and never shows it again. Jev is billed per input token on this
            key.
          </DialogDescription>
        </DialogHeader>
        <form id={ids.form} className="grid gap-4" onSubmit={(ev) => void submit(ev)} noValidate>
          <div className="grid gap-1.5">
            <Label htmlFor={ids.key}>API key</Label>
            <Input
              ref={keyRef}
              id={ids.key}
              name="apiKey"
              type="password"
              autoComplete="off"
              spellCheck={false}
              required
              aria-invalid={errors.apiKey ? true : undefined}
              aria-describedby={errors.apiKey ? ids.keyErr : undefined}
            />
            <FieldError id={ids.keyErr} message={errors.apiKey} />
          </div>
          <FieldError id={`${ids.form}-error`} message={errors.form} />
        </form>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" form={ids.form} disabled={busy} aria-disabled={busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {mode === 'rotate' ? 'Test and rotate' : 'Test and save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The model Jev answers with; the versions the key can use load when the list opens (D-309). */
function ModelSelect({
  params,
  engine: e,
  labelledBy,
  onSaved,
}: {
  params: TenantParams;
  engine: DecisionEngineSummary;
  labelledBy: string;
  onSaved: (next: DecisionEngineSummary) => void;
}) {
  const current = e.model ?? DECISION_ENGINE_DEFAULT_MODELS[e.engine];
  const [offered, setOffered] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);

  async function load() {
    if (loaded) return;
    setLoaded(true);
    const result = await listDecisionEngineModelsAction(params, e.engine);
    if (result.ok) setOffered(result.value.models.map((m) => m.name));
    else toast.error(`Could not list ${e.label} models`, { description: result.error });
  }

  async function change(model: string) {
    if (model === current) return;
    setBusy(true);
    const result = await setDecisionEngineModelAction(params, { engine: e.engine, model });
    setBusy(false);
    if (result.ok) {
      onSaved(result.value);
      toast.success(`${e.label} model changed`, {
        description: `${e.label} now answers with ${model}.`,
      });
    } else {
      toast.error(`Could not change the ${e.label} model`, { description: result.error });
    }
  }

  return (
    <Select
      value={current}
      onValueChange={(next) => void change(next)}
      onOpenChange={(open) => (open ? void load() : undefined)}
      disabled={busy}
    >
      <SelectTrigger
        size="sm"
        className="h-8 w-full max-w-56 font-mono text-[12.5px]"
        aria-label={`Model for ${e.label}`}
        aria-describedby={labelledBy}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {engineModelOptions(current, offered).map((model) => (
          <SelectItem key={model} value={model} className="font-mono text-[12.5px]">
            {model}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function TurnOffDialog({
  params,
  engine: e,
  onClose,
  onDone,
}: {
  params: TenantParams;
  engine: DecisionEngineSummary;
  onClose: () => void;
  onDone: (paused: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(true);

  async function confirm() {
    setBusy(true);
    const result = await turnOffDecisionEngineAction(params, e.engine);
    setBusy(false);
    if (result.ok) {
      const paused = result.value.agentsPaused.length;
      toast.success(`${e.label} turned off`, { description: turnedOffToast(paused) });
      onDone(paused);
    } else {
      toast.error(`Could not turn off ${e.label}`, { description: result.error });
      onClose();
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>Turn off {e.label}?</DialogTitle>
          <DialogDescription>{turnOffConsequence(e.engine, e.activeAgents)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void confirm()}
            disabled={busy}
            aria-disabled={busy}
          >
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Power aria-hidden="true" />
            )}
            Turn off {e.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
