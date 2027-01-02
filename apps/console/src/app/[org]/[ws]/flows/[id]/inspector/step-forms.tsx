'use client';

// The inspector form of every built-in step type (T5.3, SPEC §6.3, prototype build-pages §3.5,
// D-150). Each form edits the step's cfg through `useStepForm` (react-hook-form, checked with the
// publish zod schema) and is attached to its type in the step type registry, so a step type added
// later brings its own form the same way.

import {
  CALL_DEFAULTS,
  type ContractField,
  contractFieldsSchema,
  FLOW_LIMITS,
  HTTP_METHODS,
  type HubspotSendChannel,
  isHubspotSendChannel,
  JEV_API_LIMITS,
  methodChangesData,
  RECORD_OPS,
  REPLY_DATE_FORMAT_LABELS,
  REPLY_DATE_FORMATS,
  REPLY_EMOJI,
  REPLY_EMOJI_LABELS,
  REPLY_FORMAT_LABELS,
  REPLY_FORMATS,
  REPLY_LANGUAGE_LABELS,
  REPLY_LANGUAGES,
  REPLY_LENGTH_LABELS,
  REPLY_LENGTHS,
  REPLY_SPELLING_LABELS,
  REPLY_SPELLINGS,
  REPLY_STYLE_LIMITS,
  REPLY_TONE_LABELS,
  REPLY_TONES,
} from '@weir/schemas';
import { Alert, AlertDescription, Button, Checkbox, Label, RiskBadge } from '@weir/ui';
import { History, Inbox, Lock, Plus, Trash2, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Controller,
  type FieldValues,
  type Path,
  type PathValue,
  type UseFormReturn,
} from 'react-hook-form';
import {
  appendRow,
  dropRow,
  errorsFromIssues,
  type FieldRow,
  fieldInputsOfRows,
  newFieldRow,
  patchRow,
  rowsFromFields,
} from '../../../../../../lib/contracts/form';
import {
  advancedNeedsOpen,
  advancedSummary,
} from '../../../../../../lib/flow-builder/inspector-advanced';
import { EMPTY_CATALOG } from '../../../../../../lib/flow-builder/inspector-catalog';
import {
  APPROVAL_ROLE_OPTIONS,
  approvalFieldErrors,
  CALL_INPUT_PREFIX,
  CHANNEL_OPTIONS,
  CHILD_FAILURE_OPTIONS,
  CONDITION_OP_OPTIONS,
  callInputs,
  callTargetOptions,
  cfgFromForm,
  conditionPreview,
  decisionHints,
  describeCron,
  emitListeners,
  eventNameSuggestions,
  hubspotSendOptions,
  jevQuestionErrors,
  jevRouterChoices,
  MCP_ARG_PREFIX,
  mcpStepArguments,
  messageToHint,
  newJevStepQuestion,
  RECORD_OP_LABELS,
  RECORD_SYSTEMS,
  SLA_OPTIONS,
  type StepForms,
  SUBFLOW_MODE_OPTIONS,
  TRIGGER_KIND_OPTIONS,
  triggerForKind,
  triggerNodeName,
  upstreamSteps,
  WAIT_MATCH_OPTIONS,
  WAIT_TIMEOUT_OPTIONS,
  withCurrent,
} from '../../../../../../lib/flow-builder/inspector-forms';
import {
  humanDuration,
  type InspectorProps,
  type NodeTypeRegistry,
  nodeTypes,
} from '../../../../../../lib/flow-builder/registry';
import { JevQuestionFields } from '../../../agents/_components/jev-question-fields';
import { FieldBuilder } from '../../../contracts/_components/field-builder';
import { ApprovalFieldsEditor } from './approval-fields-editor';
import { CodeEditor } from './code-editor';
import {
  AdvancedSection,
  describedBy,
  Field,
  FormSection,
  KeyValueField,
  RetriesField,
  SelectField,
  TextField,
  useStepForm,
} from './fields';
import { TemplateField } from './template-field';

const TEMPLATE_HINT =
  'Type {{ or use Insert value to add a value from the trigger or an earlier step.';

const catalogOf = (props: InspectorProps) => props.context.catalog ?? EMPTY_CATALOG;
const flowRetries = (props: InspectorProps) => props.context.draft.settings?.retries ?? 3;

function FormFrame({ readOnly, children }: { readOnly: boolean; children: React.ReactNode }) {
  return (
    <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      {children}
    </fieldset>
  );
}

/**
 * The step's Advanced disclosure: per-step retries, plus `children` (keep from agent). Opens on its
 * own when a value inside is set or has an error. Read-only, it is always open: the form's
 * disabled fieldset would disable its toggle too.
 */
function StepAdvanced<V extends FieldValues>({
  form,
  props,
  children,
}: {
  form: UseFormReturn<V>;
  props: InspectorProps;
  children?: ReactNode;
}) {
  const retries = form.watch('retries' as Path<V>);
  const keepFromAgent = form.watch('keepFromAgent' as Path<V>);
  const needsOpen = advancedNeedsOpen(
    { retries: typeof retries === 'string' ? retries : '', keepFromAgent: keepFromAgent === true },
    form.formState.errors as Readonly<Record<string, unknown>>,
  );
  return (
    <AdvancedSection
      summary={advancedSummary({ keepFromAgent: children !== undefined })}
      needsOpen={needsOpen || props.readOnly}
    >
      <RetriesField form={form} flowDefault={flowRetries(props)} />
      {children}
    </AdvancedSection>
  );
}

function EventNames({ id, names }: { id: string; names: readonly string[] }) {
  return (
    <datalist id={id}>
      {names.map((name) => (
        <option key={name} value={name} />
      ))}
    </datalist>
  );
}

// ---------------------------------------------------------------------------------------------

function TriggerInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form, replace] = useStepForm('trigger', props, ['kind', 'contractId']);
  const kind = form.watch('kind');
  const cron = form.watch('cron');
  const contractId = form.watch('contractId');
  const contract = catalog.contracts.find((c) => c.id === contractId);
  const webhookListId = useId();
  const cronText = describeCron(cron);

  return (
    <FormFrame readOnly={props.readOnly}>
      <SelectField
        form={form}
        name="kind"
        label="Starts when"
        options={TRIGGER_KIND_OPTIONS}
        onValueChange={(next) => {
          const { values, nodeName } = triggerForKind(next, form.getValues(), catalog);
          replace(values, nodeName);
        }}
      />
      {kind === 'contract' ? (
        <>
          <SelectField
            form={form}
            name="contractId"
            label="Contract"
            placeholder="Choose a contract"
            options={catalog.contracts.map((c) => ({
              value: c.id,
              label: `${c.name} v${c.version}`,
            }))}
            onValueChange={(id) => {
              const picked = catalog.contracts.find((c) => c.id === id);
              const values = { ...form.getValues(), contractId: id, name: picked?.name ?? '' };
              replace(values, triggerNodeName('contract', values.name, ''));
            }}
            hint={
              contract ? (
                <span className="flex flex-wrap items-center gap-1.5">
                  <RiskBadge risk={contract.risk} />
                  {contract.agentNames.length > 0
                    ? `Callable by ${contract.agentNames.join(', ')}.`
                    : 'Callable by people and API keys only.'}
                </span>
              ) : (
                'Pick the contract agents will call.'
              )
            }
          />
          {contract && contract.fields.length > 0 ? (
            <table className="w-full text-[12.5px]" aria-label={`${contract.name} schema`}>
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th scope="col" className="py-1 font-medium">
                    Field
                  </th>
                  <th scope="col" className="py-1 font-medium">
                    Type
                  </th>
                </tr>
              </thead>
              <tbody>
                {contract.fields.map((field) => (
                  <tr key={field.name} className="border-t">
                    <td className="py-1 font-mono">
                      {field.name}
                      {field.required ? (
                        <>
                          <span aria-hidden="true" className="text-danger">
                            {' '}
                            *
                          </span>
                          <span className="sr-only"> (required)</span>
                        </>
                      ) : null}
                    </td>
                    <td className="py-1 font-mono text-muted-foreground">{field.type}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </>
      ) : null}
      {kind === 'schedule' ? (
        <TextField
          form={form}
          name="cron"
          label="Cron expression"
          mono
          placeholder="0 7 * * *"
          // A cron that can't be read gets the publish error below instead of the hint.
          hint={cronText.error ? undefined : cronText.text}
        />
      ) : null}
      {kind === 'event' ? (
        <TextField
          form={form}
          name="name"
          label="Event name"
          mono
          placeholder="guest.checkout.late_request"
          hint="Any flow, agent contract, webhook or API call that publishes this name starts the flow."
        />
      ) : null}
      {kind === 'flow' ? (
        <>
          <TextField
            form={form}
            name="name"
            label="Call event name"
            mono
            placeholder="flow.unit_check"
            hint="Names the events that start it in the event stream. Only Run flow and For each steps of other flows start it."
          />
          <FlowTriggerFields {...props} />
        </>
      ) : null}
      {kind === 'webhook' ? (
        <>
          <TextField
            form={form}
            name="name"
            label="Webhook event name"
            mono
            placeholder="pms.booking.created"
            list={webhookListId}
            hint={
              <>
                Events with this name from an inbound webhook start the flow. Webhooks are set up in{' '}
                <Link
                  href={`${catalog.base}/developers/webhooks`}
                  className="text-primary underline underline-offset-4"
                >
                  Developers
                </Link>
                .
              </>
            }
          />
          <EventNames id={webhookListId} names={catalog.webhookEvents ?? []} />
        </>
      ) : null}
      <TextField
        form={form}
        name="filter"
        label="Only when (optional)"
        mono
        placeholder='event.data.channel == "WhatsApp"'
        hint="An expression on the event. Unmatched events are recorded but do not start a run."
      />
    </FormFrame>
  );
}

const storedFields = (cfg: Record<string, unknown>): ContractField[] =>
  Array.isArray(cfg.fields) ? (cfg.fields as ContractField[]) : [];

/**
 * D-245: the inputs a "Called by a flow" trigger takes, edited like contract fields. Calling steps
 * offer one value per input; none means calls give it an empty object.
 */
function FlowTriggerFields(props: InspectorProps) {
  const { node, onChange, readOnly } = props;
  const idPrefix = useId();
  const counter = useRef(0);
  const makeKey = () => {
    counter.current += 1;
    return `in${counter.current}`;
  };
  const [rows, setRows] = useState<FieldRow[]>(() =>
    rowsFromFields(storedFields(node.cfg), makeKey),
  );
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const stored = useRef(JSON.stringify(node.cfg.fields ?? null));

  // A change from outside (undo, redo, reload) replaces the rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `makeKey` only numbers new rows.
  useEffect(() => {
    const json = JSON.stringify(node.cfg.fields ?? null);
    if (json === stored.current) return;
    stored.current = json;
    setRows(rowsFromFields(storedFields(node.cfg), makeKey));
  }, [node.cfg]);

  const commit = (next: FieldRow[]) => {
    setRows(next);
    const { fields } = fieldInputsOfRows(next);
    const value = fields.length > 0 ? fields : undefined;
    const json = JSON.stringify(value ?? null);
    if (json === stored.current) return;
    stored.current = json;
    const { fields: _old, ...rest } = node.cfg;
    onChange({ cfg: value ? { ...rest, fields: value } : rest }, 'fields');
  };

  const errors = useMemo(() => {
    const { fields, paths } = fieldInputsOfRows(rows);
    if (fields.length === 0) return {};
    const parsed = contractFieldsSchema.safeParse(fields);
    if (parsed.success) return {};
    const issues: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const path = ['fields', ...issue.path.map(String)].join('.');
      issues[path] ??= issue.message;
    }
    return errorsFromIssues(issues, paths);
  }, [rows]);

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {readOnly ? (
        <p className="text-[12.5px] text-muted-foreground">
          {rows.length === 0
            ? 'Takes no inputs.'
            : `Takes ${rows.map((r) => r.name || 'unnamed').join(', ')}.`}
        </p>
      ) : (
        <FieldBuilder
          idPrefix={idPrefix}
          rows={rows}
          errors={errors}
          focusKey={focusKey}
          onChange={(key, patch) => commit(patchRow(rows, key, patch))}
          onAdd={(parent) => {
            const row = newFieldRow(makeKey());
            setFocusKey(row.key);
            commit(appendRow(rows, parent, row));
          }}
          onRemove={(key) => commit(dropRow(rows, key))}
        />
      )}
      <p className="text-[12px] text-muted-foreground">
        The inputs a calling step gives it, checked before the run starts. Read them as{' '}
        <code className="font-mono">event.data</code>. With no fields, calls give it nothing.
      </p>
    </div>
  );
}

/**
 * ADR 0009: what the step returns when a test run simulates it, with the last real response of a
 * test run on offer.
 */
function SampleResponse<V extends FieldValues>({
  form,
  props,
  accepts,
}: {
  form: UseFormReturn<V>;
  props: InspectorProps;
  accepts: string;
}) {
  const name = 'sampleResponse' as Path<V>;
  const last = catalogOf(props).lastResponses?.[props.node.id];
  return (
    <FormSection title="Test runs">
      <TextField
        form={form}
        name={name}
        label="Sample response"
        mono
        rows={4}
        placeholder='{ "id": "example" }'
        hint={`Returned when a test run simulates this step. ${accepts} Saved with the flow, so leave out personal details.`}
      />
      {last !== undefined && !props.readOnly ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() =>
            form.setValue(name, last as PathValue<V, Path<V>>, {
              shouldDirty: true,
              shouldValidate: true,
            })
          }
        >
          <History aria-hidden="true" />
          Use last real response
        </Button>
      ) : null}
    </FormSection>
  );
}

