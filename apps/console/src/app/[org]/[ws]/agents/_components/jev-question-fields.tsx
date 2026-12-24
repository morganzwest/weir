'use client';

// One Jev question (D-309), shared by the rules builder and the flow builder's Jev decision step:
// its name (snake_case, how answers are read), its type (Yes or no, One of a list, Score), its
// instructions (a template, with the value picker the parent's scope provides) and its criteria
// (what yes and no mean, the options, or the score's levels lowest first).

import {
  JEV_API_LIMITS,
  JEV_QUESTION_TYPE_LABELS,
  JEV_QUESTION_TYPES,
  type JevQuestionType,
} from '@weir/schemas';
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { Plus, X } from 'lucide-react';
import { useId } from 'react';
import {
  type DraftQuestion,
  newDraftLevel,
  newDraftOption,
  snakeCaseName,
} from '../../../../../lib/agents/decision-agents';
import { FieldError } from '../../contracts/_components/field-error';
import { TemplateInput } from '../../flows/[id]/inspector/template-field';

/** The parts of a question an error can belong to. */
export type JevQuestionPart = 'name' | 'type' | 'instructions' | 'criteria';

export function JevQuestionFields({
  value,
  label,
  instructionsSetting,
  errorOf,
  readOnly = false,
  compact = false,
  onChange,
}: {
  value: DraftQuestion;
  /** `Question 1 of rule 2`, for labels read by screen readers. */
  label: string;
  /** The setting the value picker types the instructions by. */
  instructionsSetting: string;
  errorOf: (part: JevQuestionPart) => string | undefined;
  readOnly?: boolean;
  /** One column, for the flow inspector. */
  compact?: boolean;
  onChange: (next: DraftQuestion) => void;
}) {
  const id = useId();
  const nameError = errorOf('name');
  const instructionsError = errorOf('instructions');
  const criteriaError = errorOf('criteria');
  const grid = compact
    ? 'grid gap-1.5'
    : 'grid gap-1.5 sm:grid-cols-[96px_minmax(0,1fr)] sm:items-start';

  return (
    <div className="grid gap-3">
      <div className={compact ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2'}>
        <div className="grid gap-1">
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input
            id={`${id}-name`}
            value={value.name}
            readOnly={readOnly}
            maxLength={JEV_API_LIMITS.questionNameMax}
            spellCheck={false}
            placeholder="is_urgent"
            className="font-mono text-[12.5px]"
            aria-label={`${label}: name`}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-name-error` : `${id}-name-hint`}
            onChange={(e) => onChange({ ...value, name: snakeCaseName(e.target.value) })}
          />
          {nameError ? (
            <FieldError id={`${id}-name-error`} message={nameError} />
          ) : (
            <p id={`${id}-name-hint`} className="text-[12px] text-muted-foreground">
              Lower case letters, numbers and _. Answers are read by this name.
            </p>
          )}
        </div>
        <div className="grid content-start gap-1">
          <Label htmlFor={`${id}-type`}>Type</Label>
          <Select
            value={value.type}
            disabled={readOnly}
            onValueChange={(v) => onChange({ ...value, type: v as JevQuestionType })}
          >
            <SelectTrigger id={`${id}-type`} aria-label={`${label}: type`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {JEV_QUESTION_TYPES.map((type) => (
                <SelectItem key={type} value={type}>
                  {JEV_QUESTION_TYPE_LABELS[type]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-1.5">
        <span id={`${id}-instructions-label`} className="font-medium text-sm">
          Question
        </span>
        <TemplateInput
          id={`${id}-instructions`}
          labelId={`${id}-instructions-label`}
          label={`${label}: question`}
          setting={instructionsSetting}
          value={value.instructions}
          rows={2}
          readOnly={readOnly}
          placeholder="Is this guest asking for something urgent?"
          invalid={Boolean(instructionsError)}
          describedBy={instructionsError ? `${id}-instructions-error` : undefined}
          onChange={(instructions) => onChange({ ...value, instructions })}
        />
        <FieldError id={`${id}-instructions-error`} message={instructionsError} />
      </div>

      <fieldset className={grid}>
        <legend className="mb-1 font-medium text-sm">
          {value.type === 'noul'
            ? 'What yes and no mean (optional)'
            : value.type === 'choice'
              ? 'Options'
              : 'Levels, lowest first'}
        </legend>
        <div className="grid gap-2 sm:col-span-2">
          {value.type === 'noul' ? (
            <NoulCriteria value={value} label={label} readOnly={readOnly} onChange={onChange} />
          ) : value.type === 'choice' ? (
            <ChoiceCriteria value={value} label={label} readOnly={readOnly} onChange={onChange} />
          ) : (
            <ScoreCriteria value={value} label={label} readOnly={readOnly} onChange={onChange} />
          )}
          <FieldError id={`${id}-criteria-error`} message={criteriaError} />
        </div>
      </fieldset>
    </div>
  );
}

interface CriteriaProps {
  value: DraftQuestion;
  label: string;
  readOnly: boolean;
  onChange: (next: DraftQuestion) => void;
}

function NoulCriteria({ value, label, readOnly, onChange }: CriteriaProps) {
  return (
    <div className="grid gap-2">
      <Input
        aria-label={`${label}: what yes means`}
        value={value.yes}
        readOnly={readOnly}
        maxLength={JEV_API_LIMITS.criterionMax}
        placeholder="Yes: the guest needs help within the hour"
        onChange={(e) => onChange({ ...value, yes: e.target.value })}
      />
      <Input
        aria-label={`${label}: what no means`}
        value={value.no}
        readOnly={readOnly}
        maxLength={JEV_API_LIMITS.criterionMax}
        placeholder="No: it can wait for the front desk"
        onChange={(e) => onChange({ ...value, no: e.target.value })}
      />
    </div>
  );
}

function ChoiceCriteria({ value, label, readOnly, onChange }: CriteriaProps) {
  const setOption = (i: number, patch: Partial<DraftQuestion['options'][number]>) =>
    onChange({
      ...value,
      options: value.options.map((o, j) => (j === i ? { ...o, ...patch } : o)),
    });
  return (
    <>
      <ul className="grid gap-2">
        {value.options.map((option, i) => (
          <li key={option.key} className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={`${label}: option ${i + 1} name`}
              value={option.name}
              readOnly={readOnly}
              spellCheck={false}
              maxLength={JEV_API_LIMITS.questionNameMax}
              placeholder="refund"
              className="w-[150px] flex-none font-mono text-[12.5px]"
              onChange={(e) => setOption(i, { name: snakeCaseName(e.target.value) })}
            />
            <Input
              aria-label={`${label}: option ${i + 1} meaning`}
              value={option.description}
              readOnly={readOnly}
              maxLength={JEV_API_LIMITS.criterionMax}
              placeholder="The guest wants their money back"
              className="min-w-[160px] flex-1"
              onChange={(e) => setOption(i, { description: e.target.value })}
            />
            {readOnly ? null : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove option ${i + 1} of ${label}`}
                disabled={value.options.length <= 1}
                onClick={() =>
                  onChange({ ...value, options: value.options.filter((_, j) => j !== i) })
                }
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ul>
      {readOnly ? null : (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={value.options.length >= JEV_API_LIMITS.choiceOptionsMax}
            onClick={() => onChange({ ...value, options: [...value.options, newDraftOption()] })}
          >
            <Plus aria-hidden="true" />
            Add option
          </Button>
        </div>
      )}
    </>
  );
}

