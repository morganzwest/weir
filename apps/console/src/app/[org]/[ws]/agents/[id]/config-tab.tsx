'use client';

// Configuration tab (prototype agents-pages §2.4, SPEC FR-40, FR-42, D-120, D-222, D-230 to D-232):
// name, model, purpose, system prompt, temperature, max tokens, the daily budget and how it
// replies (a shared voice or its own settings, with single settings changed for this agent; tone,
// length, chat or email, language, spelling, emoji, sign-off, words, guidance and example replies),
// and whether it hands off when something goes wrong (D-277), saved together with the copy the edit
// started from (a save from an older copy is refused), and "How this sounds" to try the settings
// before saving. Beside it, the vendor-agnostic note with the connected providers, and spend today
// against the budget. View-only without `agents:write`. While nothing is edited, a change saved
// elsewhere replaces the values.
//
// D-322: "Save as draft" keeps the edits as the agent's one draft instead of making them live.
// While there is a draft the form edits it, with "Draft, not live", "Save draft", "Publish draft"
// (it becomes the next version) and "Discard draft", each publish or discard confirmed first.

import type { AgentDraftView, AgentPage } from '@weir/core';
import {
  AGENT_COPY,
  AGENT_DRAFT_COPY,
  type AgentDetail,
  formatPence,
  type ReplyStyle,
  replyStyleSummary,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  toast,
} from '@weir/ui';
import { FilePen, Loader2, PlugZap } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  discardAgentDraftAction,
  publishAgentDraftAction,
  saveAgentDraftAction,
  updateAgentAction,
} from '../../../../../actions/agents';
import {
  agentChangedSince,
  type ConfigValues,
  configFromAgent,
  configFromDraft,
  draftInput,
  type FormErrors,
  sameConfig,
  validateConfig,
} from '../../../../../lib/agents/form';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { ChangeNote, noteOf } from '../_components/change-note';
import { HowThisSounds } from '../_components/how-this-sounds';
import { ModelSelect } from '../_components/model-select';
import { ReplyStyleFields } from '../_components/reply-style-fields';
import { SpendBar, spendAmount } from '../_components/spend-bar';
import { ToolCallsField } from './tool-calls-field';
import { VersionDiff } from './version-diff';

const FIELD_ORDER = [
  'name',
  'model',
  'purpose',
  'systemPrompt',
  'maxTokens',
  'budget',
  'maxToolCalls',
  'voiceId',
  'signOff',
  'wordsToUse',
  'wordsToAvoid',
  'instructions',
  'examples',
] as const;

/** Style fields whose errors a style change clears. */
const STYLE_ERRORS = ['signOff', 'wordsToUse', 'wordsToAvoid', 'instructions', 'examples'];

/** "Custom" in the voice select (a Select item needs a non-empty value). */
const CUSTOM = 'custom';

/** D-277: the per-agent switch (on by default). */
const AGENT_HANDOFF_COPY = {
  label: 'Hand off when something goes wrong',
  hint: 'If a tool call fails, a contract call is blocked, the model cannot be reached or the daily budget runs out, the guest still gets the fallback reply and the conversation is handed to your team.',
} as const;

/** The values the form starts from: the draft's when there is one (D-322), else the agent's. */
const startOf = (d: AgentDraftView | null, a: AgentDetail) =>
  d ? configFromDraft(d) : configFromAgent(a);