function RecordInspector(props: InspectorProps) {
  const [form] = useStepForm('record', props, ['connector', 'op']);
  const op = form.watch('op');
  return (
    <FormFrame readOnly={props.readOnly}>
      <FormSection title="Record">
        <SelectField
          form={form}
          name="connector"
          label="System"
          options={withCurrent(RECORD_SYSTEMS, form.watch('connector'))}
        />
        <SelectField
          form={form}
          name="op"
          label="Operation"
          options={RECORD_OPS.map((value) => ({ value, label: RECORD_OP_LABELS[value] ?? value }))}
        />
        <TextField form={form} name="object" label="Object" mono placeholder="reservation" />
        <TemplateField form={form} name="key" label="Record key" mono hint={TEMPLATE_HINT} />
      </FormSection>
      {op === 'create' || op === 'update' ? (
        <FormSection title="Values">
          <KeyValueField
            form={form}
            name="fields"
            label="Fields"
            keyLabel="Field"
            addLabel="Add field"
            readOnly={props.readOnly}
          />
        </FormSection>
      ) : null}
      {op === 'create' || op === 'update' ? (
        <SampleResponse form={form} props={props} accepts="A JSON object." />
      ) : null}
      <StepAdvanced form={form} props={props} />
    </FormFrame>
  );
}

function HttpInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('http', props, ['method', 'connectionId']);
  const connectionId = form.watch('connectionId');
  return (
    <FormFrame readOnly={props.readOnly}>
      <FormSection title="Request">
        <SelectField
          form={form}
          name="method"
          label="Method"
          options={HTTP_METHODS.map((value) => ({ value, label: value }))}
        />
        <TemplateField
          form={form}
          name="url"
          label="URL"
          mono
          placeholder="https://api.example.com/v1/"
        />
        <SelectField
          form={form}
          name="connectionId"
          label="Connection"
          noneLabel="None"
          options={withCurrent(
            catalog.connections.map((c) => ({ value: c.id, label: c.name })),
            connectionId,
          )}
          hint="Stored credentials. Secrets are never exposed to the canvas or to agents."
        />
      </FormSection>
      <FormSection title="Headers and body">
        <KeyValueField
          form={form}
          name="headers"
          label="Headers"
          keyLabel="Header"
          addLabel="Add header"
          readOnly={props.readOnly}
        />
        <TemplateField form={form} name="body" label="Body template" mono rows={5} />
      </FormSection>
      {methodChangesData(form.watch('method')) ? (
        <SampleResponse form={form} props={props} accepts="JSON or text." />
      ) : null}
      <StepAdvanced form={form} props={props} />
    </FormFrame>
  );
}

function MessageInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form, replace] = useStepForm('message', props, [
    'channel',
    'hubspotConnectionId',
    'channelAccountId',
  ]);
  const channel = form.watch('channel');
  const connectionId = form.watch('hubspotConnectionId');
  const accountId = form.watch('channelAccountId');
  const viaHubspot = isHubspotSendChannel(channel);
  const hubspot = hubspotSendOptions(catalog.hubspot ?? [], channel, connectionId, accountId);
  return (
    <FormFrame readOnly={props.readOnly}>
      <FormSection title="Delivery">
        <SelectField
          form={form}
          name="channel"
          label="Channel"
          options={CHANNEL_OPTIONS}
          // Accounts belong to one channel: a new channel starts from any account.
          onValueChange={(next) =>
            replace({ ...form.getValues(), channel: next, channelAccountId: '' })
          }
          hint={viaHubspot ? HUBSPOT_STEP_COPY.channelHint : undefined}
        />
        {viaHubspot ? (
          <>
            {hubspot.available ? null : (
              <Alert variant="warning">
                <TriangleAlert aria-hidden="true" />
                <AlertDescription>
                  {HUBSPOT_STEP_COPY.unavailable(channel)}{' '}
                  <Link
                    href={`${catalog.base}/settings/integrations`}
                    className="text-primary underline underline-offset-4"
                  >
                    Open Integrations
                  </Link>
                </AlertDescription>
              </Alert>
            )}
            {channel === 'whatsapp' ? (
              <Alert variant="warning">
                <TriangleAlert aria-hidden="true" />
                <AlertDescription>{HUBSPOT_STEP_COPY.whatsapp}</AlertDescription>
              </Alert>
            ) : null}
            <SelectField
              form={form}
              name="hubspotConnectionId"
              label="HubSpot connection"
              noneLabel="Oldest one that can send it"
              options={hubspot.connections}
              onValueChange={(next) =>
                replace({ ...form.getValues(), hubspotConnectionId: next, channelAccountId: '' })
              }
            />
            {connectionId ? (
              <SelectField
                form={form}
                name="channelAccountId"
                label="Send from"
                noneLabel="Any of its accounts"
                options={hubspot.accounts}
                hint={HUBSPOT_STEP_COPY.accountHint}
              />
            ) : null}
          </>
        ) : null}
        <TemplateField form={form} name="to" label="To" mono hint={messageToHint(channel)} />
        {viaHubspot ? (
          <TemplateField
            form={form}
            name="attachments"
            label="Attachments (optional)"
            mono
            rows={2}
            placeholder="https://…/hubfs/…"
            hint={HUBSPOT_STEP_COPY.attachmentsHint}
          />
        ) : null}
      </FormSection>
      <FormSection title="Content">
        <TemplateField form={form} name="template" label="Message" rows={4} />
      </FormSection>
      <StepAdvanced form={form} props={props}>
        <KeepFromAgentField form={form} nodeId={props.node.id} readOnly={props.readOnly} />
      </StepAdvanced>
    </FormFrame>
  );
}

