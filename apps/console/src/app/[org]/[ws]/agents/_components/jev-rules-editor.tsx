'use client';

// The Jev rules builder (D-256, D-309): ordered rules, each "when" an event it listens to with
// optional conditions on the event's data (all or any) and optional Jev questions whose answers
// must pass their tests (asked only once the conditions match), "then" one action: reply with a template, call a
// granted contract with fields from templates, or do nothing. The first rule that matches wins;
// "When no rule matches" is the optional default. Templates use the flow builder's value picker
// limited to the event (`{{ event.data.x }}`). Used by the New Jev dialog and the Rules tab.

import {
  JEV_ACTION_KINDS,
  JEV_ACTION_LABELS,
  JEV_API_LIMITS,
  JEV_COPY,
  JEV_LIMITS,
  JEV_OP_LABELS,
  JEV_OPS,
  type JevActionKind,
  type JevOp,
} from '@weir/schemas';
import {
  Button,
  Checkbox,
  Input,
  Label,
  RiskBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { ArrowDown, ArrowUp, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { useId, useMemo } from 'react';
import {
  type DraftJevTest,
  draftOptionNames,
  jevTestSummary,
  testFromDraft,
} from '../../../../../lib/agents/decision-agents';
import {
  canAddCondition,
  canAddQuestion,
  canAddRule,
  contractSetting,
  type DraftAction,
  type DraftCondition,
  type DraftRule,
  type DraftRuleQuestion,
  draftQuestionNames,
  emptyAction,
  type JevContractChoice,
  jevPickerScope,
  moved,
  newDraftCondition,
  newDraftRule,
  newRuleQuestion,
  REPLY_SETTING,
  type RulesDraft,
} from '../../../../../lib/agents/jev-form';
import { FieldError } from '../../contracts/_components/field-error';
import { TemplateInput } from '../../flows/[id]/inspector/template-field';
import { ValuePickerScopeProvider } from '../../flows/[id]/inspector/value-scope';
import { JevQuestionFields, type JevQuestionPart } from './jev-question-fields';

const ANY_EVENT = '__any__';

export interface JevRulesEditorProps {
  value: RulesDraft;
  onChange: (next: RulesDraft) => void;
  /** Events the Jev listens to: what "When" offers. */
  subscribes: readonly string[];
  /** Contracts granted to the Jev: what "Call a contract" offers. */
  granted: readonly JevContractChoice[];
  /** Every contract of the workspace, so contract events type the picker's values. */
  contracts: readonly JevContractChoice[];
  /** Errors by path within the rules (`rules.0.name`, `otherwise.text`). */
  errors: Readonly<Record<string, string>>;
  readOnly?: boolean;
}

export function JevRulesEditor({
  value,
  onChange,
  subscribes,
  granted,
  contracts,
  errors,
  readOnly = false,
}: JevRulesEditorProps) {
  const setRule = (index: number, rule: DraftRule) =>
    onChange({ ...value, rules: value.rules.map((r, i) => (i === index ? rule : r)) });
  const rulesError = errors.rules;
  const rulesErrorId = useId();

  return (
    <div className="grid gap-3">
      {value.rules.length === 0 ? (
        <p className="rounded-[10px] border border-dashed px-4 py-6 text-center text-[13px] text-muted-foreground">
          {JEV_COPY.emptyRules}
        </p>
      ) : (
        <ol aria-label="Rules, first match wins" className="grid gap-3">
          {value.rules.map((rule, index) => (
            <li key={rule.key}>
              <RuleCard
                rule={rule}
                index={index}
                count={value.rules.length}
                subscribes={subscribes}
                granted={granted}
                contracts={contracts}
                errors={errors}
                readOnly={readOnly}
                newQuestion={() => newRuleQuestion(value)}
                takenNames={draftQuestionNames(value)}
                onChange={(next) => setRule(index, next)}
                onMove={(by) => onChange({ ...value, rules: moved(value.rules, index, by) })}
                onRemove={() =>
                  onChange({ ...value, rules: value.rules.filter((_, i) => i !== index) })
                }
              />
            </li>
          ))}
        </ol>
      )}
      <FieldError id={rulesErrorId} message={rulesError} />
      {readOnly ? null : (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canAddRule(value)}
            onClick={() =>
              onChange({ ...value, rules: [...value.rules, newDraftRule(value.rules)] })
            }
          >
            <Plus aria-hidden="true" />
            Add rule
          </Button>
          {canAddRule(value) ? null : (
            <span className="ml-2 text-[12px] text-muted-foreground">{JEV_COPY.tooManyRules}</span>
          )}
        </div>
      )}
      <section
        aria-label="When no rule matches"
        className="grid gap-3 rounded-[14px] border bg-muted/30 p-4"
      >
        <h3 className="font-semibold text-[13.5px]">When no rule matches</h3>
        <ActionEditor
          label="When no rule matches"
          action={value.otherwise}
          path="otherwise"
          event=""
          granted={granted}
          contracts={contracts}
          errors={errors}
          readOnly={readOnly}
          onChange={(otherwise) => onChange({ ...value, otherwise })}
        />
      </section>
    </div>
  );
}

function RuleCard({
  rule,
  index,
  count,
  subscribes,
  granted,
  contracts,
  errors,
  readOnly,
  newQuestion,
  takenNames,
  onChange,
  onMove,
  onRemove,
}: {
  rule: DraftRule;
  index: number;
  count: number;
  subscribes: readonly string[];
  granted: readonly JevContractChoice[];
  contracts: readonly JevContractChoice[];
  errors: Readonly<Record<string, string>>;
  readOnly: boolean;
  newQuestion: () => DraftRuleQuestion;
  takenNames: readonly string[];
  onChange: (rule: DraftRule) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const path = `rules.${index}`;
  const position = index + 1;
  const err = (key: string) => errors[`${path}.${key}`];
  // An event that is no longer a subscription still shows, so the error can name it.
  const events =
    rule.event && !subscribes.includes(rule.event) ? [...subscribes, rule.event] : subscribes;
  const setCondition = (i: number, condition: DraftCondition) =>
    onChange({ ...rule, conditions: rule.conditions.map((c, j) => (j === i ? condition : c)) });

  return (
    <article
      aria-labelledby={`${id}-title`}
      className="grid gap-3 rounded-[14px] border bg-card p-4"
    >
      <div className="flex flex-wrap items-start gap-2">
        <span
          id={`${id}-title`}
          className="mt-2 flex-none rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11.5px] text-muted-foreground"
        >
          Rule {position}
        </span>
        <div className="grid min-w-[180px] flex-1 gap-1">
          <Label htmlFor={`${id}-name`} className="sr-only">
            Name of rule {position}
          </Label>
          <Input
            id={`${id}-name`}
            value={rule.name}
            maxLength={JEV_LIMITS.ruleNameMax}
            readOnly={readOnly}
            placeholder="Name, for example Late check-out"
            aria-invalid={err('name') ? true : undefined}
            aria-describedby={err('name') ? `${id}-name-error` : undefined}
            onChange={(e) => onChange({ ...rule, name: e.target.value })}
          />
          <FieldError id={`${id}-name-error`} message={err('name') ?? err('id')} />
        </div>
        {readOnly ? null : (
          <div className="flex flex-none gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Move rule ${position} up`}
              disabled={index === 0}
              onClick={() => onMove(-1)}
            >
              <ArrowUp aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Move rule ${position} down`}
              disabled={index === count - 1}
              onClick={() => onMove(1)}
            >
              <ArrowDown aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove rule ${position}`}
              onClick={onRemove}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>

      <div className="grid gap-1.5 sm:grid-cols-[96px_minmax(0,1fr)] sm:items-center">
        <Label htmlFor={`${id}-event`}>When</Label>
        <div className="grid gap-1">
          <Select
            value={rule.event || ANY_EVENT}
            disabled={readOnly}
            onValueChange={(v) => onChange({ ...rule, event: v === ANY_EVENT ? '' : v })}
          >
            <SelectTrigger
              id={`${id}-event`}
              className="w-full font-mono text-[12.5px]"
              aria-invalid={err('event') ? true : undefined}
              aria-describedby={err('event') ? `${id}-event-error` : undefined}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY_EVENT} className="font-sans">
                Any event it listens to
              </SelectItem>
              {events.map((name) => (
                <SelectItem key={name} value={name} className="font-mono text-[12.5px]">
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldError id={`${id}-event-error`} message={err('event')} />
        </div>
      </div>

      <fieldset className="grid gap-2">
        <legend className="sr-only">Conditions of rule {position}</legend>
        {rule.conditions.length > 1 ? (
          <div className="flex items-center gap-2 text-[13px]">
            <span>Match</span>
            <Select
              value={rule.match}
              disabled={readOnly}
              onValueChange={(v) => onChange({ ...rule, match: v as 'all' | 'any' })}
            >
              <SelectTrigger
                aria-label={`How the conditions of rule ${position} combine`}
                className="h-8 w-auto"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">all conditions</SelectItem>
                <SelectItem value="any">any condition</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}
        {rule.conditions.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">
            No conditions: every event it listens to{rule.event ? ` named ${rule.event}` : ''}{' '}
            matches.
          </p>
        ) : (
          <ul className="grid gap-2">
            {rule.conditions.map((condition, i) => (
              <li key={condition.key}>
                <ConditionRow
                  condition={condition}
                  label={`Condition ${i + 1} of rule ${position}`}
                  fieldError={err(`conditions.${i}.field`)}
                  valueError={err(`conditions.${i}.value`) ?? err(`conditions.${i}`)}
                  readOnly={readOnly}
                  onChange={(next) => setCondition(i, next)}
                  onRemove={() =>
                    onChange({ ...rule, conditions: rule.conditions.filter((_, j) => j !== i) })
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {readOnly ? null : (
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!canAddCondition(rule)}
              onClick={() =>
                onChange({ ...rule, conditions: [...rule.conditions, newDraftCondition()] })
              }
            >
              <Plus aria-hidden="true" />
              Add condition
            </Button>
          </div>
        )}
      </fieldset>

      <JevQuestionsList
        rule={rule}
        position={position}
        path={path}
        contracts={contracts}
        errors={errors}
        readOnly={readOnly}
        newQuestion={newQuestion}
        takenNames={takenNames}
        onChange={(questions) => onChange({ ...rule, questions })}
      />

      <div className="grid gap-2 border-t pt-3">
        <ActionEditor
          label={`Then, for rule ${position}`}
          action={rule.action}
          path={`${path}.action`}
          event={rule.event}
          granted={granted}
          contracts={contracts}
          errors={errors}
          readOnly={readOnly}
          onChange={(action) => onChange({ ...rule, action })}
        />
      </div>
    </article>
  );
}

/** The first error at or under `prefix` (`rules.0.questions.1.question.criteria.refund`). */
function errorUnder(errors: Readonly<Record<string, string>>, prefix: string): string | undefined {
  if (errors[prefix]) return errors[prefix];
  const key = Object.keys(errors).find((k) => k.startsWith(`${prefix}.`));
  return key ? errors[key] : undefined;
}

/**
 * D-309: the Jev questions of a rule, after its conditions. Jev is asked only when the conditions
 * match, and every answer must pass its test for the rule to match.
 */
function JevQuestionsList({
  rule,
  position,
  path,
  contracts,
  errors,
  readOnly,
  newQuestion,
  takenNames,
  onChange,
}: {
  rule: DraftRule;
  position: number;
  path: string;
  contracts: readonly JevContractChoice[];
  errors: Readonly<Record<string, string>>;
  readOnly: boolean;
  newQuestion: () => DraftRuleQuestion;
  takenNames: readonly string[];
  onChange: (questions: DraftRuleQuestion[]) => void;
}) {
  const id = useId();
  const setQuestion = (i: number, next: DraftRuleQuestion) =>
    onChange(rule.questions.map((q, j) => (j === i ? next : q)));
  const distinct = new Set(takenNames).size;

  return (
    <fieldset className="grid gap-2" aria-labelledby={`${id}-legend`}>
      <legend id={`${id}-legend`} className="flex items-center gap-1.5 font-medium text-sm">
        <Sparkles aria-hidden="true" className="size-3.5 text-agent" />
        Jev questions
      </legend>
      {rule.questions.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          No questions: the rule decides on free checks only. Ask Jev when the conditions cannot
          tell, for example whether a message is urgent.
        </p>
      ) : (
        <p className="text-[12.5px] text-muted-foreground">
          Asked only when the conditions match. Every answer must pass for the rule to match.
        </p>
      )}
      {rule.questions.length > 0 ? (
        <ol className="grid gap-3">
          {rule.questions.map((q, i) => (
            <li key={q.question.key}>
              <RuleQuestionCard
                value={q}
                label={`Question ${i + 1} of rule ${position}`}
                path={`${path}.questions.${i}`}
                event={rule.event}
                contracts={contracts}
                errors={errors}
                readOnly={readOnly}
                onChange={(next) => setQuestion(i, next)}
                onRemove={() => onChange(rule.questions.filter((_, j) => j !== i))}
              />
            </li>
          ))}
        </ol>
      ) : null}
      {readOnly ? null : (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canAddQuestion(rule) || distinct >= JEV_API_LIMITS.questionsMax}
            onClick={() => onChange([...rule.questions, newQuestion()])}
          >
            <Plus aria-hidden="true" />
            Ask Jev a question
          </Button>
        </div>
      )}
    </fieldset>
  );
}

function RuleQuestionCard({
  value,
  label,
  path,
  event,
  contracts,
  errors,
  readOnly,
  onChange,
  onRemove,
}: {
  value: DraftRuleQuestion;
  label: string;
  path: string;
  event: string;
  contracts: readonly JevContractChoice[];
  errors: Readonly<Record<string, string>>;
  readOnly: boolean;
  onChange: (next: DraftRuleQuestion) => void;
  onRemove: () => void;
}) {
  const instructions = value.question.instructions;
  // The instructions read the event, typed like a reply's template.
  const scope = useMemo(
    () => jevPickerScope(event, { ...emptyAction('reply'), text: instructions }, contracts),
    [event, instructions, contracts],
  );
  const errorOf = (part: JevQuestionPart) =>
    part === 'name'
      ? (errors[`${path}.name`] ?? errors[path])
      : errorUnder(errors, `${path}.question.${part}`);

  return (
    <article aria-label={label} className="grid gap-3 rounded-[10px] border bg-agent-bg/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11.5px] text-muted-foreground">{label}</span>
        {readOnly ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${label.toLowerCase()}`}
            onClick={onRemove}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        )}
      </div>
      <ValuePickerScopeProvider
        node={scope.node}
        context={scope.context}
        readOnly={readOnly}
        eventOnly
      >
        <JevQuestionFields
          value={value.question}
          label={label}
          instructionsSetting={REPLY_SETTING}
          errorOf={errorOf}
          readOnly={readOnly}
          onChange={(question) => onChange({ ...value, question })}
        />
      </ValuePickerScopeProvider>
      <JevTestFields
        value={value}
        label={label}
        error={errorUnder(errors, `${path}.test`)}
        readOnly={readOnly}
        onChange={(test) => onChange({ ...value, test })}
      />
    </article>
  );
}

const NO_MIN = '__any__';

/** The test on the answer, and the sentence it makes (`Jev says yes (at least 70%)`). */
function JevTestFields({
  value,
  label,
  error,
  readOnly,
  onChange,
}: {
  value: DraftRuleQuestion;
  label: string;
  error: string | undefined;
  readOnly: boolean;
  onChange: (next: DraftJevTest) => void;
}) {
  const id = useId();
  const { question, test } = value;
  const options = draftOptionNames(question);
  const levels = Math.max(2, question.levels.filter((l) => l.text.trim() !== '').length);
  const percentInput = (field: 'atLeast', aria: string) => (
    <div className="flex items-center gap-1">
      <Input
        type="number"
        inputMode="numeric"
        min={0}
        max={100}
        step={5}
        aria-label={aria}
        value={test[field]}
        readOnly={readOnly}
        className="w-[80px]"
        onChange={(e) => onChange({ ...test, [field]: Number(e.target.value) })}
      />
      <span aria-hidden="true">%</span>
    </div>
  );

  return (
    <fieldset className="grid gap-2 border-t pt-3" aria-describedby={`${id}-summary`}>
      <legend className="mb-1 font-medium text-sm">The rule matches when</legend>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {question.type === 'noul' ? (
          <>
            <span>Jev says</span>
            <Select
              value={test.answer}
              disabled={readOnly}
              onValueChange={(v) => onChange({ ...test, answer: v as 'yes' | 'no' })}
            >
              <SelectTrigger aria-label={`${label}: answer`} className="h-8 w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="yes">yes</SelectItem>
                <SelectItem value="no">no</SelectItem>
              </SelectContent>
            </Select>
            <span>with at least</span>
            {percentInput('atLeast', `${label}: lowest probability, in per cent`)}
          </>
        ) : question.type === 'choice' ? (
          <>
            <span>Jev picks</span>
            {options.length === 0 ? (
              <span className="text-muted-foreground">(add options first)</span>
            ) : (
              <ul className="flex flex-wrap gap-3" aria-label={`${label}: options that match`}>
                {options.map((option) => (
                  <li key={option} className="flex items-center gap-1.5">
                    <Checkbox
                      id={`${id}-${option}`}
                      checked={test.options.includes(option)}
                      disabled={readOnly}
                      onCheckedChange={(checked) =>
                        onChange({
                          ...test,
                          options: checked
                            ? [...test.options.filter((o) => o !== option), option]
                            : test.options.filter((o) => o !== option),
                        })
                      }
                    />
                    <Label htmlFor={`${id}-${option}`} className="font-mono text-[12.5px]">
                      {option}
                    </Label>
                  </li>
                ))}
              </ul>
            )}
            <span>sure</span>
            <Select
              value={test.minConfidence === null ? NO_MIN : String(test.minConfidence)}
              disabled={readOnly}
              onValueChange={(v) =>
                onChange({ ...test, minConfidence: v === NO_MIN ? null : Number(v) })
              }
            >
              <SelectTrigger aria-label={`${label}: lowest confidence`} className="h-8 w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_MIN}>at any confidence</SelectItem>
                {[50, 60, 70, 80, 90].map((p) => (
                  <SelectItem key={p} value={String(p)}>
                    at least {p}%
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
        ) : (
          <>
            <span>Jev scores</span>
            <Select
              value={String(Math.min(test.value, levels))}
              disabled={readOnly}
              onValueChange={(v) => onChange({ ...test, value: Number(v) })}
            >
              <SelectTrigger aria-label={`${label}: level`} className="h-8 w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: levels }, (_, i) => i + 1).map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={test.op}
              disabled={readOnly}
              onValueChange={(v) => onChange({ ...test, op: v as DraftJevTest['op'] })}
            >
              <SelectTrigger aria-label={`${label}: more or less`} className="h-8 w-auto">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="atLeast">or more</SelectItem>
                <SelectItem value="atMost">or less</SelectItem>
              </SelectContent>
            </Select>
          </>
        )}
      </div>
      <p id={`${id}-summary`} className="text-[12.5px] text-muted-foreground">
        {jevTestSummary(testFromDraft(question.type, test))}
      </p>
      <FieldError id={`${id}-error`} message={error} />
    </fieldset>
  );
}

const takesCase = (op: JevOp) => op !== 'exists';

function ConditionRow({
  condition,
  label,
  fieldError,
  valueError,
  readOnly,
  onChange,
  onRemove,
}: {
  condition: DraftCondition;
  label: string;
  fieldError: string | undefined;
  valueError: string | undefined;
  readOnly: boolean;
  onChange: (next: DraftCondition) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const op = condition.op;
  return (
    <fieldset aria-label={label} className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[160px] flex-1 items-center gap-1">
          <span aria-hidden="true" className="font-mono text-[12px] text-muted-foreground">
            data.
          </span>
          <Input
            aria-label={`${label}: field`}
            value={condition.field}
            readOnly={readOnly}
            maxLength={JEV_LIMITS.fieldPathMax}
            placeholder="message"
            spellCheck={false}
            className="font-mono text-[12.5px]"
            aria-invalid={fieldError ? true : undefined}
            aria-describedby={fieldError ? `${id}-field-error` : undefined}
            onChange={(e) => onChange({ ...condition, field: e.target.value })}
          />
        </div>
        <Select
          value={op}
          disabled={readOnly}
          onValueChange={(v) => onChange({ ...condition, op: v as JevOp })}
        >
          <SelectTrigger aria-label={`${label}: comparison`} className="w-[170px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {JEV_OPS.map((o) => (
              <SelectItem key={o} value={o}>
                {JEV_OP_LABELS[o]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {op === 'exists' ? null : (
          <Input
            aria-label={`${label}: value`}
            value={condition.value}
            readOnly={readOnly}
            maxLength={
              op === 'in'
                ? undefined
                : op === 'matches'
                  ? JEV_LIMITS.patternMax
                  : JEV_LIMITS.valueMax
            }
            placeholder={
              op === 'in'
                ? 'Values, comma separated'
                : op === 'matches'
                  ? 'Pattern, for example ^RM-\\d{3}$'
                  : 'Value'
            }
            spellCheck={op === 'matches' ? false : undefined}
            className={
              op === 'matches'
                ? 'min-w-[160px] flex-1 font-mono text-[12.5px]'
                : 'min-w-[160px] flex-1'
            }
            aria-invalid={valueError ? true : undefined}
            aria-describedby={valueError ? `${id}-value-error` : undefined}
            onChange={(e) => onChange({ ...condition, value: e.target.value })}
          />
        )}
        {takesCase(op) ? (
          <div className="flex items-center gap-1.5">
            <Checkbox
              id={`${id}-case`}
              checked={condition.ignoreCase}
              disabled={readOnly}
              onCheckedChange={(checked) =>
                onChange({ ...condition, ignoreCase: checked === true })
              }
            />
            <Label htmlFor={`${id}-case`} className="font-normal text-[12.5px]">
              Ignore case
            </Label>
          </div>
        ) : null}
        {readOnly ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${label.toLowerCase()}`}
            onClick={onRemove}
          >
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
      <FieldError id={`${id}-field-error`} message={fieldError} />
      <FieldError id={`${id}-value-error`} message={valueError} />
    </fieldset>
  );
}

function ActionEditor({
  label,
  action,
  path,
  event,
  granted,
  contracts,
  errors,
  readOnly,
  onChange,
}: {
  label: string;
  action: DraftAction;
  path: string;
  event: string;
  granted: readonly JevContractChoice[];
  contracts: readonly JevContractChoice[];
  errors: Readonly<Record<string, string>>;
  readOnly: boolean;
  onChange: (next: DraftAction) => void;
}) {
  const id = useId();
  const err = (key: string) => errors[`${path}.${key}`];
  const contract = granted.find((c) => c.name === action.contract);
  const scope = useMemo(() => jevPickerScope(event, action, contracts), [event, action, contracts]);
  const fieldsError = err('fields');

  const kindSelect = (
    <div className="grid gap-1.5 sm:grid-cols-[96px_minmax(0,1fr)] sm:items-center">
      <Label htmlFor={`${id}-kind`}>Then</Label>
      <Select
        value={action.kind}
        disabled={readOnly}
        onValueChange={(v) => onChange({ ...emptyAction(v as JevActionKind), text: action.text })}
      >
        <SelectTrigger id={`${id}-kind`} aria-label={label} className="w-full sm:w-[220px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {JEV_ACTION_KINDS.map((kind) => (
            <SelectItem key={kind} value={kind}>
              {JEV_ACTION_LABELS[kind]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  if (action.kind === 'nothing') {
    return (
      <div className="grid gap-2">
        {kindSelect}
        <p className="text-[12.5px] text-muted-foreground">
          Nothing is sent or called. The turn is recorded as skipped.
        </p>
      </div>
    );
  }

  return (
    <ValuePickerScopeProvider
      node={scope.node}
      context={scope.context}
      readOnly={readOnly}
      eventOnly
    >
      <div className="grid gap-3">
        {kindSelect}
        {action.kind === 'reply' ? (
          <div className="grid gap-1.5">
            <span id={`${id}-reply-label`} className="font-medium text-sm">
              Reply
            </span>
            <TemplateInput
              id={`${id}-reply`}
              labelId={`${id}-reply-label`}
              label="Reply"
              setting={REPLY_SETTING}
              value={action.text}
              rows={3}
              placeholder="Thanks! Check-out is at 11:00."
              invalid={Boolean(err('text'))}
              describedBy={err('text') ? `${id}-reply-error` : undefined}
              onChange={(text) => onChange({ ...action, text })}
            />
            <FieldError id={`${id}-reply-error`} message={err('text')} />
          </div>
        ) : (
          <div className="grid gap-3">
            <div className="grid gap-1.5 sm:grid-cols-[96px_minmax(0,1fr)] sm:items-center">
              <Label htmlFor={`${id}-contract`}>Contract</Label>
              <div className="grid gap-1">
                {granted.length === 0 ? (
                  <p className="text-[12.5px] text-muted-foreground">
                    Grant a contract in Access first.
                  </p>
                ) : (
                  <Select
                    value={action.contract || undefined}
                    disabled={readOnly}
                    onValueChange={(name) => onChange({ ...action, contract: name, fields: {} })}
                  >
                    <SelectTrigger
                      id={`${id}-contract`}
                      className="w-full font-mono text-[12.5px]"
                      aria-invalid={err('contract') ? true : undefined}
                      aria-describedby={err('contract') ? `${id}-contract-error` : undefined}
                    >
                      <SelectValue placeholder="Choose a granted contract" />
                    </SelectTrigger>
                    <SelectContent>
                      {granted.map((c) => (
                        <SelectItem key={c.id} value={c.name} className="font-mono text-[12.5px]">
                          {c.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <FieldError id={`${id}-contract-error`} message={err('contract')} />
              </div>
            </div>
            {contract ? (
              <fieldset className="grid gap-2">
                <legend className="mb-1 flex items-center gap-2 text-[12.5px] text-muted-foreground">
                  Fields of {contract.name} v{contract.version}
                  <RiskBadge risk={contract.risk} />
                </legend>
                {contract.fields.map((field) => {
                  const fieldId = `${id}-f-${field.name}`;
                  const message = err(`fields.${field.name}`);
                  return (
                    <div
                      key={field.name}
                      className="grid gap-1 sm:grid-cols-[160px_minmax(0,1fr)] sm:items-start"
                    >
                      <span id={`${fieldId}-label`} className="pt-2 font-mono text-[12.5px]">
                        {field.name}
                        {field.required ? null : (
                          <span className="font-sans text-muted-foreground"> (optional)</span>
                        )}
                      </span>
                      <div className="grid gap-1">
                        <TemplateInput
                          id={fieldId}
                          labelId={`${fieldId}-label`}
                          label={field.name}
                          setting={contractSetting(field.name)}
                          value={action.fields[field.name] ?? ''}
                          mono
                          compact
                          placeholder={field.description || 'Value'}
                          invalid={Boolean(message)}
                          describedBy={message ? `${fieldId}-error` : undefined}
                          onChange={(next) =>
                            onChange({
                              ...action,
                              fields: { ...action.fields, [field.name]: next },
                            })
                          }
                        />
                        <FieldError id={`${fieldId}-error`} message={message} />
                      </div>
                    </div>
                  );
                })}
                <FieldError id={`${id}-fields-error`} message={fieldsError} />
              </fieldset>
            ) : null}
          </div>
        )}
      </div>
    </ValuePickerScopeProvider>
  );
}