export function ConfigTab({
  params,
  base: workspaceBase,
  page,
  canWrite,
  onSaved,
  onStale,
  onDraftChanged,
}: {
  params: TenantParams;
  /** `/{org}/{ws}`. */
  base: string;
  page: AgentPage;
  canWrite: boolean;
  onSaved: (agent: AgentDetail) => void;
  onStale: () => void;
  /** D-322: a draft was saved or discarded (the Playground and Shadow offer it). */
  onDraftChanged?: () => void;
}) {
  const { agent, usage, models, voices } = page;
  const ids = {
    name: useId(),
    model: useId(),
    purpose: useId(),
    prompt: useId(),
    promptHint: useId(),
    temperature: useId(),
    maxTokens: useId(),
    budget: useId(),
    voice: useId(),
    voiceHint: useId(),
    form: useId(),
    viewOnly: useId(),
    handoff: useId(),
  };
  const err = (key: string) => `${ids.form}-${key}-error`;
  const [base, setBase] = useState<AgentDetail>(agent);
  // D-322: the draft the form edits, or null for the live configuration.
  const [draft, setDraft] = useState<AgentDraftView | null>(page.draft);
  const [values, setValues] = useState<ConfigValues>(() => startOf(page.draft, agent));
  const [errors, setErrors] = useState<FormErrors>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState<'publish' | 'discard' | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const dirty = !sameConfig(values, startOf(draft, base));
  const voice = values.voiceId ? voices.find((v) => v.id === values.voiceId) : undefined;

  // A save elsewhere (another tab, another person) or a change to the agent's voice (D-230)
  // replaces untouched values, so a later save never keeps the voice's old settings as its own.
  useEffect(() => {
    if (!agentChangedSince(agent, base)) return;
    if (!dirty) {
      setBase(agent);
      if (!draft) setValues(configFromAgent(agent));
    }
  }, [agent, base, dirty, draft]);

  // A draft saved, published or discarded elsewhere replaces untouched values too.
  const pageDraft = page.draft;
  useEffect(() => {
    if ((pageDraft?.updatedAt ?? null) === (draft?.updatedAt ?? null)) return;
    if (!dirty) {
      setDraft(pageDraft);
      setValues(startOf(pageDraft, agent));
    }
  }, [pageDraft, draft, dirty, agent]);

  const setStyle = (patch: Partial<ReplyStyle>) => {
    setValues((v) => ({ ...v, replyStyle: { ...v.replyStyle, ...patch } }));
    setErrors((e) =>
      Object.fromEntries(Object.entries(e).filter(([k]) => !STYLE_ERRORS.includes(k))),
    );
  };

  /**
   * D-230: a voice brings its settings (anything changed for this agent starts again from the
   * voice); Custom keeps how the agent sounds now as its own settings.
   */
  const chooseVoice = (choice: string) => {
    const next = choice === CUSTOM ? null : (voices.find((v) => v.id === choice) ?? null);
    setValues((v) => ({
      ...v,
      voiceId: next?.id ?? null,
      replyStyle: next ? { ...next.style } : v.replyStyle,
    }));
    setErrors((e) => {
      const { voiceId: _, ...rest } = e;
      return rest;
    });
  };

  const set = <K extends keyof ConfigValues>(key: K, value: ConfigValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _, ...rest } = e;
      return rest;
    });
  };

  const focusFirst = (found: FormErrors) => {
    const first = FIELD_ORDER.find((key) => key in found);
    if (!first) return;
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
    });
  };

  /** Shows a failed save's field errors under their fields; true when there were some. */
  function showFieldErrors(saved: {
    code: string;
    error: string;
    fieldErrors?: Record<string, string>;
  }): boolean {
    const fields = saved.fieldErrors ?? {};
    const mapped: FormErrors = {};
    for (const key of ['name', 'purpose', 'systemPrompt', 'maxTokens', 'maxToolCalls'] as const) {
      if (fields[key]) mapped[key] = fields[key];
    }
    if (fields.dailyBudgetPence) mapped.budget = fields.dailyBudgetPence;
    for (const [path, message] of Object.entries(fields)) {
      const [group, key] = path.split('.');
      if ((group === 'replyStyle' || group === 'voiceOverrides') && key) mapped[key] ??= message;
    }
    if (fields.voiceId) mapped.voiceId = fields.voiceId;
    if (fields.model || fields.provider) mapped.model = fields.model ?? fields.provider ?? '';
    if (saved.error.startsWith('Connect ')) mapped.model = saved.error;
    if (saved.code === 'conflict' && saved.error === AGENT_COPY.nameTaken) {
      mapped.name = saved.error;
    }
    if (Object.keys(mapped).length === 0) return false;
    setErrors(mapped);
    focusFirst(mapped);
    return true;
  }

  /** D-322: "Save as draft" / "Save draft": the edits become the draft; the agent stays live. */
  async function saveDraft() {
    if (busy || !canWrite) return;
    if (!dirty) {
      toast.info('No changes to save');
      return;
    }
    const result = validateConfig(values, base.updatedAt, voices);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirst(result.errors);
      return;
    }
    setBusy(true);
    const saved = await saveAgentDraftAction(
      params,
      agent.id,
      draftInput(result.input, draft?.updatedAt ?? null),
    );
    setBusy(false);
    if (saved.ok) {
      setNote('');
      setDraft(saved.value);
      setValues(configFromDraft(saved.value));
      onDraftChanged?.();
      toast.success(AGENT_DRAFT_COPY.saved, { description: AGENT_DRAFT_COPY.savedHint });
      return;
    }
    if (showFieldErrors(saved)) return;
    toast.error('Could not save the draft', { description: saved.error });
    if (saved.code === 'conflict' || saved.code === 'not_found') onStale();
  }

  /** D-322: "Publish draft": the draft becomes the next live version. */
  async function publishDraft() {
    if (!draft) return;
    setBusy(true);
    const published = await publishAgentDraftAction(params, agent.id, {
      expectedDraftUpdatedAt: draft.updatedAt,
      ...noteOf(note),
    });
    setBusy(false);
    setConfirming(null);
    if (published.ok) {
      setNote('');
      setDraft(null);
      setBase(published.value.agent);
      setValues(configFromAgent(published.value.agent));
      onSaved(published.value.agent);
      toast.success(AGENT_DRAFT_COPY.published(published.value.version), {
        description: 'Changes apply to the next turn.',
      });
      return;
    }
    toast.error('Could not publish the draft', { description: published.error });
    if (published.code === 'conflict' || published.code === 'not_found') onStale();
  }

  /** D-322: "Discard draft": the draft is deleted; the live configuration stays. */
  async function discardDraft() {
    if (!draft) return;
    setBusy(true);
    const discarded = await discardAgentDraftAction(params, agent.id, {
      expectedDraftUpdatedAt: draft.updatedAt,
    });
    setBusy(false);
    setConfirming(null);
    if (discarded.ok || discarded.code === 'not_found') {
      setNote('');
      setDraft(null);
      setErrors({});
      setValues(configFromAgent(agent));
      setBase(agent);
      onDraftChanged?.();
      toast.success(AGENT_DRAFT_COPY.discarded);
      return;
    }
    toast.error('Could not discard the draft', { description: discarded.error });
    if (discarded.code === 'conflict') onStale();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    // With a draft, the main button saves the draft (D-322).
    if (draft) {
      await saveDraft();
      return;
    }
    // Nothing changed: say so instead of a success toast for a save that writes nothing (agents#9).
    if (!dirty) {
      toast.info('No changes to save');
      return;
    }
    const result = validateConfig(values, base.updatedAt, voices);
    if (!result.ok) {
      setErrors(result.errors);
      focusFirst(result.errors);
      return;
    }
    setBusy(true);
    const saved = await updateAgentAction(params, agent.id, { ...result.input, ...noteOf(note) });
    setBusy(false);
    if (saved.ok) {
      const modelChanged = saved.value.model !== base.model;
      setNote('');
      setBase(saved.value);
      setValues(configFromAgent(saved.value));
      onSaved(saved.value);
      toast.success('Agent saved', {
        description: modelChanged
          ? `Now running on ${saved.value.model}. No flow changes needed.`
          : 'Changes apply to the next turn.',
      });
      return;
    }
    if (showFieldErrors(saved)) return;
    toast.error('Could not save the agent', { description: saved.error });
    if (saved.code === 'conflict') onStale();
  }

  function reset() {
    setBase(agent);
    setValues(startOf(draft, agent));
    setErrors({});
    setNote('');
  }

  const connected = models.filter((g) => g.connected);
  const disabled = !canWrite || busy;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
      <Card>
        <CardHead
          title="Model and behaviour"
          description="Changes apply to the next turn or step. Flows that use this agent do not need to change."
        />
        <form
          ref={formRef}
          onSubmit={submit}
          noValidate
          aria-describedby={canWrite ? undefined : ids.viewOnly}
        >
          <CardContent className="grid gap-4">
            {draft ? (
              <div className="grid gap-1 rounded-[10px] border border-warning/40 bg-warning/10 px-3 py-2.5 text-[13px]">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="border-warning/50 text-warning">
                    <FilePen aria-hidden="true" />
                    {AGENT_DRAFT_COPY.badge}
                  </Badge>
                  <span className="text-muted-foreground">
                    {draft.baseVersion ? AGENT_DRAFT_COPY.basedOn(draft.baseVersion) : null}
                    {draft.updatedBy ? ` · saved by ${draft.updatedBy}` : null}
                  </span>
                </div>
                <p className="text-muted-foreground">{AGENT_DRAFT_COPY.hint}</p>
              </div>
            ) : null}
            {canWrite ? null : (
              <p id={ids.viewOnly} className="text-[13px] text-muted-foreground">
                {AGENT_COPY.viewOnly}
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid content-start gap-1.5">
                <Label htmlFor={ids.name}>Name</Label>
                <Input
                  id={ids.name}
                  data-field="name"
                  maxLength={80}
                  value={values.name}
                  disabled={disabled}
                  onChange={(e) => set('name', e.target.value)}
                  aria-invalid={errors.name ? true : undefined}
                  aria-describedby={errors.name ? err('name') : undefined}
                />
                <FieldError id={err('name')} message={errors.name} />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor={ids.model}>Model</Label>
                <div data-field="model" tabIndex={-1} className="outline-none">
                  <ModelSelect
                    id={ids.model}
                    groups={models}
                    value={values.model}
                    keep={{ provider: base.provider, model: base.model }}
                    disabled={disabled}
                    invalid={Boolean(errors.model)}
                    describedBy={errors.model ? err('model') : undefined}
                    onChange={(choice) => set('model', choice)}
                  />
                </div>
                <FieldError id={err('model')} message={errors.model} />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={ids.purpose}>Purpose</Label>
              <Input
                id={ids.purpose}
                data-field="purpose"
                maxLength={500}
                value={values.purpose}
                disabled={disabled}
                onChange={(e) => set('purpose', e.target.value)}
                aria-invalid={errors.purpose ? true : undefined}
                aria-describedby={errors.purpose ? err('purpose') : undefined}
              />
              <FieldError id={err('purpose')} message={errors.purpose} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={ids.prompt}>System prompt</Label>
              <Textarea
                id={ids.prompt}
                data-field="systemPrompt"
                rows={7}
                className="font-mono text-[13px]"
                value={values.systemPrompt}
                disabled={disabled}
                onChange={(e) => set('systemPrompt', e.target.value)}
                aria-invalid={errors.systemPrompt ? true : undefined}
                aria-describedby={[ids.promptHint, errors.systemPrompt ? err('systemPrompt') : null]
                  .filter(Boolean)
                  .join(' ')}
              />
              <p id={ids.promptHint} className="text-[13px] text-muted-foreground">
                Changes are recorded in the ledger.
              </p>
              <FieldError id={err('systemPrompt')} message={errors.systemPrompt} />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid content-start gap-1.5">
                <Label htmlFor={ids.temperature}>
                  Temperature{' '}
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {values.temperature.toFixed(1)}
                  </span>
                </Label>
                <input
                  id={ids.temperature}
                  type="range"
                  min={0}
                  max={1}
                  step={0.1}
                  value={values.temperature}
                  disabled={disabled}
                  onChange={(e) => set('temperature', Number(e.target.value))}
                  className="h-9 w-full cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50"
                />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor={ids.maxTokens}>Max tokens per call</Label>
                <Input
                  id={ids.maxTokens}
                  data-field="maxTokens"
                  type="number"
                  inputMode="numeric"
                  min={256}
                  max={32000}
                  step={1}
                  value={values.maxTokens}
                  disabled={disabled}
                  onChange={(e) => set('maxTokens', e.target.value)}
                  aria-invalid={errors.maxTokens ? true : undefined}
                  aria-describedby={errors.maxTokens ? err('maxTokens') : undefined}
                />
                <FieldError id={err('maxTokens')} message={errors.maxTokens} />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor={ids.budget}>Daily budget (£)</Label>
                <Input
                  id={ids.budget}
                  data-field="budget"
                  type="number"
                  inputMode="decimal"
                  min={1}
                  step="any"
                  value={values.budget}
                  disabled={disabled}
                  onChange={(e) => set('budget', e.target.value)}
                  aria-invalid={errors.budget ? true : undefined}
                  aria-describedby={errors.budget ? err('budget') : undefined}
                />
                <FieldError id={err('budget')} message={errors.budget} />
              </div>
              <ToolCallsField
                value={values.maxToolCalls}
                disabled={disabled}
                error={errors.maxToolCalls}
                errorId={err('maxToolCalls')}
                onChange={(value) => set('maxToolCalls', value)}
              />
            </div>
            <ReplyStyleFields
              style={values.replyStyle}
              errors={errors}
              errorId={err}
              disabled={disabled}
              onChange={setStyle}
              voice={voice ?? null}
            >
              <div className="grid gap-1.5 sm:max-w-sm">
                <Label htmlFor={ids.voice}>Voice</Label>
                <Select
                  value={values.voiceId ?? CUSTOM}
                  disabled={disabled}
                  onValueChange={chooseVoice}
                >
                  <SelectTrigger
                    id={ids.voice}
                    data-field="voiceId"
                    className="w-full"
                    aria-invalid={errors.voiceId ? true : undefined}
                    aria-describedby={[ids.voiceHint, errors.voiceId ? err('voiceId') : null]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={CUSTOM}>Custom</SelectItem>
                    {voices.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        {v.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p id={ids.voiceHint} className="text-[12.5px] text-muted-foreground">
                  {voice
                    ? `${replyStyleSummary(voice.style)}. Changes to the voice reach this agent from its next turn; settings you change below stay with this agent.`
                    : 'This agent has its own settings. Pick a voice to share them with other agents.'}{' '}
                  <Link
                    href={`${workspaceBase}/agents/voices`}
                    className="font-medium text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Manage voices
                  </Link>
                </p>
                <FieldError id={err('voiceId')} message={errors.voiceId} />
              </div>
            </ReplyStyleFields>
            {canWrite ? (
              <div className="border-t pt-4">
                <HowThisSounds
                  params={params}
                  base={workspaceBase}
                  agentId={agent.id}
                  style={values.replyStyle}
                />
              </div>
            ) : null}
            <div className="flex items-start gap-3">
              <Switch
                id={ids.handoff}
                checked={values.handoffOnFailure}
                disabled={disabled}
                aria-describedby={`${ids.handoff}-hint`}
                onCheckedChange={(checked) => set('handoffOnFailure', checked)}
                className="mt-0.5"
              />
              <div className="grid gap-0.5">
                <Label htmlFor={ids.handoff}>{AGENT_HANDOFF_COPY.label}</Label>
                <p id={`${ids.handoff}-hint`} className="text-[12.5px] text-muted-foreground">
                  {AGENT_HANDOFF_COPY.hint}
                </p>
              </div>
            </div>
          </CardContent>
          {canWrite ? (
            <CardFooter className="mt-4 flex-wrap items-end justify-end gap-2">
              {dirty && !draft ? (
                <ChangeNote
                  value={note}
                  onChange={setNote}
                  disabled={busy}
                  className="mr-auto w-full sm:w-auto sm:min-w-64 sm:flex-1"
                />
              ) : null}
              {draft ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="text-danger hover:text-danger"
                  onClick={() => setConfirming('discard')}
                  disabled={busy}
                >
                  {AGENT_DRAFT_COPY.discard}
                </Button>
              ) : null}
              <Button type="button" variant="outline" onClick={reset} disabled={busy || !dirty}>
                Reset
              </Button>
              {draft ? (
                <>
                  <Button type="submit" variant="outline" disabled={busy} aria-disabled={busy}>
                    {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                    {AGENT_DRAFT_COPY.saveDraft}
                  </Button>
                  <Button
                    type="button"
                    disabled={busy || dirty}
                    title={dirty ? 'Save the draft first' : undefined}
                    onClick={() => setConfirming('publish')}
                  >
                    {AGENT_DRAFT_COPY.publish}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !dirty}
                    onClick={() => void saveDraft()}
                  >
                    {AGENT_DRAFT_COPY.saveAsDraft}
                  </Button>
                  <Button type="submit" disabled={busy} aria-disabled={busy}>
                    {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                    Save changes
                  </Button>
                </>
              )}
            </CardFooter>
          ) : null}
        </form>
      </Card>
      <ConfirmDialog
        open={confirming === 'publish'}
        onOpenChange={(open) => !open && setConfirming(null)}
        busy={busy}
        title={AGENT_DRAFT_COPY.publishTitle}
        description={AGENT_DRAFT_COPY.publishBody(draft?.nextVersion ?? 1)}
        confirm={AGENT_DRAFT_COPY.publish}
        onConfirm={() => void publishDraft()}
      >
        <div className="grid max-h-[50vh] gap-3 overflow-y-auto">
          {draft?.baseVersion && draft.liveVersion && draft.liveVersion !== draft.baseVersion ? (
            <p role="alert" className="text-[13px] text-warning">
              {AGENT_DRAFT_COPY.liveMoved(draft.baseVersion, draft.liveVersion)}
            </p>
          ) : null}
          {draft && draft.changes.length > 0 ? <VersionDiff entries={draft.changes} /> : null}
          <ChangeNote value={note} onChange={setNote} disabled={busy} />
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'discard'}
        onOpenChange={(open) => !open && setConfirming(null)}
        busy={busy}
        title={AGENT_DRAFT_COPY.discardTitle}
        description={AGENT_DRAFT_COPY.discardBody}
        confirm={AGENT_DRAFT_COPY.discard}
        destructive
        onConfirm={() => void discardDraft()}
      />

      <div className="grid gap-4">
        <Card>
          <CardHead title="Vendor-agnostic by design" />
          <CardContent className="grid gap-3 text-[13px] text-muted-foreground">
            <p>
              Agents talk to models through adapters. Contracts are exposed as tools in each
              provider’s native format, so switching from{' '}
              {models.find((g) => g.provider === agent.provider)?.label ?? agent.provider} to
              another provider changes nothing in your flows, contracts or ledger.
            </p>
            {connected.length > 0 ? (
              <ul aria-label="Connected providers" className="flex flex-wrap gap-1">
                {connected.map((g) => (
                  <li key={g.provider}>
                    <Badge variant="outline" className="font-normal">
                      <PlugZap aria-hidden="true" />
                      {g.label}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : null}
          </CardContent>
        </Card>
        <Card>
          <CardHead title="Usage today" />
          <CardContent className="grid gap-2 text-[13px]">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium">Spend</span>
              <span className="tabular-nums text-muted-foreground">
                {spendAmount(usage.spendTodayMicroPence)} of {formatPence(agent.dailyBudgetPence)}
              </span>
            </div>
            <SpendBar
              label="Spend today"
              spentMicroPence={usage.spendTodayMicroPence}
              budgetPence={agent.dailyBudgetPence}
            />
            <p className="text-muted-foreground">
              At 100% the gateway blocks further contract calls from this agent until midnight, and
              the block is recorded on the ledger.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
