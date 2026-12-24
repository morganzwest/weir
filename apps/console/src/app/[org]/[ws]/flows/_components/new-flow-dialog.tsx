'use client';

// New flow (T5.5, prototype build-pages §2.1, FR-60, D-152, D-154): what starts it (contract
// call, event, webhook or schedule) with a panel for the chosen kind, a starting shape, the name
// suggested from the trigger, and a live preview of the steps it creates. Ctrl or ⌘ + Enter
// creates it; the service validates and authorises again.

import type { NewFlowTriggerOptions } from '@weir/core';
import type { TriggerKind } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  RadioGroup,
  RadioGroupCard,
  RiskBadge,
  Textarea,
  toast,
} from '@weir/ui';
import { Loader2, ShieldCheck, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useState } from 'react';
import { createFlowAction } from '../../../../../actions/flows';
import { Kbd } from '../../../../../components/shell/kbd';
import { formatNumber } from '../../../../../lib/events/format';
import {
  emptyNewFlowForm,
  NEW_FLOW_COPY,
  NEW_FLOW_TEMPLATES,
  NEW_FLOW_TRIGGERS,
  type NewFlowContractOption,
  type NewFlowErrors,
  type NewFlowForm,
  type NewFlowTemplate,
  newFlowDraft,
  newFlowErrors,
  previewSteps,
  previewSummary,
  TEMPLATE_STEPS,
  withSuggestedName,
} from '../../../../../lib/flow-builder/new-flow';
import { CATEGORY_TILE, nodeTypes } from '../../../../../lib/flow-builder/registry';
import {
  formatRunTime,
  nextRuns,
  presetHasTime,
  SCHEDULE_PRESET_LABELS,
  SCHEDULE_PRESETS,
  type SchedulePreset,
  scheduleCron,
} from '../../../../../lib/flow-builder/schedule';
import { TRIGGER_ICONS } from '../../../../../lib/flow-builder/trigger-icons';
import type { TenantParams } from '../../../../../server/tenant-context';
import { FieldError } from '../../contracts/_components/field-error';
import { useReturnFocus } from '../../events/use-return-focus';

/** The coloured tile of a step type (canvas node colours). */
function StepTile({ type, size = 'md' }: { type: string; size?: 'sm' | 'md' }) {
  const def = nodeTypes.resolve(type);
  const Icon = def.icon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex flex-none items-center justify-center rounded-md',
        CATEGORY_TILE[def.category],
        size === 'sm' ? 'size-3.5 rounded-[3px]' : 'size-7',
      )}
    >
      {size === 'md' ? <Icon className="size-4" /> : null}
    </span>
  );
}

function SectionHeading({ id, step, children }: { id: string; step: number; children: string }) {
  return (
    <h3 id={id} className="flex items-center gap-2 font-medium text-sm">
      <span
        aria-hidden="true"
        className="inline-flex size-5 items-center justify-center rounded-full bg-muted font-mono text-[11px] text-muted-foreground"
      >
        {step}
      </span>
      {children}
    </h3>
  );
}

