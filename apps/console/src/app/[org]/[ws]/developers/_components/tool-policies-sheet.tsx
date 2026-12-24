'use client';

// Developers > Connections: the policies of one enabled MCP tool (D-223 to D-228). Four sections:
// Redaction (allow-list, field rules picked from the tool's output schema, built-in and custom
// patterns, each for everyone or for the agent only, with a preview on a pasted sample or a live
// call of a read-only tool), Locked arguments, Caching (read-only tools) and Limits. The whole
// policy is saved at once and recorded on the ledger. The preview's raw result stays in this
// component's memory: it is never saved. Owners and admins only.

import {
  MCP_CACHE_CHOICES,
  MCP_TOOL_POLICY_COPY,
  MCP_TOOL_POLICY_LIMITS,
  type McpConnectionView,
  type McpRedactionPreview,
  type McpToolView,
  outputSchemaPaths,
  REDACTION_ACTION_LABELS,
  REDACTION_ACTIONS,
  REDACTION_AUDIENCE_LABELS,
  REDACTION_AUDIENCES,
  REDACTION_BUILTIN_LABELS,
  REDACTION_BUILTINS,
  type RedactionAction,
  type RedactionAudience,
  type RedactionBuiltin,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  Checkbox,
  Input,
  JsonView,
  Label,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Switch,
  Tabs,
  TabsContent,
  TabsCount,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from '@weir/ui';
import { CircleX, Eye, Info, Loader2, Lock, Plus, TriangleAlert, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import {
  previewMcpToolRedactionAction,
  updateMcpToolPolicyAction,
} from '../../../../../actions/mcp-connections';
import type { TenantParams } from '../../../../../server/tenant-context';
import {
  argumentsOf,
  type BuiltinRow,
  type CustomRow,
  cacheLabel,
  type Draft,
  draftFrom,
  type Errors,
  type FieldRow,
  inputFrom,
  type LockRow,
  lockText,
  type PathRow,
  patternOrder,
  type RuleBase,
  rowKey,
  ruleBase,
  type Tab,
  tabOf,
} from './tool-policy-form';

const L = MCP_TOOL_POLICY_LIMITS;

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

/** Props an input takes to show its error: aria-invalid and the error's id. */
const invalid = (errors: Errors, key: string, errorId: string) =>
  errors[key]
    ? { 'aria-invalid': true as const, 'aria-describedby': errorId }
    : { 'aria-invalid': undefined };

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="grid gap-3 border-t pt-4 first:border-t-0 first:pt-0">
      <div className="grid gap-1">
        <h3 className="font-semibold text-[14px]">{title}</h3>
        {description ? <p className="text-[12.5px] text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** Action, characters kept and audience of one rule, on one line. */
function RuleControls({
  row,
  at,
  label,
  errors,
  idBase,
  disabled,
  onChange,
}: {
  row: RuleBase;
  at: string;
  label: string;
  errors: Errors;
  idBase: string;
  disabled: boolean;
  onChange: (next: Partial<RuleBase>) => void;
}) {
  const keepError = `${idBase}-keep-error`;
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={row.action}
          disabled={disabled}
          onValueChange={(value) => onChange({ action: value as RedactionAction })}
        >
          <SelectTrigger size="sm" className="w-[210px]" aria-label={`Action of ${label}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REDACTION_ACTIONS.map((action) => (
              <SelectItem key={action} value={action}>
                {REDACTION_ACTION_LABELS[action]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {row.action === 'last' ? (
          <Input
            type="number"
            inputMode="numeric"
            min={L.keepMin}
            max={L.keepMax}
            className="h-8 w-[72px]"
            aria-label={`Characters kept by ${label}`}
            value={row.keep}
            disabled={disabled}
            onChange={(event) => onChange({ keep: event.target.value })}
            {...invalid(errors, `${at}.keep`, keepError)}
          />
        ) : null}
        <Select
          value={row.audience}
          disabled={disabled}
          onValueChange={(value) => onChange({ audience: value as RedactionAudience })}
        >
          <SelectTrigger size="sm" className="w-[140px]" aria-label={`Who ${label} applies for`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {REDACTION_AUDIENCES.map((audience) => (
              <SelectItem key={audience} value={audience}>
                {REDACTION_AUDIENCE_LABELS[audience]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <FieldError id={keepError} message={errors[`${at}.keep`]} />
    </div>
  );
}

function RemoveButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-8"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <X aria-hidden="true" />
    </Button>
  );
}

export function ToolPoliciesSheet({
  params,
  tool,
  open,
  onClose,
  onSaved,
}: {
  params: TenantParams;
  tool: McpToolView;
  open: boolean;
  onClose: () => void;
  onSaved: (connection: McpConnectionView) => void;
}) {
  const id = useId();
  const args = useMemo(() => argumentsOf(tool.inputSchema), [tool.inputSchema]);
  const paths = useMemo(() => outputSchemaPaths(tool.outputSchema), [tool.outputSchema]);
  const readOnly = tool.annotations.readOnlyHint === true;
  const [initial] = useState(() => draftFrom(tool, args));
  const [draft, setDraft] = useState<Draft>(initial);
  const [tab, setTab] = useState<Tab>('redaction');
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'preview' | null>(null);
  const [source, setSource] = useState<'sample' | 'call'>('sample');
  const [sample, setSample] = useState('');
  const [sampleArgs, setSampleArgs] = useState('{}');
  const [preview, setPreview] = useState<McpRedactionPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [shown, setShown] = useState<RedactionAudience>('everyone');
  const pathsId = `${id}-paths`;

  const edit = (next: Partial<Draft>, cleared?: string) => {
    setDraft((current) => ({ ...current, ...next }));
    if (cleared) {
      setErrors((current) => {
        const rest = Object.fromEntries(
          Object.entries(current).filter(
            ([key]) => key !== cleared && !key.startsWith(`${cleared}.`),
          ),
        );
        return Object.keys(rest).length === Object.keys(current).length ? current : rest;
      });
    }
  };

  const lockedNow = args.filter((arg) => draft.locks[arg.name]?.on).map((arg) => arg.name);
  const lockedBefore = args.filter((arg) => initial.locks[arg.name]?.on).map((arg) => arg.name);
  const locksChanged =
    lockedNow.join('\u0000') !== lockedBefore.join('\u0000') ||
    lockedNow.some((name) => draft.locks[name]?.value !== initial.locks[name]?.value);
  const fieldsChange = lockedNow.join('\u0000') !== lockedBefore.join('\u0000');

  function showErrors(next: Errors, message: string | null) {
    setErrors(next);
    setFormError(message);
    const first = Object.keys(next).find((key) => key !== 'form');
    if (first) setTab(tabOf(first));
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document
          .getElementById(`${id}-body`)
          ?.querySelector<HTMLElement>('[aria-invalid="true"]')
          ?.focus(),
      ),
    );
  }

  async function save() {
    const built = inputFrom(draft, args);
    if (Object.keys(built.errors).length > 0) {
      showErrors(built.errors, 'Some settings need fixing. They are marked below.');
      return;
    }
    setBusy('save');
    const result = await updateMcpToolPolicyAction(
      params,
      tool.connectionId,
      tool.name,
      built.input,
    );
    setBusy(null);
    if (!result.ok) {
      const { form, ...fields } = result.fields ?? {};
      showErrors(
        fields,
        form ??
          (Object.keys(fields).length > 0
            ? 'Some settings need fixing. They are marked below.'
            : result.error),
      );
      return;
    }
    onSaved(result.value);
    toast.success('Policies saved', {
      description: fieldsChange
        ? `Recorded on the ledger. ${tool.contractName} has a new version without the locked arguments.`
        : 'Recorded on the ledger.',
    });
  }

  async function runPreview() {
    const built = inputFrom(draft, args);
    const ruleErrors = Object.fromEntries(
      Object.entries(built.errors).filter(([key]) => key.startsWith('redaction')),
    );
    if (Object.keys(ruleErrors).length > 0) {
      showErrors(ruleErrors, 'Some rules need fixing before the preview. They are marked below.');
      return;
    }
    setBusy('preview');
    setPreviewError(null);
    const result = await previewMcpToolRedactionAction(params, tool.connectionId, tool.name, {
      redaction: built.input.redaction,
      ...(built.input.locks ? { locks: built.input.locks } : {}),
      ...(source === 'sample' ? { sample } : { args: sampleArgs }),
    });
    setBusy(null);
    if (!result.ok) {
      const { form, sample: sampleError, args: argsError, ...rules } = result.fields ?? {};
      setErrors((current) => ({
        ...current,
        ...rules,
        ...(sampleError ? { sample: sampleError } : {}),
        ...(argsError ? { args: argsError } : {}),
      }));
      setPreview(null);
      setPreviewError(
        sampleError || argsError
          ? null
          : (form ??
              (Object.keys(rules).length > 0
                ? 'Some rules need fixing before the preview. They are marked above.'
                : result.error)),
      );
      return;
    }
    if (!result.value.ok) {
      setPreview(null);
      setPreviewError(result.value.message);
      return;
    }
    setPreview(result.value.preview);
  }

  const disabled = busy !== null;
  const ruleCount = draft.fields.length + patternOrder(draft).length + (draft.allowOn ? 1 : 0);
  const order = patternOrder(draft);
  const patternIndex = (
    entry: { kind: 'builtin'; builtin: RedactionBuiltin } | { kind: 'custom'; key: string },
  ) =>
    order.findIndex((o) =>
      entry.kind === 'builtin'
        ? o.kind === 'builtin' && o.builtin === entry.builtin
        : o.kind === 'custom' && o.row.key === entry.key,
    );

  const pathInput = (row: PathRow, key: string, label: string, onPath: (path: string) => void) => (
    <Input
      className="h-8 min-w-0 flex-1 font-mono"
      aria-label={label}
      placeholder="bookings[*].guest.phone"
      list={paths.length > 0 ? pathsId : undefined}
      autoComplete="off"
      value={row.path}
      disabled={disabled}
      onChange={(event) => onPath(event.target.value)}
      {...invalid(errors, key, `${id}-${key}-error`)}
    />
  );

  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <SheetContent className="sm:max-w-[880px]">
        <SheetHeader>
          <SheetTitle>Policies for {tool.title}</SheetTitle>
          <SheetDescription>
            <span className="font-mono">{tool.contractName}</span>. Every saved change is recorded
            on the ledger, without any value from results.
          </SheetDescription>
        </SheetHeader>
        <SheetBody id={`${id}-body`} className="grid content-start gap-4">
          {tool.policyUnreadable ? (
            <Alert variant="warning">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription>
                The saved policies can’t be read, so calls to this tool are refused. Set them again
                and save to start calling it.
              </AlertDescription>
            </Alert>
          ) : null}
          {paths.length > 0 ? (
            <datalist id={pathsId}>
              {paths.map((path) => (
                <option key={path} value={path} />
              ))}
            </datalist>
          ) : null}
          <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
            <TabsList aria-label="Policies">
              <TabsTrigger value="redaction">
                Redaction{ruleCount > 0 ? <TabsCount>{ruleCount}</TabsCount> : null}
              </TabsTrigger>
              <TabsTrigger value="locks">
                Locked arguments
                {lockedNow.length > 0 ? <TabsCount>{lockedNow.length}</TabsCount> : null}
              </TabsTrigger>
              <TabsTrigger value="caching">Caching</TabsTrigger>
              <TabsTrigger value="limits">Limits</TabsTrigger>
            </TabsList>

            <TabsContent value="redaction" className="grid gap-5 pt-4">
              <p className="text-[13px] text-muted-foreground">
                Hide values in this tool’s results without changing the MCP server. Rules for
                everyone apply before anyone sees the result: run steps, the ledger and the agent
                all get the redacted result. Rules for the agent only keep the value in the run, but
                the model never reads it.
              </p>

              <Section
                title="Only return these fields"
                description="An allow-list: everything else is removed, so fields the server adds later stay hidden. Rules below apply to what is left."
              >
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <Switch
                      id={`${id}-allow`}
                      checked={draft.allowOn}
                      disabled={disabled}
                      onCheckedChange={(checked) => edit({ allowOn: checked }, 'redaction.allow')}
                    />
                    <Label htmlFor={`${id}-allow`}>Use an allow-list</Label>
                  </div>
                  {draft.allowOn ? (
                    <Select
                      value={draft.allowAudience}
                      disabled={disabled}
                      onValueChange={(value) => edit({ allowAudience: value as RedactionAudience })}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-[140px]"
                        aria-label="Who the allow-list applies for"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {REDACTION_AUDIENCES.map((audience) => (
                          <SelectItem key={audience} value={audience}>
                            {REDACTION_AUDIENCE_LABELS[audience]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                </div>
                {draft.allowOn ? (
                  <div className="grid gap-2">
                    {draft.allowPaths.map((row, i) => {
                      const key = `redaction.allow.paths.${i}`;
                      return (
                        <div key={row.key} className="grid gap-1">
                          <div className="flex items-center gap-2">
                            {pathInput(row, key, `Allowed path ${i + 1}`, (path) =>
                              edit(
                                {
                                  allowPaths: draft.allowPaths.map((r) =>
                                    r.key === row.key ? { ...r, path } : r,
                                  ),
                                },
                                key,
                              ),
                            )}
                            <RemoveButton
                              label={`Remove allowed path ${i + 1}`}
                              disabled={disabled || draft.allowPaths.length === 1}
                              onClick={() =>
                                edit(
                                  { allowPaths: draft.allowPaths.filter((r) => r.key !== row.key) },
                                  'redaction.allow',
                                )
                              }
                            />
                          </div>
                          <FieldError id={`${id}-${key}-error`} message={errors[key]} />
                        </div>
                      );
                    })}
                    <FieldError
                      id={`${id}-allow-error`}
                      message={errors['redaction.allow.paths'] ?? errors['redaction.allow']}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="w-fit"
                      disabled={disabled || draft.allowPaths.length >= L.allowPathsMax}
                      onClick={() =>
                        edit({ allowPaths: [...draft.allowPaths, { key: rowKey(), path: '' }] })
                      }
                    >
                      <Plus aria-hidden="true" />
                      Add path
                    </Button>
                  </div>
                ) : null}
              </Section>

              <Section
                title="Field rules"
                description={
                  paths.length > 0
                    ? 'Pick a path from the tool’s output schema or type one. [*] means every item of a list, for example bookings[*].guest.phone.'
                    : 'This tool does not describe its results, so type the path, for example bookings[*].guest.phone. [*] means every item of a list.'
                }
              >
                {draft.fields.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">No field rules.</p>
                ) : (
                  <ul className="grid gap-3">
                    {draft.fields.map((row, i) => {
                      const at = `redaction.fields.${i}`;
                      const update = (next: Partial<FieldRow>, cleared?: string) =>
                        edit(
                          {
                            fields: draft.fields.map((r) =>
                              r.key === row.key ? { ...r, ...next } : r,
                            ),
                          },
                          cleared,
                        );
                      return (
                        <li key={row.key} className="grid gap-1.5 rounded-lg border p-3">
                          <div className="flex items-center gap-2">
                            {pathInput(row, `${at}.path`, `Path of field rule ${i + 1}`, (path) =>
                              update({ path }, `${at}.path`),
                            )}
                            <RemoveButton
                              label={`Remove field rule ${i + 1}`}
                              disabled={disabled}
                              onClick={() =>
                                edit(
                                  { fields: draft.fields.filter((r) => r.key !== row.key) },
                                  'redaction.fields',
                                )
                              }
                            />
                          </div>
                          <FieldError
                            id={`${id}-${at}.path-error`}
                            message={errors[`${at}.path`]}
                          />
                          <RuleControls
                            row={row}
                            at={at}
                            label={`field rule ${i + 1}`}
                            errors={errors}
                            idBase={`${id}-${at}`}
                            disabled={disabled}
                            onChange={(next) => update(next, `${at}.keep`)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                )}
                <FieldError id={`${id}-fields-error`} message={errors['redaction.fields']} />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  disabled={disabled || draft.fields.length >= L.fieldRulesMax}
                  onClick={() =>
                    edit({
                      fields: [...draft.fields, { key: rowKey(), path: '', ...ruleBase() }],
                    })
                  }
                >
                  <Plus aria-hidden="true" />
                  Add field rule
                </Button>
              </Section>

              <Section
                title="Patterns in every text value"
                description="Applied to every piece of text in the result, wherever it is."
              >
                <ul className="grid gap-2">
                  {REDACTION_BUILTINS.map((builtin) => {
                    const row = draft.builtins[builtin];
                    const index = patternIndex({ kind: 'builtin', builtin });
                    const at = `redaction.patterns.${index}`;
                    const update = (next: Partial<BuiltinRow>) =>
                      edit(
                        { builtins: { ...draft.builtins, [builtin]: { ...row, ...next } } },
                        'redaction.patterns',
                      );
                    return (
                      <li
                        key={builtin}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="flex items-center gap-2">
                          <Checkbox
                            id={`${id}-${builtin}`}
                            checked={row.on}
                            disabled={disabled}
                            onCheckedChange={(checked) => update({ on: checked === true })}
                          />
                          <Label htmlFor={`${id}-${builtin}`}>
                            {REDACTION_BUILTIN_LABELS[builtin]}
                          </Label>
                        </div>
                        {row.on ? (
                          <RuleControls
                            row={row}
                            at={at}
                            label={REDACTION_BUILTIN_LABELS[builtin]}
                            errors={errors}
                            idBase={`${id}-${builtin}`}
                            disabled={disabled}
                            onChange={update}
                          />
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {draft.customs.length > 0 ? (
                  <ul className="grid gap-3">
                    {draft.customs.map((row, i) => {
                      const at = `redaction.patterns.${patternIndex({ kind: 'custom', key: row.key })}`;
                      const update = (next: Partial<CustomRow>, cleared?: string) =>
                        edit(
                          {
                            customs: draft.customs.map((r) =>
                              r.key === row.key ? { ...r, ...next } : r,
                            ),
                          },
                          cleared,
                        );
                      const label = `custom pattern ${i + 1}`;
                      return (
                        <li key={row.key} className="grid gap-1.5 rounded-lg border p-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              className="h-8 w-[180px]"
                              aria-label={`Name of ${label}`}
                              placeholder="Booking reference"
                              value={row.name}
                              maxLength={L.patternNameMax}
                              disabled={disabled}
                              onChange={(event) =>
                                update({ name: event.target.value }, `${at}.name`)
                              }
                              {...invalid(errors, `${at}.name`, `${id}-${at}.name-error`)}
                            />
                            <Input
                              className="h-8 min-w-0 flex-1 font-mono"
                              aria-label={`Regular expression of ${label}`}
                              placeholder="NQG-[0-9]{6}"
                              value={row.regex}
                              maxLength={L.patternMax}
                              disabled={disabled}
                              onChange={(event) =>
                                update({ regex: event.target.value }, `${at}.regex`)
                              }
                              {...invalid(errors, `${at}.regex`, `${id}-${at}.regex-error`)}
                            />
                            <RemoveButton
                              label={`Remove ${label}`}
                              disabled={disabled}
                              onClick={() =>
                                edit(
                                  { customs: draft.customs.filter((r) => r.key !== row.key) },
                                  'redaction.patterns',
                                )
                              }
                            />
                          </div>
                          <FieldError
                            id={`${id}-${at}.name-error`}
                            message={errors[`${at}.name`]}
                          />
                          <FieldError
                            id={`${id}-${at}.regex-error`}
                            message={errors[`${at}.regex`]}
                          />
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <Checkbox
                                id={`${id}-${row.key}-case`}
                                checked={row.ignoreCase}
                                disabled={disabled}
                                onCheckedChange={(checked) =>
                                  update({ ignoreCase: checked === true }, `${at}.regex`)
                                }
                              />
                              <Label htmlFor={`${id}-${row.key}-case`}>Ignore case</Label>
                            </div>
                            <RuleControls
                              row={row}
                              at={at}
                              label={label}
                              errors={errors}
                              idBase={`${id}-${row.key}`}
                              disabled={disabled}
                              onChange={(next) => update(next, `${at}.keep`)}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                <FieldError id={`${id}-patterns-error`} message={errors['redaction.patterns']} />
                <p className="text-[12.5px] text-muted-foreground">
                  Custom patterns use bounded repeats such as {'{1,20}'} instead of + or *, and no
                  back-references or lookarounds, so every result is checked quickly.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  disabled={disabled || order.length >= L.patternRulesMax}
                  onClick={() =>
                    edit({
                      customs: [
                        ...draft.customs,
                        { key: rowKey(), name: '', regex: '', ignoreCase: false, ...ruleBase() },
                      ],
                    })
                  }
                >
                  <Plus aria-hidden="true" />
                  Add custom pattern
                </Button>
              </Section>

              <Section
                title="Preview"
                description="Try these rules before saving. The sample and the result are not saved, and only you see them."
              >
                {readOnly ? (
                  <RadioGroup
                    value={source}
                    onValueChange={(value) => setSource(value as 'sample' | 'call')}
                    className="flex flex-wrap gap-4"
                    aria-label="Preview with"
                  >
                    <div className="flex items-center gap-2">
                      <RadioGroupItem id={`${id}-sample`} value="sample" disabled={disabled} />
                      <Label htmlFor={`${id}-sample`}>Paste a sample result</Label>
                    </div>
                    <div className="flex items-center gap-2">
                      <RadioGroupItem id={`${id}-call`} value="call" disabled={disabled} />
                      <Label htmlFor={`${id}-call`}>Call the tool with sample arguments</Label>
                    </div>
                  </RadioGroup>
                ) : (
                  <p className="text-[12.5px] text-muted-foreground">
                    {MCP_TOOL_POLICY_COPY.previewReadOnly}
                  </p>
                )}
                {source === 'sample' || !readOnly ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-sample-text`}>Sample result (JSON)</Label>
                    <Textarea
                      id={`${id}-sample-text`}
                      className="min-h-[140px] font-mono text-[12.5px]"
                      placeholder={'{"bookings": [{"guest": {"name": "…", "phone": "…"}}]}'}
                      value={sample}
                      disabled={disabled}
                      onChange={(event) => {
                        setSample(event.target.value);
                        edit({}, 'sample');
                      }}
                      {...invalid(errors, 'sample', `${id}-sample-error`)}
                    />
                    <FieldError id={`${id}-sample-error`} message={errors.sample} />
                  </div>
                ) : (
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-args-text`}>Arguments (JSON)</Label>
                    <Textarea
                      id={`${id}-args-text`}
                      className="min-h-[90px] font-mono text-[12.5px]"
                      value={sampleArgs}
                      disabled={disabled}
                      onChange={(event) => {
                        setSampleArgs(event.target.value);
                        edit({}, 'args');
                      }}
                      {...invalid(errors, 'args', `${id}-args-error`)}
                    />
                    <p className="text-[12.5px] text-muted-foreground">
                      Locked arguments are added as they would be. The tool is called for real, so
                      use arguments that are safe to look up.
                    </p>
                    <FieldError id={`${id}-args-error`} message={errors.args} />
                  </div>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  disabled={disabled}
                  onClick={() => void runPreview()}
                >
                  {busy === 'preview' ? (
                    <Loader2 aria-hidden="true" className="animate-spin" />
                  ) : (
                    <Eye aria-hidden="true" />
                  )}
                  Preview redaction
                </Button>
                {previewError ? (
                  <Alert variant="danger">
                    <CircleX aria-hidden="true" />
                    <AlertDescription>{previewError}</AlertDescription>
                  </Alert>
                ) : null}
                {preview ? (
                  <div className="grid gap-3" aria-live="polite">
                    <p className="text-[13px]">
                      {preview.redactions.everyone === 1
                        ? '1 value redacted for everyone'
                        : `${preview.redactions.everyone} values redacted for everyone`}
                      {`, ${preview.redactions.agent} more for the agent only`}
                      {preview.live ? '. From a live call of the tool.' : '.'}
                    </p>
                    <Tabs
                      value={shown}
                      onValueChange={(value) => setShown(value as RedactionAudience)}
                    >
                      <TabsList aria-label="Redacted result for">
                        <TabsTrigger value="everyone">Runs and the ledger</TabsTrigger>
                        <TabsTrigger value="agent">What the agent reads</TabsTrigger>
                      </TabsList>
                    </Tabs>
                    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                      <JsonView label="Raw" value={preview.raw} className="max-h-[360px]" />
                      <JsonView
                        label={
                          shown === 'everyone' ? 'Redacted for everyone' : 'Redacted for the agent'
                        }
                        value={shown === 'everyone' ? preview.everyone : preview.agent}
                        className="max-h-[360px]"
                      />
                    </div>
                  </div>
                ) : null}
              </Section>
            </TabsContent>

            <TabsContent value="locks" className="grid gap-4 pt-4">
              <p className="text-[13px] text-muted-foreground">
                Fix an argument to a value. Agents and flow steps never see or set a locked
                argument: every call uses this value, whatever they send. Locking or unlocking an
                argument publishes the contract’s next version.
              </p>
              {args.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">This tool takes no arguments.</p>
              ) : (
                <ul className="grid gap-3">
                  {args.map((arg) => {
                    const row = draft.locks[arg.name] ?? { on: false, value: '' };
                    const key = `locks.${arg.name}`;
                    const errorId = `${id}-lock-${arg.name}-error`;
                    const update = (next: Partial<LockRow>) =>
                      edit({ locks: { ...draft.locks, [arg.name]: { ...row, ...next } } }, key);
                    const valueLabel = `Locked value of ${arg.name}`;
                    return (
                      <li key={arg.name} className="grid gap-2 rounded-lg border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="grid gap-0.5">
                            <span className="font-mono text-[13px]">{arg.name}</span>
                            {arg.description ? (
                              <span className="text-[12.5px] text-muted-foreground">
                                {arg.description}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-2">
                            <Switch
                              id={`${id}-lock-${arg.name}`}
                              checked={row.on}
                              disabled={disabled}
                              onCheckedChange={(checked) => update({ on: checked })}
                            />
                            <Label htmlFor={`${id}-lock-${arg.name}`} className="gap-1">
                              {row.on ? (
                                <>
                                  <Lock aria-hidden="true" className="size-3.5" />
                                  Locked
                                </>
                              ) : (
                                'Not locked'
                              )}
                            </Label>
                          </div>
                        </div>
                        {row.on ? (
                          arg.choices || arg.type === 'boolean' ? (
                            <Select
                              value={row.value}
                              disabled={disabled}
                              onValueChange={(value) => update({ value })}
                            >
                              <SelectTrigger
                                size="sm"
                                className="w-full max-w-[320px]"
                                aria-label={valueLabel}
                                {...invalid(errors, key, errorId)}
                              >
                                <SelectValue placeholder="Choose a value" />
                              </SelectTrigger>
                              <SelectContent>
                                {(arg.choices ?? [true, false]).map((choice) => (
                                  <SelectItem key={lockText(choice)} value={lockText(choice)}>
                                    {choice === true
                                      ? 'Yes'
                                      : choice === false
                                        ? 'No'
                                        : lockText(choice)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Input
                              className="h-8 font-mono"
                              aria-label={valueLabel}
                              inputMode={
                                arg.type === 'number' || arg.type === 'integer'
                                  ? 'decimal'
                                  : undefined
                              }
                              placeholder={
                                arg.type === 'array'
                                  ? '["open", "closed"]'
                                  : arg.type === 'object'
                                    ? '{"name": "Hoxton"}'
                                    : undefined
                              }
                              value={row.value}
                              disabled={disabled}
                              onChange={(event) => update({ value: event.target.value })}
                              {...invalid(errors, key, errorId)}
                            />
                          )
                        ) : null}
                        <FieldError id={errorId} message={errors[key]} />
                      </li>
                    );
                  })}
                </ul>
              )}
              <FieldError id={`${id}-locks-error`} message={errors.locks} />
            </TabsContent>

            <TabsContent value="caching" className="grid gap-3 pt-4">
              {readOnly ? (
                <>
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${id}-cache`}>Reuse results for</Label>
                    <Select
                      value={draft.cache}
                      disabled={disabled}
                      onValueChange={(value) => edit({ cache: value }, 'cacheSeconds')}
                    >
                      <SelectTrigger
                        id={`${id}-cache`}
                        className="w-full max-w-[240px]"
                        {...invalid(errors, 'cacheSeconds', `${id}-cache-error`)}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="off">Off, call every time</SelectItem>
                        {[
                          ...new Set([
                            ...MCP_CACHE_CHOICES,
                            ...(draft.cache !== 'off' ? [Number(draft.cache)] : []),
                          ]),
                        ]
                          .sort((a, b) => a - b)
                          .map((seconds) => (
                            <SelectItem key={seconds} value={String(seconds)}>
                              {cacheLabel(seconds)}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                    <FieldError id={`${id}-cache-error`} message={errors.cacheSeconds} />
                  </div>
                  <p className="text-[12.5px] text-muted-foreground">
                    A repeated call with the same arguments within this time is answered from memory
                    without calling the server, and does not count towards the limits. Only the
                    redacted result is kept, never in the database.
                  </p>
                </>
              ) : (
                <p className="flex items-start gap-2 text-[13px] text-muted-foreground">
                  <Info aria-hidden="true" className="mt-0.5 size-4 flex-none" />
                  {MCP_TOOL_POLICY_COPY.cacheReadOnly}
                </p>
              )}
            </TabsContent>

            <TabsContent value="limits" className="grid gap-3 pt-4">
              <p className="text-[13px] text-muted-foreground">
                Cap how often agents and flows call this tool, across the workspace. Leave a box
                empty for no limit. An agent over the limit gets its fallback reply, and a flow step
                fails and is retried.
              </p>
              <div className="flex flex-wrap gap-4">
                {(
                  [
                    ['perMinute', 'Calls per minute', L.perMinuteMax],
                    ['perDay', 'Calls per day', L.perDayMax],
                  ] as const
                ).map(([name, label, max]) => {
                  const key = `limits.${name}`;
                  const errorId = `${id}-${name}-error`;
                  return (
                    <div key={name} className="grid gap-1.5">
                      <Label htmlFor={`${id}-${name}`}>{label}</Label>
                      <Input
                        id={`${id}-${name}`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={max}
                        className="w-[160px]"
                        placeholder="No limit"
                        value={draft[name]}
                        disabled={disabled}
                        onChange={(event) => edit({ [name]: event.target.value }, key)}
                        {...invalid(errors, key, errorId)}
                      />
                      <FieldError id={errorId} message={errors[key]} />
                    </div>
                  );
                })}
              </div>
            </TabsContent>
          </Tabs>

          {formError ? (
            <Alert variant="danger">
              <CircleX aria-hidden="true" />
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          ) : null}
        </SheetBody>
        <SheetFooter className="flex-wrap">
          {locksChanged ? (
            <p className="mr-auto text-[12.5px] text-muted-foreground">
              {fieldsChange
                ? `Saving publishes ${tool.contractName} again without the locked arguments.`
                : 'Locked values change for every call when you save.'}
            </p>
          ) : null}
          <Button type="button" variant="outline" disabled={disabled} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={disabled} onClick={() => void save()}>
            {busy === 'save' ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save policies
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