const HUBSPOT_SEND_NOUNS: Readonly<Record<HubspotSendChannel, string>> = {
  whatsapp: 'WhatsApp messages',
  sms: 'SMS messages',
  email: 'emails',
};

/** D-237: WhatsApp, SMS and email go only through HubSpot. */
const HUBSPOT_STEP_COPY = {
  channelHint:
    'Sent through HubSpot, as a reply in the guest’s conversation on this channel. HubSpot does not let apps start a new conversation.',
  unavailable: (channel: HubspotSendChannel) =>
    `No active HubSpot connection can send ${HUBSPOT_SEND_NOUNS[channel]} from the inboxes it answers, so this step cannot send.`,
  whatsapp:
    'HubSpot does not let apps send WhatsApp messages through its API yet, so this step fails until it does. Send an SMS or email instead, or reply from the HubSpot inbox.',
  accountHint: 'The email address or number the guest sees the message come from.',
  attachmentsHint:
    'Links to files in your HubSpot file manager, one per line, up to 5. HubSpot attaches the files; Weir never reads them.',
} as const;

/** D-211: the guest still gets the message; the agent's history only says one was sent. */
function KeepFromAgentField({
  form,
  nodeId,
  readOnly,
}: {
  form: UseFormReturn<StepForms['message']>;
  nodeId: string;
  readOnly: boolean | undefined;
}) {
  const id = `keep-from-agent-${nodeId}`;
  const hint = `${id}-hint`;
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <Controller
          control={form.control}
          name="keepFromAgent"
          render={({ field }) => (
            <Checkbox
              id={id}
              checked={field.value === true}
              disabled={readOnly}
              aria-describedby={hint}
              onCheckedChange={(next) => field.onChange(next === true)}
            />
          )}
        />
        <Label htmlFor={id} className="font-normal">
          Keep from agent
        </Label>
      </div>
      <p id={hint} className="text-[12px] text-muted-foreground leading-[1.45]">
        For codes and links. The guest gets the message; agents only see that one was sent.
      </p>
    </div>
  );
}

function CodeInspector(props: InspectorProps) {
  const [form] = useStepForm('code', props);
  const id = useId();
  const hint =
    'Runs in a V8 isolate: 128 MB, 10 s, no network except stored connections. Return value is checkpointed.';
  const error = form.formState.errors.source?.message;
  return (
    <FormFrame readOnly={props.readOnly}>
      <Field id={id} label="TypeScript" hint={hint} error={error} stacked>
        <Controller
          control={form.control}
          name="source"
          render={({ field }) => (
            <CodeEditor
              id={id}
              label="TypeScript"
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              readOnly={props.readOnly}
              describedBy={describedBy(id, hint, error)}
            />
          )}
        />
      </Field>
      <TextField
        form={form}
        name="timeoutMs"
        label="Time limit (ms)"
        type="number"
        placeholder="10000"
      />
      <StepAdvanced form={form} props={props} />
    </FormFrame>
  );
}

function AgentInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('agent', props, ['agentId']);
  const agentId = form.watch('agentId');
  const agent = catalog.agents.find((a) => a.id === agentId);
  const options = catalog.agents.map((a) => ({ value: a.id, label: `${a.name} · ${a.model}` }));
  if (agentId !== '' && !agent) options.push({ value: agentId, label: agentId });
  return (
    <FormFrame readOnly={props.readOnly}>
      <FormSection title="Task">
        <SelectField
          form={form}
          name="agentId"
          label="Agent"
          placeholder="Choose an agent"
          options={options}
          hint={
            agent ? (
              <span>
                {agent.providerLabel}
                {agent.providerConnected ? null : (
                  <span className="text-danger"> (provider not connected)</span>
                )}
                {agent.status === 'paused' ? ' · paused' : null} · knowledge: {agent.knowledgeCount}{' '}
                {agent.knowledgeCount === 1 ? 'source' : 'sources'} ·{' '}
                <Link
                  className="text-agent underline-offset-2 hover:underline"
                  href={`${catalog.base}/agents/${agent.id}`}
                >
                  Open agent
                </Link>
              </span>
            ) : undefined
          }
        />
        <TextField form={form} name="instruction" label="Instruction for this step" rows={4} />
        <TextField
          form={form}
          name="decisions"
          label="Allowed decisions"
          mono
          placeholder="approve, decline"
          hint="Comma separated. The agent must return one; output is schema-validated before the checkpoint."
        />
      </FormSection>
      <FormSection title="How it writes in this step">
        <p className="text-[12px] text-muted-foreground leading-[1.45]">
          For text the agent writes for a guest. Leave a choice on the agent’s setting to keep it.
        </p>
        <SelectField
          form={form}
          name="styleTone"
          label="Tone"
          noneLabel="As the agent"
          options={REPLY_TONES.map((value) => ({ value, label: REPLY_TONE_LABELS[value] }))}
        />
        <SelectField
          form={form}
          name="styleLength"
          label="Length"
          noneLabel="As the agent"
          options={REPLY_LENGTHS.map((value) => ({ value, label: REPLY_LENGTH_LABELS[value] }))}
        />
        <SelectField
          form={form}
          name="styleFormat"
          label="Write as"
          noneLabel="As the agent"
          options={REPLY_FORMATS.map((value) => ({ value, label: REPLY_FORMAT_LABELS[value] }))}
        />
        <SelectField
          form={form}
          name="styleLanguage"
          label="Reply language"
          noneLabel="As the agent"
          options={REPLY_LANGUAGES.map((value) => ({
            value,
            label: REPLY_LANGUAGE_LABELS[value],
          }))}
        />
        <SelectField
          form={form}
          name="styleSpelling"
          label="Spelling"
          noneLabel="As the agent"
          options={REPLY_SPELLINGS.map((value) => ({
            value,
            label: REPLY_SPELLING_LABELS[value],
          }))}
        />
        <SelectField
          form={form}
          name="styleEmoji"
          label="Emoji"
          noneLabel="As the agent"
          options={REPLY_EMOJI.map((value) => ({ value, label: REPLY_EMOJI_LABELS[value] }))}
        />
        <SelectField
          form={form}
          name="styleDateFormat"
          label="Date formats"
          noneLabel="As the agent"
          options={REPLY_DATE_FORMATS.map((value) => ({
            value,
            label: REPLY_DATE_FORMAT_LABELS[value],
          }))}
        />
        <TextField
          form={form}
          name="styleSignOff"
          label="Email sign-off (optional)"
          placeholder="As the agent"
        />
        <TextField
          form={form}
          name="styleInstructions"
          label="How to respond in this step (optional)"
          rows={3}
          hint="Added to the agent’s own guidance for this step only."
        />
        <TextField
          form={form}
          name="styleWordsToUse"
          label="Words and phrases to use (optional)"
          rows={3}
          hint={`One per line, up to ${REPLY_STYLE_LIMITS.wordsMax}. Added to the agent’s list for this step.`}
        />
        <TextField
          form={form}
          name="styleWordsToAvoid"
          label="Words and phrases to avoid (optional)"
          rows={3}
          hint={`One per line, up to ${REPLY_STYLE_LIMITS.wordsMax}. Added to the agent’s list for this step.`}
        />
        <TextField
          form={form}
          name="styleExamples"
          label="Example replies (optional)"
          rows={5}
          hint={`Up to ${REPLY_STYLE_LIMITS.examplesMax}, with a line of --- between them. They replace the agent’s examples for this step and only show the style.`}
        />
      </FormSection>
      <StepAdvanced form={form} props={props} />
    </FormFrame>
  );
}

function KnowledgeInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('knowledge', props);
  const error = form.formState.errors.sourceIds?.message;
  return (
    <FormFrame readOnly={props.readOnly}>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-1.5 font-medium text-sm leading-none">Sources</legend>
        {catalog.knowledgeSources.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">
            No knowledge sources in this workspace.
          </p>
        ) : (
          <Controller
            control={form.control}
            name="sourceIds"
            render={({ field }) => (
              <>
                {catalog.knowledgeSources.map((source) => {
                  const checked = field.value.includes(source.id);
                  const boxId = `ks-${props.node.id}-${source.id}`;
                  return (
                    <div key={source.id} className="flex items-center gap-2">
                      <Checkbox
                        id={boxId}
                        checked={checked}
                        disabled={props.readOnly}
                        onCheckedChange={(next) =>
                          field.onChange(
                            next === true
                              ? [...field.value, source.id]
                              : field.value.filter((id) => id !== source.id),
                          )
                        }
                      />
                      <Label htmlFor={boxId} className="font-normal">
                        {source.name}
                      </Label>
                    </div>
                  );
                })}
              </>
            )}
          />
        )}
        {error ? <p className="text-[12px] text-danger">{error}</p> : null}
      </fieldset>
      <TemplateField form={form} name="query" label="Query" mono hint={TEMPLATE_HINT} />
      <TextField form={form} name="topK" label="Chunks to return" type="number" placeholder="3" />
    </FormFrame>
  );
}

function ConditionInspector(props: InspectorProps) {
  const { draft } = props.context;
  const [form] = useStepForm('condition', props, ['stepNodeId', 'op']);
  const values = form.watch();
  const sources = upstreamSteps(draft, props.node.id);
  const source = draft.nodes.find((n) => n.id === values.stepNodeId);
  const hints = decisionHints(draft, values.stepNodeId);
  const options = sources.map((n) => ({ value: n.id, label: n.name }));
  if (values.stepNodeId !== '' && !sources.some((n) => n.id === values.stepNodeId)) {
    options.push({ value: values.stepNodeId, label: source?.name ?? values.stepNodeId });
  }
  return (
    <FormFrame readOnly={props.readOnly}>
      <SelectField
        form={form}
        name="stepNodeId"
        label="When the output of"
        placeholder="Choose a step"
        options={options}
        hint={
          sources.length > 0
            ? 'Only steps that run before this one are listed.'
            : 'Connect a step above this condition first.'
        }
      />
      <TextField form={form} name="field" label="Field" mono placeholder="decision" />
      <SelectField form={form} name="op" label="Comparison" options={CONDITION_OP_OPTIONS} />
      <TextField
        form={form}
        name="value"
        label="Value"
        mono
        hint={
          [
            values.op === 'in' ? 'Comma separated.' : null,
            hints.length > 0 ? `Possible values: ${hints.join(', ')}` : null,
          ]
            .filter(Boolean)
            .join(' ') || undefined
        }
      />
      {source ? (
        <p className="break-all rounded-md bg-muted px-2.5 py-2 font-mono text-[12px]">
          {conditionPreview(source.name, values as StepForms['condition'])}
        </p>
      ) : null}
    </FormFrame>
  );
}

function DelayInspector(props: InspectorProps) {
  const [form] = useStepForm('delay', props);
  return (
    <FormFrame readOnly={props.readOnly}>
      <TextField
        form={form}
        name="duration"
        label="Wait for"
        mono
        placeholder="15m, 2h, until arrival - 3d"
        hint="Durable: survives deploys and restarts."
      />
    </FormFrame>
  );
}

function WaitInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('wait', props, ['match', 'timeout']);
  const listId = useId();
  return (
    <FormFrame readOnly={props.readOnly}>
      <TextField
        form={form}
        name="event"
        label="Event to wait for"
        mono
        placeholder="maintenance.dispatch.confirmed"
        list={listId}
      />
      <EventNames id={listId} names={eventNameSuggestions(catalog)} />
      <SelectField
        form={form}
        name="match"
        label="Match on"
        options={withCurrent(WAIT_MATCH_OPTIONS, form.watch('match'))}
      />
      <SelectField
        form={form}
        name="timeout"
        label="Time out after"
        options={withCurrent(WAIT_TIMEOUT_OPTIONS, form.watch('timeout'), humanDuration)}
        hint="This is how agents and flows await each other’s replies."
      />
    </FormFrame>
  );
}

function ApprovalInspector(props: InspectorProps) {
  const [form] = useStepForm('approval', props, ['role', 'sla']);
  const fields = form.watch('fields');
  const fieldProblems = approvalFieldErrors(
    cfgFromForm('approval', form.getValues(), props.node.cfg),
  );
  return (
    <FormFrame readOnly={props.readOnly}>
      <TemplateField form={form} name="title" label="Title in the inbox" hint={TEMPLATE_HINT} />
      <TemplateField
        form={form}
        name="details"
        label="Details for the approver"
        rows={4}
        hint="Optional. Facts and reasoning shown under the title, such as the booking and the agent's note."
      />
      <FormSection title="Fields the approver can change">
        <Controller
          control={form.control}
          name="fields"
          render={({ field }) => (
            <ApprovalFieldsEditor
              fields={fields}
              errors={fieldProblems}
              readOnly={props.readOnly}
              onChange={field.onChange}
            />
          )}
        />
      </FormSection>
      <SelectField form={form} name="role" label="Who can decide" options={APPROVAL_ROLE_OPTIONS} />
      <SelectField
        form={form}
        name="sla"
        label="SLA"
        options={withCurrent(SLA_OPTIONS, form.watch('sla'), humanDuration)}
      />
      <Alert variant="info">
        <Inbox aria-hidden="true" />
        <AlertDescription>
          <span>
            Appears in the in-platform approvals inbox with the agent’s recommendation, the details
            and the fields. Later steps read the approved values. Both branches are optional; with
            no <code className="font-mono">rejected</code> branch the run ends as rejected.
          </span>
        </AlertDescription>
      </Alert>
    </FormFrame>
  );
}

function EmitInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('emit', props);
  const listId = useId();
  const event = form.watch('event');
  const listeners = emitListeners(catalog, event);
  const names = [
    ...listeners.flows.map((f) => f.name),
    ...listeners.agents.map((name) => `${name} (agent)`),
  ];
  return (
    <FormFrame readOnly={props.readOnly}>
      <TextField
        form={form}
        name="event"
        label="Event name"
        mono
        placeholder="guest.reply.requested"
        list={listId}
        hint={
          event.trim() === ''
            ? undefined
            : names.length > 0
              ? `Will trigger: ${names.join(', ')}`
              : 'Nothing listens to this event yet.'
        }
      />
      <EventNames id={listId} names={eventNameSuggestions(catalog)} />
      <TextField form={form} name="topic" label="Topic (added to payload)" mono />
      <KeyValueField
        form={form}
        name={'data' as Path<StepForms['emit']>}
        label="Data"
        keyLabel="Field"
        addLabel="Add field"
        readOnly={props.readOnly}
      />
      <p className="text-[12px] text-muted-foreground">
        Carries the run’s correlation ID and adds 1 to the hop count, so the gateway can stop loops.
      </p>
    </FormFrame>
  );
}

/** How to write a list or an object argument (D-221): JSON, or a template whose value is one. */
const MCP_JSON_HINTS: Readonly<Record<string, string>> = {
  array: 'A list as JSON, like ["open", "closed"]',
  object: 'An object as JSON, like {"name": "Sam"}',
};

/** T7.10: a tool of a connected MCP server, one template field per argument of its schema. */
function McpInspector(props: InspectorProps) {
  const catalog = catalogOf(props);
  const [form] = useStepForm('mcp', props);
  const contract = typeof props.node.cfg.contract === 'string' ? props.node.cfg.contract : '';
  const tool = catalog.mcpTools?.find((t) => t.contract === contract);
  // D-225: arguments an admin locked are set on every call, so the step cannot set them.
  const { editable: args, locked } = mcpStepArguments(props.node.cfg, tool?.lockedArguments);
  return (
    <FormFrame readOnly={props.readOnly}>
      <div className="flex flex-col gap-1">
        <span className="text-[12px] text-muted-foreground">Tool</span>
        <div className="flex flex-wrap items-center gap-2">
          <code className="font-mono text-[13px]">{contract || 'No tool'}</code>
          {tool ? <RiskBadge risk={tool.risk} /> : null}
        </div>
        {tool ? (
          <span className="text-[12px] text-muted-foreground">
            On {tool.connectionName}
            {tool.readOnly ? ', read-only' : ''}
          </span>
        ) : null}
      </div>
      {!tool && catalog.mcpTools !== undefined ? (
        <Alert variant="warning">
          <AlertDescription>
            This tool is not enabled any more. Enable it in Developers, Connections, or remove this
            step.
          </AlertDescription>
        </Alert>
      ) : null}
      {args.length === 0 && locked.length === 0 ? (
        <p className="text-[12px] text-muted-foreground">This tool takes no arguments.</p>
      ) : (
        args.map((arg) => (
          <TemplateField
            key={arg.name}
            form={form}
            name={`${MCP_ARG_PREFIX}${arg.name}` as Path<StepForms['mcp']>}
            setting={`args.${arg.name}`}
            label={arg.required ? arg.label : `${arg.label} (optional)`}
            mono
            hint={
              [
                arg.description,
                arg.options.length > 0
                  ? `${arg.type === 'array' ? 'Each one of' : 'One of'}: ${arg.options.join(', ')}`
                  : '',
                MCP_JSON_HINTS[arg.type] ?? '',
              ]
                .filter(Boolean)
                .join('. ') || TEMPLATE_HINT
            }
          />
        ))
      )}
      {locked.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] text-muted-foreground">Locked arguments</span>
          <ul className="flex flex-col gap-1">
            {locked.map((name) => (
              <li key={name} className="flex flex-wrap items-center gap-2">
                <code className="font-mono text-[13px]">{name}</code>
                <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground">
                  <Lock aria-hidden="true" className="size-3.5" />
                  Locked
                </span>
              </li>
            ))}
          </ul>
          <p className="text-[12px] text-muted-foreground">
            An admin set these in Developers, Connections. Every call uses their value, whatever
            this step sends.
          </p>
        </div>
      ) : null}
      <StepAdvanced form={form} props={props} />
      <p className="text-[12px] text-muted-foreground">
        Sends the run’s idempotency key with every attempt. Test runs only call read-only tools.
      </p>
    </FormFrame>
  );
}