function ScoreCriteria({ value, label, readOnly, onChange }: CriteriaProps) {
  return (
    <>
      <ol className="grid gap-2">
        {value.levels.map((level, i) => (
          <li key={level.key} className="flex items-center gap-2">
            <span className="w-5 flex-none text-right font-mono text-[12px] text-muted-foreground">
              {i + 1}
            </span>
            <Input
              aria-label={`${label}: level ${i + 1}`}
              value={level.text}
              readOnly={readOnly}
              maxLength={JEV_API_LIMITS.criterionMax}
              placeholder={i === 0 ? 'Not urgent at all' : 'More urgent'}
              className="min-w-0 flex-1"
              onChange={(e) =>
                onChange({
                  ...value,
                  levels: value.levels.map((l, j) =>
                    j === i ? { ...l, text: e.target.value } : l,
                  ),
                })
              }
            />
            {readOnly ? null : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove level ${i + 1} of ${label}`}
                disabled={value.levels.length <= 2}
                onClick={() =>
                  onChange({ ...value, levels: value.levels.filter((_, j) => j !== i) })
                }
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ol>
      {readOnly ? null : (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={value.levels.length >= JEV_API_LIMITS.scoreLevelsMax}
            onClick={() => onChange({ ...value, levels: [...value.levels, newDraftLevel()] })}
          >
            <Plus aria-hidden="true" />
            Add level
          </Button>
        </div>
      )}
    </>
  );
}
