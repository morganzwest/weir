'use client';

// D-356: the guided HubSpot set-up, a dialog of 85% of the viewport each way. Five steps (Connect,
// Inboxes, Replies and hand-off, Check, Review), a step list on the left and "What Weir will do"
// on the right, so the person always sees which inboxes will be read before anything is saved.
// New connections ("new") are created on the last step; a "Connect with HubSpot" install comes
// back reading no inbox and opens here to finish ("finish"), saved on the last step as an update.
// Nothing is read until then, and choosing no inbox never means every inbox.

import {
  HUBSPOT_SCOPES,
  type HubspotConnectionView,
  type HubspotTokenInspection,
  INTEGRATION_COPY,
  type UpdateHubspotConnectionInput,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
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
import { Check, CircleCheck, CircleMinus, Link2, Loader2, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  createHubspotConnectionAction,
  hubspotConnectionOptionsAction,
  inspectHubspotTokenAction,
  startHubspotInstallAction,
  updateHubspotConnectionAction,
} from '../../../../../actions/integrations';
import {
  HUBSPOT_SETUP_COPY,
  HUBSPOT_SETUP_STEPS,
  type HubspotSetupState,
  hubspotSetupBlocker,
  hubspotSetupReach,
  inboxCoverage,
  readsHeadline,
  setupScope,
  setupSentence,
} from '../../../../../lib/developers/hubspot-setup';
import { INTEGRATIONS_COPY, splitErrors } from '../../../../../lib/developers/integrations';
import type { TenantParams } from '../../../../../server/tenant-context';
import { AccountLine, InboxScopeField, ReplyAsField } from './hubspot-fields';
import { type FieldErrors, FormAlert, SwitchField, TextField } from './integration-form';

const S = HUBSPOT_SETUP_COPY;
const COPY = INTEGRATIONS_COPY.hubspot;
const RULES = INTEGRATION_COPY;

export type HubspotSetupTarget =
  | { mode: 'new' }
  | { mode: 'finish'; connection: HubspotConnectionView };

/** Which step a field the server refused lives on. */
const STEP_OF_FIELD: Record<string, number> = { token: 0, inboxIds: 1, name: 2, replyAs: 2 };

export function HubspotSetupDialog({
  open,
  onOpenChange,
  params,
  target,
  oauthAvailable,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  target: HubspotSetupTarget;
  /** D-242: the HubSpot app is set up on this Weir, so "Connect with HubSpot" is offered. */
  oauthAvailable: boolean;
  onDone: (connection: HubspotConnectionView) => void;
}) {
  const uid = useId();
  const formId = `${uid}-setup`;
  const finishing = target.mode === 'finish' ? target.connection : null;
  const [step, setStep] = useState(finishing ? 1 : 0);
  const [method, setMethod] = useState<'oauth' | 'token'>(oauthAvailable ? 'oauth' : 'token');
  const [token, setToken] = useState('');
  const [inspection, setInspection] = useState<HubspotTokenInspection | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState(finishing?.name ?? 'HubSpot');
  const [replyAs, setReplyAs] = useState(finishing?.replyAs ?? '');
  const [inboxIds, setInboxIds] = useState<string[]>(finishing?.inboxIds ?? []);
  const [allInboxes, setAllInboxes] = useState(finishing?.allInboxes ?? false);
  const [allConfirm, setAllConfirm] = useState('');
  // An install raises no ticket events until set-up is finished; the set-up offers them on.
  const [tickets, setTickets] = useState(true);
  const [handoff, setHandoff] = useState(finishing?.handoff ?? true);
  const [checkInbox, setCheckInbox] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'install' | 'save' | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Finishing an install: its users and inboxes are read live from HubSpot.
  useEffect(() => {
    if (!finishing) return;
    let cancelled = false;
    void hubspotConnectionOptionsAction(params, finishing.id).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setLoadError(result.error);
        return;
      }
      setInspection(result.value);
      const users = result.value.users;
      if (!users.some((user) => user.actorId === finishing.replyAs)) {
        setReplyAs(users.length === 1 && users[0] ? users[0].actorId : '');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [params, finishing]);

  /** Moves to a step and announces it by moving focus to its heading. */
  const goTo = (index: number) => {
    setStep(index);
    requestAnimationFrame(() => headingRef.current?.focus());
  };

  const state: HubspotSetupState = {
    connected: finishing !== null || inspection !== null,
    inboxIds,
    allInboxes,
    allConfirm,
    allAlreadyOn: finishing?.allInboxes ?? false,
    name,
    replyAs,
  };
  const current = HUBSPOT_SETUP_STEPS[step] ?? HUBSPOT_SETUP_STEPS[0];
  const blocker = hubspotSetupBlocker(current.key, state);
  const reach = hubspotSetupReach(state);
  const last = step === HUBSPOT_SETUP_STEPS.length - 1;
  const scope = setupScope(state);
  const inboxes = inspection?.inboxes ?? [];
  const coverage = inboxCoverage(inboxes, scope);
  const sentence = setupSentence(inboxes, scope);
  const headingId = `${uid}-heading`;

  async function checkToken() {
    setFormError(null);
    if (token.trim() === '') {
      setErrors({ token: RULES.hubspot.token });
      return;
    }
    setBusy('check');
    const result = await inspectHubspotTokenAction(params, { token: token.trim() });
    setBusy(null);
    if (!result.ok) {
      const split = splitErrors(result, ['token']);
      setErrors(split.fields);
      setFormError(split.form);
      return;
    }
    setErrors({});
    setInspection(result.value);
    const [only] = result.value.users;
    setReplyAs(result.value.users.length === 1 && only ? only.actorId : '');
    setInboxIds([]);
  }

  async function install() {
    setBusy('install');
    const result = await startHubspotInstallAction(params);
    if (!result.ok) {
      setBusy(null);
      setFormError(result.error);
      return;
    }
    window.location.assign(result.value.url);
  }

  async function save() {
    setFormError(null);
    setBusy('save');
    const inboxes = allInboxes ? { allInboxes: true } : { allInboxes: false, inboxIds };
    const result = finishing
      ? await updateHubspotConnectionAction(params, finishing.id, {
          ...(name.trim() !== finishing.name ? { name: name.trim() } : {}),
          replyAs,
          ...inboxes,
          tickets,
          handoff,
        } satisfies UpdateHubspotConnectionInput)
      : await createHubspotConnectionAction(params, {
          name: name.trim(),
          token: token.trim(),
          replyAs,
          inboxIds: allInboxes ? [] : inboxIds,
          allInboxes,
          tickets,
          handoff,
        });
    setBusy(null);
    if (!result.ok) {
      const split = splitErrors(result, ['token', 'name', 'replyAs', 'inboxIds']);
      setErrors(split.fields);
      setFormError(split.form);
      const back = Object.keys(split.fields)
        .map((field) => STEP_OF_FIELD[field])
        .filter((n): n is number => n !== undefined);
      if (back.length > 0) {
        if (split.fields.token) setInspection(null);
        goTo(Math.min(...back));
      }
      return;
    }
    onDone(result.value);
    toast.success(finishing ? `${result.value.name} is set up` : `${result.value.name} connected`, {
      description: 'Weir reads new messages from now on. Recorded on the ledger.',
    });
  }

  function next() {
    if (blocker) return;
    setFormError(null);
    if (last) {
      void save();
      return;
    }
    goTo(step + 1);
  }

  const stepTitle = `Step ${step + 1} of ${HUBSPOT_SETUP_STEPS.length}: ${current.title}`;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => busy === null && onOpenChange(nextOpen)}>
      <DialogContent size="guided" aria-describedby={`${uid}-progress`}>
        <header className="flex items-center gap-3 border-b px-6 py-4 pr-14">
          <div className="min-w-0">
            <DialogTitle className="font-heading text-lg">
              {finishing ? S.finishTitle : S.title}
            </DialogTitle>
            <DialogDescription id={`${uid}-progress`} className="text-[13px]">
              {stepTitle}
            </DialogDescription>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <nav
            aria-label="Set-up steps"
            className="hidden w-56 flex-none flex-col gap-1 border-r bg-muted/40 p-3 lg:flex"
          >
            <ol className="grid gap-1">
              {HUBSPOT_SETUP_STEPS.map((s, index) => {
                const done = index < step;
                const here = index === step;
                const locked = index > reach || (finishing !== null && index === 0);
                return (
                  <li key={s.key}>
                    <button
                      type="button"
                      disabled={locked || busy !== null}
                      aria-current={here ? 'step' : undefined}
                      onClick={() => goTo(index)}
                      className={cn(
                        'flex min-h-11 w-full items-center gap-3 rounded-[10px] border border-transparent px-3 text-left font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed',
                        here && 'border-border bg-background',
                        locked && !here && 'text-muted-foreground',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex size-6 flex-none items-center justify-center rounded-full font-semibold text-xs',
                          done
                            ? 'bg-primary text-primary-foreground'
                            : here
                              ? 'bg-foreground text-background'
                              : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {done ? <Check className="size-3.5" /> : index + 1}
                      </span>
                      {s.title}
                      {done ? <span className="sr-only"> (done)</span> : null}
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>

          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-6">
            <form
              id={formId}
              noValidate
              aria-labelledby={headingId}
              className="grid max-w-2xl gap-5"
              onSubmit={(event) => {
                event.preventDefault();
                next();
              }}
            >
              <div className="grid gap-1.5">
                <h3
                  id={headingId}
                  ref={headingRef}
                  tabIndex={-1}
                  className="font-heading font-semibold text-xl outline-none"
                >
                  {current.key === 'connect'
                    ? S.connect.heading
                    : current.key === 'inboxes'
                      ? S.inboxes.heading
                      : current.key === 'replies'
                        ? S.replies.heading
                        : current.key === 'check'
                          ? S.check.heading
                          : S.review.heading}
                </h3>
                <p className="text-muted-foreground text-sm">
                  {current.key === 'connect'
                    ? S.connect.intro
                    : current.key === 'inboxes'
                      ? S.inboxes.intro
                      : current.key === 'replies'
                        ? S.replies.intro
                        : current.key === 'check'
                          ? S.check.intro
                          : sentence}
                </p>
              </div>

              {loadError && current.key !== 'connect' ? (
                <Alert variant="warning">
                  <TriangleAlert aria-hidden="true" />
                  <AlertDescription>
                    {COPY.optionsFailed} {loadError}
                  </AlertDescription>
                </Alert>
              ) : null}
              {finishing && inspection === null && loadError === null ? (
                <p
                  role="status"
                  className="flex items-center gap-2 text-[13px] text-muted-foreground"
                >
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Reading users and inboxes from HubSpot…
                </p>
              ) : null}

              {current.key === 'connect' ? (
                <ConnectStep
                  formId={formId}
                  oauthAvailable={oauthAvailable}
                  method={method}
                  onMethod={(m) => {
                    setMethod(m);
                    setFormError(null);
                  }}
                  token={token}
                  onToken={(value) => {
                    setToken(value);
                    setErrors({});
                    setInspection(null);
                  }}
                  tokenError={errors.token}
                  inspection={inspection}
                  busy={busy}
                  onCheck={() => void checkToken()}
                  onInstall={() => void install()}
                />
              ) : null}

              {current.key === 'inboxes' && inspection ? (
                <InboxScopeField
                  formId={formId}
                  hideLegend
                  inboxes={inspection.inboxes}
                  value={inboxIds}
                  all={allInboxes}
                  allConfirm={allConfirm}
                  allAlreadyOn={finishing?.allInboxes ?? false}
                  error={errors.inboxIds}
                  disabled={busy !== null}
                  onChange={(value) => {
                    setInboxIds(value);
                    setErrors({});
                  }}
                  onAll={(on) => {
                    setAllInboxes(on);
                    setAllConfirm('');
                    setErrors({});
                  }}
                  onConfirm={setAllConfirm}
                />
              ) : null}

              {current.key === 'replies' && inspection ? (
                <div className="grid gap-4">
                  <TextField
                    formId={formId}
                    name="name"
                    label="Name"
                    hint="How this account is named in Weir."
                    value={name}
                    error={errors.name}
                    onChange={(value) => {
                      setName(value);
                      setErrors({});
                    }}
                  />
                  <ReplyAsField
                    formId={formId}
                    users={inspection.users}
                    value={replyAs}
                    error={errors.replyAs}
                    disabled={busy !== null}
                    onChange={(value) => {
                      setReplyAs(value);
                      setErrors({});
                    }}
                  />
                  <SwitchField
                    id={`${formId}-handoff`}
                    label={COPY.handoffLabel}
                    hint={COPY.handoffHint}
                    checked={handoff}
                    disabled={busy !== null}
                    onChange={setHandoff}
                  />
                  <SwitchField
                    id={`${formId}-tickets`}
                    label={COPY.ticketsLabel}
                    hint={COPY.ticketsHint}
                    checked={tickets}
                    disabled={busy !== null}
                    onChange={setTickets}
                  />
                  <p className="text-[13px] text-muted-foreground">
                    Instant delivery through HubSpot webhooks can be turned on later from Edit.
                  </p>
                </div>
              ) : null}

              {current.key === 'check' && inspection ? (
                <CheckStep
                  formId={formId}
                  coverage={coverage}
                  value={checkInbox}
                  onChange={setCheckInbox}
                />
              ) : null}

              {current.key === 'review' && inspection ? (
                <div className="grid gap-4">
                  <CoverageTable coverage={coverage} all={allInboxes} />
                  <dl className="grid gap-1 text-sm">
                    <div className="flex gap-2">
                      <dt className="text-muted-foreground">Replies as</dt>
                      <dd>
                        {inspection.users.find((u) => u.actorId === replyAs)?.name ?? 'Not chosen'}
                      </dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="text-muted-foreground">When a person replies</dt>
                      <dd>{handoff ? 'Weir stops answering' : 'Weir keeps answering'}</dd>
                    </div>
                    <div className="flex gap-2">
                      <dt className="text-muted-foreground">New tickets</dt>
                      <dd>{tickets ? 'Raise an event' : 'Raise no event'}</dd>
                    </div>
                  </dl>
                  <p className="text-[13px] text-muted-foreground">{COPY.fromNow}</p>
                </div>
              ) : null}

              <FormAlert message={formError} />
            </form>

            <div className="mt-8 max-w-2xl lg:hidden">
              <Summary
                coverage={coverage}
                all={allInboxes}
                inboxes={inboxes.length}
                sentence={sentence}
                finishing={finishing !== null}
                ready={inspection !== null}
                headline={readsHeadline(inboxes, scope)}
              />
            </div>
          </div>

          <aside
            aria-label={S.summary.title}
            className="hidden w-72 flex-none overflow-y-auto border-l p-5 lg:block"
          >
            <Summary
              coverage={coverage}
              all={allInboxes}
              inboxes={inboxes.length}
              sentence={sentence}
              finishing={finishing !== null}
              ready={inspection !== null}
              headline={readsHeadline(inboxes, scope)}
            />
          </aside>
        </div>

        <footer className="flex flex-wrap items-center gap-3 border-t px-6 py-3">
          <p role="status" className="min-w-0 flex-1 text-[13px] text-warning">
            {blocker ?? ''}
          </p>
          {step > (finishing ? 1 : 0) ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null}
              onClick={() => goTo(step - 1)}
            >
              Back
            </Button>
          ) : null}
          <Button type="submit" form={formId} disabled={blocker !== null || busy !== null}>
            {busy === 'save' ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {last ? (finishing ? S.review.finish : S.review.connect) : 'Continue'}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function ConnectStep({
  formId,
  oauthAvailable,
  method,
  onMethod,
  token,
  onToken,
  tokenError,
  inspection,
  busy,
  onCheck,
  onInstall,
}: {
  formId: string;
  oauthAvailable: boolean;
  method: 'oauth' | 'token';
  onMethod: (method: 'oauth' | 'token') => void;
  token: string;
  onToken: (value: string) => void;
  tokenError: string | undefined;
  inspection: HubspotTokenInspection | null;
  busy: 'check' | 'install' | 'save' | null;
  onCheck: () => void;
  onInstall: () => void;
}) {
  if (inspection) {
    return (
      <div className="grid gap-3 rounded-[14px] border p-4">
        <p className="flex items-center gap-2 font-medium text-success">
          <CircleCheck aria-hidden="true" className="size-4" />
          {S.connect.connected}
        </p>
        <AccountLine portalId={inspection.portalId} uiDomain={inspection.uiDomain} />
        <p className="text-[13px] text-muted-foreground">
          Found {inspection.inboxes.length} {inspection.inboxes.length === 1 ? 'inbox' : 'inboxes'}{' '}
          and {inspection.users.length} {inspection.users.length === 1 ? 'user' : 'users'}.
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start"
          disabled={busy !== null}
          onClick={() => onToken('')}
        >
          Use another token
        </Button>
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      {oauthAvailable ? (
        <RadioGroup
          value={method}
          onValueChange={(value) => onMethod(value === 'token' ? 'token' : 'oauth')}
          aria-label="How Weir signs in to HubSpot"
          className="grid gap-2"
        >
          {(
            [
              ['oauth', S.connect.oauthLabel, S.connect.oauthHint],
              ['token', S.connect.tokenLabel, S.connect.tokenHint],
            ] as const
          ).map(([value, label, hint]) => (
            <Label
              key={value}
              htmlFor={`${formId}-method-${value}`}
              className={cn(
                'flex min-h-11 cursor-pointer items-start gap-3 rounded-[10px] border p-3 font-normal',
                method === value && 'border-foreground bg-muted/50',
              )}
            >
              <RadioGroupItem id={`${formId}-method-${value}`} value={value} className="mt-0.5" />
              <span className="grid gap-0.5">
                <span className="font-medium">{label}</span>
                <span className="text-[13px] text-muted-foreground">{hint}</span>
              </span>
            </Label>
          ))}
        </RadioGroup>
      ) : null}
      {method === 'oauth' && oauthAvailable ? (
        <div className="grid gap-2">
          <Button
            type="button"
            className="justify-self-start"
            disabled={busy !== null}
            onClick={onInstall}
          >
            {busy === 'install' ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <Link2 aria-hidden="true" />
            )}
            {S.connect.oauthLabel}
          </Button>
          <p className="text-[13px] text-muted-foreground">{S.connect.oauthAway}</p>
        </div>
      ) : (
        <div className="grid gap-3">
          <p className="text-[13px] text-muted-foreground">{COPY.scopesIntro}</p>
          <ul aria-label="Scopes the private app needs" className="flex flex-wrap gap-1.5">
            {HUBSPOT_SCOPES.map((scope) => (
              <li key={scope}>
                <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[12px]">
                  {scope}
                </code>
              </li>
            ))}
          </ul>
          <p className="text-[12.5px] text-muted-foreground">{COPY.actionScopesHint}</p>
          <TextField
            formId={formId}
            name="token"
            label="Access token"
            type="password"
            mono
            placeholder="pat-…"
            hint="It starts with pat-. Weir checks it with HubSpot; it is stored encrypted when you connect and never shown again."
            value={token}
            error={tokenError}
            onChange={onToken}
          />
          <Button
            type="button"
            variant="outline"
            className="justify-self-start"
            disabled={busy !== null}
            onClick={onCheck}
          >
            {busy === 'check' ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Check token
          </Button>
        </div>
      )}
    </div>
  );
}

type Coverage = ReturnType<typeof inboxCoverage>;

/** Icon and word for whether an inbox is read (status is never colour alone). */
function ReadsLabel({ reads }: { reads: boolean }) {
  return reads ? (
    <span className="inline-flex items-center gap-1 font-medium text-[12.5px] text-success">
      <CircleCheck aria-hidden="true" className="size-3.5" />
      {S.summary.reads}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground">
      <CircleMinus aria-hidden="true" className="size-3.5" />
      {S.summary.notRead}
    </span>
  );
}

function CheckStep({
  formId,
  coverage,
  value,
  onChange,
}: {
  formId: string;
  coverage: Coverage;
  value: string;
  onChange: (value: string) => void;
}) {
  const picked = coverage.find((inbox) => inbox.id === value);
  return (
    <div className="grid gap-4">
      <div className="grid max-w-sm gap-1.5">
        <Label htmlFor={`${formId}-check`}>Inbox</Label>
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger id={`${formId}-check`} className="w-full">
            <SelectValue placeholder="Choose an inbox" />
          </SelectTrigger>
          <SelectContent>
            {coverage.map((inbox) => (
              <SelectItem key={inbox.id} value={inbox.id}>
                {inbox.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {picked ? (
        <Alert variant={picked.reads ? 'success' : 'default'} role="status">
          {picked.reads ? <CircleCheck aria-hidden="true" /> : <CircleMinus aria-hidden="true" />}
          <AlertDescription className="grid gap-1">
            <span className="font-medium">
              {picked.reads ? S.check.reads(picked.name) : S.check.quiet(picked.name)}
            </span>
            <span className="text-foreground">
              {picked.reads ? S.check.readsBody : S.check.quietBody}
            </span>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

function CoverageTable({ coverage, all }: { coverage: Coverage; all: boolean }) {
  return (
    <div className="grid gap-2">
      {all ? (
        <Alert variant="danger">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>{S.inboxes.allWarning}</AlertDescription>
        </Alert>
      ) : null}
      <ul aria-label="Inboxes" className="divide-y rounded-[10px] border">
        {coverage.map((inbox) => (
          <li key={inbox.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <span className={cn('text-sm', inbox.reads ? 'font-medium' : 'text-muted-foreground')}>
              {inbox.name}
            </span>
            <ReadsLabel reads={inbox.reads} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Summary({
  coverage,
  all,
  inboxes,
  sentence,
  headline,
  finishing,
  ready,
}: {
  coverage: Coverage;
  all: boolean;
  inboxes: number;
  sentence: string;
  headline: string;
  finishing: boolean;
  ready: boolean;
}) {
  return (
    <section aria-label={S.summary.title} className="grid gap-3">
      <p className="font-semibold text-[12px] text-muted-foreground uppercase tracking-wide">
        {S.summary.title}
      </p>
      {ready ? (
        <>
          <p className="font-heading font-semibold text-xl">{headline}</p>
          <p className="text-[13px] text-muted-foreground">{sentence}</p>
          {all ? (
            <p className="inline-flex items-center gap-1 font-medium text-[12.5px] text-danger">
              <TriangleAlert aria-hidden="true" className="size-3.5" />
              Every inbox, including new ones
            </p>
          ) : null}
          {inboxes > 0 ? (
            <ul className="grid">
              {coverage.map((inbox) => (
                <li
                  key={inbox.id}
                  className="flex items-center justify-between gap-2 border-b py-1.5 last:border-b-0"
                >
                  <span
                    className={cn(
                      'min-w-0 truncate text-[13px]',
                      !inbox.reads && 'text-muted-foreground',
                    )}
                  >
                    {inbox.name}
                  </span>
                  <ReadsLabel reads={inbox.reads} />
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Connect an account to see its inboxes here.
        </p>
      )}
      <p className="text-[12.5px] text-muted-foreground">
        {finishing ? S.summary.savedFinish : S.summary.saved}
      </p>
    </section>
  );
}