// ---------------------------------------------------------------------------------------------
// Run flow and For each (D-244 to D-249)

/** One template field per input of the called flow, as `input__<name>` form fields. */
function CallInputFields<V extends FieldValues>({
  form,
  props,
}: {
  form: UseFormReturn<V>;
  props: InspectorProps;
}) {
  const catalog = catalogOf(props);
  const flowId = typeof props.node.cfg.flowId === 'string' ? props.node.cfg.flowId : '';
  const flow = catalog.flows.find((f) => f.id === flowId);
  const inputs = callInputs(props.node.cfg, flow);
  if (flowId === '') return null;
  return (
    <fieldset className="flex min-w-0 flex-col gap-3 border-t pt-3">
      <legend className="float-left mb-1 w-full font-medium text-sm">Inputs</legend>
      {inputs.length === 0 ? (
        <p className="clear-both text-[12.5px] text-muted-foreground">
          {flow?.inputs === null
            ? 'This flow cannot be run by a step.'
            : 'This flow takes no inputs.'}
        </p>
      ) : (
        <div className="clear-both flex flex-col gap-3">
          {inputs.map((input) => (
            <TemplateField
              key={input.name}
              form={form}
              name={`${CALL_INPUT_PREFIX}${input.name}` as Path<V>}
              setting={`input.${input.name}`}
              label={input.required ? input.label : `${input.label} (optional)`}
              mono
              hint={
                input.known
                  ? input.description || TEMPLATE_HINT
                  : 'The flow no longer takes this input. Clear it.'
              }
            />
          ))}
        </div>
      )}
    </fieldset>
  );
}

/** The called flow's picker, with a link to open it. */
function CallFlowField<V extends FieldValues>({
  form,
  props,
}: {
  form: UseFormReturn<V>;
  props: InspectorProps;
}) {
  const catalog = catalogOf(props);
  const flowId = (form.watch('flowId' as Path<V>) as string | undefined) ?? '';
  const options = callTargetOptions(catalog, flowId);
  return (
    <SelectField
      form={form}
      name={'flowId' as Path<V>}
      label="Flow to run"
      placeholder="Choose a flow"
      options={options}
      hint={
        options.length === 0 ? (
          'No flows can be run yet. Give a flow a “Called by a flow” or contract trigger.'
        ) : flowId !== '' ? (
          <Link
            className="text-primary underline underline-offset-4"
            href={`${catalog.base}/flows/${encodeURIComponent(flowId)}`}
          >
            Open flow
          </Link>
        ) : (
          'Flows with a “Called by a flow” or contract trigger.'
        )
      }
    />
  );
}

/** D-244: start another flow as a child run, and wait for it or carry on. */
function SubflowInspector(props: InspectorProps) {
  const [form] = useStepForm('subflow', props, ['flowId', 'mode', 'onFailure']);
  const mode = form.watch('mode');
  return (
    <FormFrame readOnly={props.readOnly}>
      <CallFlowField form={form} props={props} />
      <CallInputFields form={form} props={props} />
      <SelectField
        form={form}
        name="mode"
        label="Then"
        options={SUBFLOW_MODE_OPTIONS}
        hint={
          mode === 'detach'
            ? 'The flow runs on its own. This step outputs its run ID only.'
            : 'The run waits, holding no compute, and the wait counts towards its timeout.'
        }
      />
      {mode === 'detach' ? null : (
        <SelectField
          form={form}
          name="onFailure"
          label="If it fails"
          options={CHILD_FAILURE_OPTIONS}
          hint="Carry on puts its status and error in this step’s output, for a condition to read."
        />
      )}
      <p className="text-[12px] text-muted-foreground">
        Runs the flow’s published version with this run’s correlation ID. Test runs start test runs.
      </p>
    </FormFrame>
  );
}

/** D-247: run another flow once per item of a list, and wait for all of them. */
function ForeachInspector(props: InspectorProps) {
  const [form] = useStepForm('foreach', props, ['flowId', 'onItemFailure']);
  return (
    <FormFrame readOnly={props.readOnly}>
      <TemplateField
        form={form}
        name="items"
        label="List"
        mono
        placeholder="Choose a list"
        hint="A list from the trigger or an earlier step."
      />
      <CallFlowField form={form} props={props} />
      <CallInputFields form={form} props={props} />
      <p className="text-[12px] text-muted-foreground">
        Inputs can read Each item, the list item a run is for.
      </p>
      <TextField
        form={form}
        name="concurrency"
        label="Runs at once"
        type="number"
        placeholder={String(CALL_DEFAULTS.concurrency)}
        hint={`1 to ${FLOW_LIMITS.foreachConcurrencyMax}.`}
      />
      <TextField
        form={form}
        name="maxItems"
        label="Most items"
        type="number"
        placeholder={String(CALL_DEFAULTS.maxItems)}
        hint={`A longer list fails the step before any run starts. At most ${FLOW_LIMITS.foreachItemsMax}.`}
      />
      <SelectField
        form={form}
        name="onItemFailure"
        label="If an item fails"
        options={CHILD_FAILURE_OPTIONS}
        hint="Fail this step lets running items finish and starts no more."
      />
    </FormFrame>
  );
}