export function NewFlowDialog({
  params,
  open,
  onOpenChange,
  contracts,
  firstAgentId,
  triggerOptions,
  workspaceName,
  timeZone,
  flowHref,
  developersHref,
  contractsHref,
  onCreated,
  initialContractId = null,
  initialTemplate,
}: {
  params: TenantParams;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contracts: readonly NewFlowContractOption[];
  firstAgentId: string | null;
  triggerOptions: NewFlowTriggerOptions;
  workspaceName: string;
  timeZone: string;
  flowHref: (id: string) => string;
  /** Developers › Webhooks, where endpoints are created. */
  developersHref: string;
  contractsHref: string;
  onCreated: (id: string) => void;
  /** Presets a contract trigger, for example "New flow" after creating a contract. */
  initialContractId?: string | null;
  /** Starting shape preselected when the dialog opens (the setup guide, R4). */
  initialTemplate?: NewFlowTemplate;
}) {
  const [form, setForm] = useState<NewFlowForm>(() => emptyNewFlowForm(contracts.length > 0));
  const [errors, setErrors] = useState<NewFlowErrors & { form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [isMac, setIsMac] = useState(false);
  const restoreFocus = useReturnFocus(open);
  const id = useId();
  const ids = {
    trigger: `${id}-trigger`,
    template: `${id}-template`,
    name: `${id}-name`,
    nameHint: `${id}-name-hint`,
    description: `${id}-description`,
    descriptionHint: `${id}-description-hint`,
    event: `${id}-event`,
    eventList: `${id}-event-list`,
    eventErr: `${id}-event-err`,
    contractErr: `${id}-contract-err`,
    webhookErr: `${id}-webhook-err`,
    time: `${id}-time`,
    cron: `${id}-cron`,
    cronErr: `${id}-cron-err`,
    nameErr: `${id}-name-err`,
    descriptionErr: `${id}-description-err`,
    formErr: `${id}-form-err`,
    preview: `${id}-preview`,
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the dialog opens.
  useEffect(() => {
    if (open) {
      const preset = contracts.find((c) => c.id === initialContractId) ?? null;
      const blank = emptyNewFlowForm(contracts.length > 0);
      const empty = initialTemplate ? { ...blank, template: initialTemplate } : blank;
      setForm(preset ? withSuggestedName({ ...empty, kind: 'contract', contract: preset }) : empty);
      setErrors({});
      setSearch('');
      setNow(new Date());
      setIsMac(/Mac|iPhone|iPad/.test(navigator.userAgent));
    }
  }, [open]);

  const update = (patch: Partial<NewFlowForm>) => {
    setForm((f) => withSuggestedName({ ...f, ...patch }));
    setErrors({});
  };

  const create = async () => {
    if (busy) return;
    const found = newFlowErrors(form);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      return;
    }
    setBusy(true);
    const description = form.description.trim();
    const result = await createFlowAction(params, {
      name: form.name.trim(),
      ...(description ? { description } : {}),
      draft: newFlowDraft(form, firstAgentId),
    });
    setBusy(false);
    if (!result.ok) {
      setErrors({ form: result.error });
      return;
    }
    toast.success(NEW_FLOW_COPY.created, { description: NEW_FLOW_COPY.createdBody });
    onOpenChange(false);
    onCreated(result.value.id);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void create();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void create();
    }
  };

  const visibleContracts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return contracts;
    return contracts.filter((c) =>
      [c.name, c.title, c.description].some((s) => s.toLowerCase().includes(q)),
    );
  }, [contracts, search]);

  const cron = scheduleCron(form.schedule);
  const runs = useMemo(
    () => (form.kind === 'schedule' && !errors.cron ? nextRuns(cron, timeZone, now) : []),
    [form.kind, cron, timeZone, now, errors.cron],
  );
  const triggerLabel = previewSteps(form)[0]?.label ?? '';
  const draftPreview = useMemo(() => newFlowDraft(form, firstAgentId), [form, firstAgentId]);
  const summary = previewSummary(form, timeZone);
  const duplicate = form.kind === 'contract' ? form.contract?.flowId : null;
  const mod = isMac ? '⌘' : 'Ctrl';

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        onCloseAutoFocus={restoreFocus}
        onKeyDown={onKeyDown}
        // Header and footer stay put; only the body scrolls, so "Create and open" is always visible.
        className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-[1040px]"
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
          <DialogHeader className="border-b px-6 pt-6 pb-4">
            <DialogTitle>{NEW_FLOW_COPY.title}</DialogTitle>
            <DialogDescription>{NEW_FLOW_COPY.description}</DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 overflow-y-auto min-[900px]:grid-cols-[minmax(0,1fr)_300px]">
            <div className="grid content-start gap-6 p-6">
              {/* 1 What starts it? */}
              <section className="grid gap-3" aria-labelledby={ids.trigger}>
                <SectionHeading id={ids.trigger} step={1}>
                  {NEW_FLOW_COPY.triggerHeading}
                </SectionHeading>
                <RadioGroup
                  aria-labelledby={ids.trigger}
                  value={form.kind}
                  onValueChange={(kind) => update({ kind: kind as TriggerKind })}
                  className="grid-cols-1 gap-2 min-[480px]:grid-cols-2 min-[900px]:grid-cols-3"
                >
                  {NEW_FLOW_TRIGGERS.map((kind) => {
                    const Icon = TRIGGER_ICONS[kind];
                    const copy = NEW_FLOW_COPY.triggers[kind];
                    return (
                      <RadioGroupCard key={kind} value={kind} className="flex-col gap-2">
                        <span
                          aria-hidden="true"
                          className="inline-flex size-8 items-center justify-center rounded-md bg-node-trigger text-node-trigger-fg"
                        >
                          <Icon className="size-4" />
                        </span>
                        <span className="font-medium">{copy.title}</span>
                        <span className="text-[12.5px] text-muted-foreground leading-snug">
                          {copy.body}
                        </span>
                      </RadioGroupCard>
                    );
                  })}
                </RadioGroup>

                <div className="grid gap-3 rounded-lg bg-muted/60 p-3">
                  {form.kind === 'contract' ? (
                    <>
                      <Input
                        type="search"
                        aria-label={NEW_FLOW_COPY.contractSearch}
                        placeholder={NEW_FLOW_COPY.contractSearch}
                        autoComplete="off"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        className="bg-background"
                      />
                      {contracts.length === 0 ? (
                        <p className="text-[13px] text-muted-foreground">
                          {NEW_FLOW_COPY.noContracts}{' '}
                          <Link
                            href={contractsHref}
                            className="text-primary underline underline-offset-4"
                          >
                            {NEW_FLOW_COPY.noContractsLink}
                          </Link>
                        </p>
                      ) : visibleContracts.length === 0 ? (
                        <p className="text-[13px] text-muted-foreground">
                          {NEW_FLOW_COPY.noContractMatch}
                        </p>
                      ) : (
                        <RadioGroup
                          aria-label="Contract"
                          aria-describedby={errors.contract ? ids.contractErr : undefined}
                          value={form.contract?.id ?? ''}
                          onValueChange={(value) =>
                            update({ contract: contracts.find((c) => c.id === value) ?? null })
                          }
                          className="max-h-60 gap-1.5 overflow-y-auto p-0.5"
                        >
                          {visibleContracts.map((c) => (
                            <RadioGroupCard
                              key={c.id}
                              value={c.id}
                              className="items-start gap-3 border px-3 py-2 data-[state=checked]:border-2"
                            >
                              <span className="grid min-w-0 flex-1 gap-0.5">
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="truncate font-medium font-mono text-[13px]">
                                    {c.name}
                                  </span>
                                  <span className="text-[12px] text-muted-foreground">
                                    v{c.version}
                                  </span>
                                  <RiskBadge risk={c.risk} />
                                </span>
                                {c.description ? (
                                  <span className="line-clamp-2 text-[12.5px] text-muted-foreground">
                                    {c.description}
                                  </span>
                                ) : null}
                              </span>
                              <span
                                className={cn(
                                  'flex-none text-[12px]',
                                  c.flowId ? 'text-warning' : 'text-muted-foreground',
                                )}
                              >
                                {c.flowId ? NEW_FLOW_COPY.hasFlow : NEW_FLOW_COPY.noFlow}
                              </span>
                            </RadioGroupCard>
                          ))}
                        </RadioGroup>
                      )}
                      <FieldError id={ids.contractErr} message={errors.contract} />
                    </>
                  ) : null}

                  {form.kind === 'event' ? (
                    <>
                      <div className="grid gap-1.5">
                        <Label htmlFor={ids.event}>Event name</Label>
                        <Input
                          id={ids.event}
                          list={ids.eventList}
                          className="bg-background font-mono"
                          autoComplete="off"
                          maxLength={200}
                          placeholder={NEW_FLOW_COPY.eventPlaceholder}
                          value={form.eventName}
                          onChange={(e) => update({ eventName: e.target.value })}
                          aria-invalid={errors.eventName ? true : undefined}
                          aria-describedby={errors.eventName ? ids.eventErr : undefined}
                        />
                        <datalist id={ids.eventList}>
                          {triggerOptions.recentEvents.map((e) => (
                            <option key={e.name} value={e.name} />
                          ))}
                        </datalist>
                        <FieldError id={ids.eventErr} message={errors.eventName} />
                      </div>
                      <div className="grid gap-1.5">
                        <p className="text-[12.5px] text-muted-foreground">
                          {NEW_FLOW_COPY.recentEvents}
                        </p>
                        {triggerOptions.recentEvents.length === 0 ? (
                          <p className="text-[12.5px] text-muted-foreground">
                            {NEW_FLOW_COPY.noRecentEvents}
                          </p>
                        ) : (
                          <ul className="flex flex-wrap gap-1.5">
                            {triggerOptions.recentEvents.map((e) => (
                              <li key={e.name}>
                                <button
                                  type="button"
                                  onClick={() => update({ eventName: e.name })}
                                  aria-pressed={form.eventName.trim() === e.name}
                                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 font-mono text-[12px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary"
                                >
                                  {e.name}
                                  <span className="text-muted-foreground">
                                    {formatNumber(e.count)}
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </>
                  ) : null}

                  {form.kind === 'webhook' ? (
                    <>
                      {triggerOptions.webhooks.length === 0 ? (
                        <div className="grid justify-items-start gap-1 py-2">
                          <p className="font-medium text-[13px]">{NEW_FLOW_COPY.noWebhooks}</p>
                          <Link
                            href={developersHref}
                            className="text-[13px] text-primary underline underline-offset-4"
                          >
                            {NEW_FLOW_COPY.createWebhook}
                          </Link>
                        </div>
                      ) : (
                        <>
                          <RadioGroup
                            aria-label="Webhook endpoint"
                            aria-describedby={errors.webhook ? ids.webhookErr : undefined}
                            value={form.webhook?.id ?? ''}
                            onValueChange={(value) =>
                              update({
                                webhook:
                                  triggerOptions.webhooks.find((w) => w.id === value) ?? null,
                              })
                            }
                            className="max-h-60 gap-1.5 overflow-y-auto p-0.5"
                          >
                            {triggerOptions.webhooks.map((w) => (
                              <RadioGroupCard
                                key={w.id}
                                value={w.id}
                                className="items-start gap-3 border px-3 py-2 data-[state=checked]:border-2"
                              >
                                <span className="grid min-w-0 flex-1 gap-0.5">
                                  <span className="font-medium">{w.name}</span>
                                  <span className="truncate font-mono text-[12px] text-muted-foreground">
                                    {w.eventName}
                                  </span>
                                </span>
                                <span className="grid flex-none justify-items-end gap-0.5 text-[12px]">
                                  <span className="inline-flex items-center gap-1 text-success">
                                    <ShieldCheck aria-hidden="true" className="size-3.5" />
                                    {NEW_FLOW_COPY.hmac}
                                  </span>
                                  <span className="text-muted-foreground">
                                    {formatNumber(w.receivedToday)} received today
                                  </span>
                                </span>
                              </RadioGroupCard>
                            ))}
                          </RadioGroup>
                          <Link
                            href={developersHref}
                            className="text-[13px] text-primary underline underline-offset-4"
                          >
                            {NEW_FLOW_COPY.createWebhook}
                          </Link>
                        </>
                      )}
                      <FieldError id={ids.webhookErr} message={errors.webhook} />
                    </>
                  ) : null}

                  {form.kind === 'flow' ? (
                    <p className="text-[12.5px] text-muted-foreground">
                      {NEW_FLOW_COPY.calledNote}
                    </p>
                  ) : null}

                  {form.kind === 'schedule' ? (
                    <>
                      <RadioGroup
                        aria-label="How often"
                        value={form.schedule.preset}
                        onValueChange={(preset) =>
                          update({
                            schedule: {
                              ...form.schedule,
                              preset: preset as SchedulePreset,
                              // Custom starts from the cron the preset wrote.
                              cron:
                                preset === 'custom'
                                  ? scheduleCron(form.schedule)
                                  : form.schedule.cron,
                            },
                          })
                        }
                        className="flex flex-wrap gap-1.5"
                      >
                        {SCHEDULE_PRESETS.map((preset) => (
                          <RadioGroupCard
                            key={preset}
                            value={preset}
                            className="rounded-full border px-3 py-1 text-[13px] data-[state=checked]:border-2 data-[state=checked]:bg-accent"
                          >
                            {SCHEDULE_PRESET_LABELS[preset]}
                          </RadioGroupCard>
                        ))}
                      </RadioGroup>
                      <div className="flex flex-wrap items-end gap-3">
                        {presetHasTime(form.schedule.preset) ? (
                          <div className="grid gap-1.5">
                            <Label htmlFor={ids.time}>Time</Label>
                            <Input
                              id={ids.time}
                              type="time"
                              className="w-32 bg-background"
                              value={form.schedule.time}
                              onChange={(e) =>
                                update({ schedule: { ...form.schedule, time: e.target.value } })
                              }
                              aria-invalid={errors.cron ? true : undefined}
                              aria-describedby={errors.cron ? ids.cronErr : undefined}
                            />
                          </div>
                        ) : null}
                        {form.schedule.preset === 'custom' ? (
                          <div className="grid gap-1.5">
                            <Label htmlFor={ids.cron}>Cron expression</Label>
                            <Input
                              id={ids.cron}
                              className="w-48 bg-background font-mono"
                              autoComplete="off"
                              maxLength={200}
                              value={form.schedule.cron}
                              onChange={(e) =>
                                update({ schedule: { ...form.schedule, cron: e.target.value } })
                              }
                              aria-invalid={errors.cron ? true : undefined}
                              aria-describedby={errors.cron ? ids.cronErr : undefined}
                            />
                          </div>
                        ) : (
                          <Badge variant="outline" className="h-9 font-mono">
                            {cron}
                          </Badge>
                        )}
                        <p className="pb-2 text-[12.5px] text-muted-foreground">
                          Time zone: {timeZone}
                        </p>
                      </div>
                      <FieldError id={ids.cronErr} message={errors.cron} />
                      {runs.length > 0 ? (
                        <p className="text-[12.5px] text-muted-foreground">
                          <span className="font-medium text-foreground">Next runs:</span>{' '}
                          {runs.map((r) => formatRunTime(r, timeZone)).join(' · ')}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </section>

              {/* 2 Start from */}
              <section className="grid gap-3" aria-labelledby={ids.template}>
                <SectionHeading id={ids.template} step={2}>
                  {NEW_FLOW_COPY.templateHeading}
                </SectionHeading>
                <RadioGroup
                  aria-labelledby={ids.template}
                  value={form.template}
                  onValueChange={(template) =>
                    update({ template: template as NewFlowForm['template'] })
                  }
                  className="grid-cols-1 gap-2 min-[480px]:grid-cols-2 min-[900px]:grid-cols-3"
                >
                  {NEW_FLOW_TEMPLATES.map((template) => {
                    const copy = NEW_FLOW_COPY.templates[template];
                    return (
                      <RadioGroupCard key={template} value={template} className="flex-col gap-1.5">
                        <span aria-hidden="true" className="flex gap-1">
                          {['trigger', ...TEMPLATE_STEPS[template]].map((type) => (
                            // A template uses each step type once.
                            <StepTile key={type} type={type} size="sm" />
                          ))}
                        </span>
                        <span className="font-medium">{copy.title}</span>
                        <span className="text-[12.5px] text-muted-foreground leading-snug">
                          {copy.body}
                        </span>
                      </RadioGroupCard>
                    );
                  })}
                </RadioGroup>
              </section>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid content-start gap-1.5">
                  <div className="flex items-baseline gap-1.5">
                    <Label htmlFor={ids.name}>Name</Label>
                    <span id={ids.nameHint} className="text-[12px] text-muted-foreground">
                      {NEW_FLOW_COPY.nameHint}
                    </span>
                  </div>
                  <Input
                    id={ids.name}
                    autoComplete="off"
                    maxLength={100}
                    value={form.name}
                    onChange={(e) => {
                      const name = e.target.value;
                      setForm((f) => ({ ...f, name, nameEdited: true }));
                      setErrors({});
                    }}
                    aria-invalid={errors.name ? true : undefined}
                    aria-describedby={errors.name ? `${ids.nameHint} ${ids.nameErr}` : ids.nameHint}
                  />
                  <FieldError id={ids.nameErr} message={errors.name} />
                </div>
                <div className="grid content-start gap-1.5">
                  <div className="flex items-baseline gap-1.5">
                    <Label htmlFor={ids.description}>Description</Label>
                    <span className="text-[12px] text-muted-foreground">optional</span>
                  </div>
                  <Textarea
                    id={ids.description}
                    rows={2}
                    maxLength={500}
                    value={form.description}
                    onChange={(e) => update({ description: e.target.value })}
                    aria-invalid={errors.description ? true : undefined}
                    aria-describedby={
                      errors.description
                        ? `${ids.descriptionHint} ${ids.descriptionErr}`
                        : ids.descriptionHint
                    }
                    className="min-h-9"
                  />
                  <p id={ids.descriptionHint} className="text-[12px] text-muted-foreground">
                    {NEW_FLOW_COPY.descriptionHint}
                  </p>
                  <FieldError id={ids.descriptionErr} message={errors.description} />
                </div>
              </div>
            </div>

            {/* Preview */}
            <aside
              aria-labelledby={ids.preview}
              className="grid content-start gap-4 border-t bg-muted/60 p-6 min-[900px]:border-t-0 min-[900px]:border-l"
            >
              <h3 id={ids.preview} className="font-medium text-sm">
                Preview
              </h3>
              <ol className="grid">
                {draftPreview.nodes.map((node, i) => (
                  <li key={node.id} className="grid">
                    {i > 0 ? (
                      <span aria-hidden="true" className="ml-3.5 h-3 w-px bg-border" />
                    ) : null}
                    <span className="flex min-w-0 items-center gap-2.5 rounded-md border bg-background px-2.5 py-2">
                      <StepTile type={node.type} />
                      <span className="grid min-w-0">
                        <span className="text-[11px] text-muted-foreground">
                          {nodeTypes.resolve(node.type).label}
                        </span>
                        <span
                          className={cn(
                            'truncate text-[13px]',
                            node.type === 'trigger' && form.kind !== 'schedule' && 'font-mono',
                          )}
                        >
                          {node.type === 'trigger' ? triggerLabel : node.name}
                        </span>
                      </span>
                    </span>
                  </li>
                ))}
              </ol>
              {duplicate ? (
                <Alert variant="warning" className="text-[13px]">
                  <TriangleAlert aria-hidden="true" />
                  <AlertDescription className="text-warning">
                    <p>{NEW_FLOW_COPY.duplicateWarning}</p>
                    <Link
                      href={flowHref(duplicate)}
                      className="font-medium underline underline-offset-4"
                    >
                      {NEW_FLOW_COPY.openExisting}
                    </Link>
                  </AlertDescription>
                </Alert>
              ) : null}
              {summary ? <p className="text-[13px]">{summary}</p> : null}
              <p className="text-[12.5px] text-muted-foreground">{NEW_FLOW_COPY.draftNote}</p>
            </aside>
          </div>

          <div className="flex flex-col-reverse gap-3 border-t px-6 py-4 sm:flex-row sm:items-center">
            <p className="text-[12.5px] text-muted-foreground sm:mr-auto">
              Workspace: {workspaceName}
            </p>
            <FieldError id={ids.formErr} message={errors.form} />
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose asChild>
                <Button type="button" variant="outline" disabled={busy}>
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy} aria-keyshortcuts="Control+Enter Meta+Enter">
                {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                {NEW_FLOW_COPY.submit}
                <Kbd
                  aria-hidden="true"
                  className="ml-1 border-primary-foreground/40 bg-transparent text-primary-foreground max-sm:hidden"
                >
                  {mod === '⌘' ? '⌘ Enter' : 'Ctrl Enter'}
                </Kbd>
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