/** D-278: Hand off. Reason and summary are templates; the points narrow the workspace's. */
function HandoffInspector(props: InspectorProps) {
  const [form] = useStepForm('handoff', props);
  return (
    <FormFrame readOnly={props.readOnly}>
      <TemplateField
        form={form}
        name="reason"
        label="Reason"
        hint="Why a person is needed. Shown in the bell, the Teams card and the HubSpot comment."
      />
      <TemplateField
        form={form}
        name="summary"
        label="Summary (optional)"
        rows={3}
        hint="What the person needs to know. Shown on the hand-off and in the HubSpot comment."
      />
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-[12px] text-muted-foreground">
          Points (the bell always rings)
        </legend>
        <HandoffPointField
          form={form}
          name="hubspot"
          nodeId={props.node.id}
          label="HubSpot thread"
          readOnly={props.readOnly}
        />
        <HandoffPointField
          form={form}
          name="teams"
          nodeId={props.node.id}
          label="Microsoft Teams"
          readOnly={props.readOnly}
        />
      </fieldset>
      <Alert variant="info">
        <Inbox aria-hidden="true" />
        <AlertDescription>
          <span>
            Uses the hand-off rules in Settings. Agents stop replying to the conversation until
            someone gives it back on the Hand-offs page.
          </span>
        </AlertDescription>
      </Alert>
    </FormFrame>
  );
}

function HandoffPointField({
  form,
  name,
  nodeId,
  label,
  readOnly,
}: {
  form: UseFormReturn<StepForms['handoff']>;
  name: 'hubspot' | 'teams';
  nodeId: string;
  label: string;
  readOnly: boolean | undefined;
}) {
  const id = `handoff-${name}-${nodeId}`;
  return (
    <div className="flex items-center gap-2">
      <Controller
        control={form.control}
        name={name}
        render={({ field }) => (
          <Checkbox
            id={id}
            checked={field.value === true}
            disabled={readOnly}
            onCheckedChange={(next) => field.onChange(next === true)}
          />
        )}
      />
      <Label htmlFor={id} className="font-normal">
        {label}
      </Label>
    </div>
  );
}

/**
 * D-309: Jev decision. The data Jev decides on (a template), the questions, and optionally the
 * question that routes the run: yes or no (with the probability a yes needs) or one output per
 * option plus Other. A score cannot route.
 */
function JevInspector(props: InspectorProps) {
  const [form] = useStepForm('jev', props, ['router']);
  const questions = form.watch('questions');
  const router = form.watch('router');
  const routed = questions.find((q) => q.name === router);
  const problems = jevQuestionErrors(cfgFromForm('jev', form.getValues(), props.node.cfg));
  const choices = jevRouterChoices(questions);
  if (router !== '' && !choices.some((c) => c.value === router)) {
    choices.push({ value: router, label: router });
  }
  return (
    <FormFrame readOnly={props.readOnly}>
      <TemplateField
        form={form}
        name="state"
        label="Data for Jev"
        rows={2}
        mono
        hint="What Jev reads to answer, usually the event's data. Only what you choose here is sent to TypeSafe."
      />
      <FormSection title="Questions">
        <Controller
          control={form.control}
          name="questions"
          render={({ field }) => (
            <ol className="grid gap-3">
              {questions.map((q, i) => {
                const label = `Question ${i + 1}`;
                return (
                  <li key={q.key} className="grid gap-2 rounded-[10px] border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11.5px] text-muted-foreground">{label}</span>
                      {props.readOnly ? null : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove ${label.toLowerCase()}`}
                          disabled={questions.length <= 1}
                          onClick={() => field.onChange(questions.filter((_, j) => j !== i))}
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                    <JevQuestionFields
                      value={q}
                      label={label}
                      instructionsSetting={`questions.${i}.instructions`}
                      errorOf={(part) => problems[`${i}.${part}`]}
                      readOnly={props.readOnly}
                      compact
                      onChange={(next) =>
                        field.onChange(questions.map((old, j) => (j === i ? next : old)))
                      }
                    />
                  </li>
                );
              })}
            </ol>
          )}
        />
        {props.readOnly ? null : (
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={questions.length >= JEV_API_LIMITS.questionsMax}
              onClick={() =>
                form.setValue('questions', [...questions, newJevStepQuestion(questions)], {
                  shouldDirty: true,
                  shouldValidate: true,
                })
              }
            >
              <Plus aria-hidden="true" />
              Add question
            </Button>
          </div>
        )}
      </FormSection>
      <SelectField
        form={form}
        name="router"
        label="Route on"
        noneLabel="Nothing, carry on"
        options={choices}
        hint={
          routed?.type === 'choice'
            ? 'One output per option, plus Other when Jev picks none of them.'
            : routed?.type === 'noul'
              ? 'Yes when Jev is at least this sure, otherwise No.'
              : 'Read the answers in later steps with Insert value, or route on one question.'
        }
      />
      {routed?.type === 'noul' ? (
        <TextField
          form={form}
          name="routerAtLeast"
          label="Yes needs at least (%)"
          type="number"
          placeholder="50"
        />
      ) : null}
      <StepAdvanced form={form} props={props} />
    </FormFrame>
  );
}

/** The built-in inspector forms, by step type. */
const BUILTIN_INSPECTORS = {
  trigger: TriggerInspector,
  record: RecordInspector,
  http: HttpInspector,
  message: MessageInspector,
  code: CodeInspector,
  agent: AgentInspector,
  knowledge: KnowledgeInspector,
  condition: ConditionInspector,
  delay: DelayInspector,
  wait: WaitInspector,
  approval: ApprovalInspector,
  emit: EmitInspector,
  mcp: McpInspector,
  subflow: SubflowInspector,
  foreach: ForeachInspector,
  handoff: HandoffInspector,
  jev: JevInspector,
} as const;

/** Attaches the built-in forms to their step types (idempotent). */
export function registerBuiltinInspectors(registry: NodeTypeRegistry = nodeTypes): void {
  for (const [type, inspector] of Object.entries(BUILTIN_INSPECTORS)) {
    if (registry.get(type)?.inspector !== inspector) registry.setInspector(type, inspector);
  }
}
