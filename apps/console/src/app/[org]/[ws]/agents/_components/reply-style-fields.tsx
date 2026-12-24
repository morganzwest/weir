'use client';

// How an agent or a voice replies (D-222, D-230, D-231): tone, length, chat or email, reply
// language, spelling, emoji, the email sign-off, words to use and avoid, the team's guidance and
// up to five example replies. Shared by the Configuration tab and the voice editor. With a voice,
// each setting changed for the agent says so and can go back to the voice's. With `collapseMore`
// (the voice editor, D-310) only tone, length and format show; the rest sit under "More settings",
// which opens by itself when one of them has an error or differs from the default.

import {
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
  REPLY_WORDS,
  type ReplyStyle,
  type ReplyStyleKey,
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
  Textarea,
} from '@weir/ui';
import { ChevronRight, Plus, Undo2, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import type { FormErrors } from '../../../../../lib/agents/form';
import { MORE_STYLE_KEYS, moreSettingsChanged } from '../../../../../lib/agents/reply-style-more';
import { FieldError } from '../../contracts/_components/field-error';

/** The voice an agent uses, for "Changed for this agent" (D-230). */
export interface StyleVoice {
  name: string;
  style: ReplyStyle;
}

const FIELD_LABELS: Readonly<Record<ReplyStyleKey, string>> = {
  tone: 'tone',
  length: 'length',
  format: 'reply format',
  language: 'reply language',
  spelling: 'spelling',
  emoji: 'emoji setting',
  dateFormat: 'date format',
  signOff: 'sign-off',
  wordsToUse: 'words to use',
  wordsToAvoid: 'words to avoid',
  instructions: 'guidance',
  examples: 'example replies',
};

/** A list as it would be saved: trimmed, without blank lines. */
const tidy = (value: unknown) =>
  Array.isArray(value)
    ? value.map((v) => String(v).trim()).filter(Boolean)
    : typeof value === 'string'
      ? value.trim()
      : value;

function differs(style: ReplyStyle, voice: StyleVoice | null | undefined, key: ReplyStyleKey) {
  if (!voice) return false;
  return JSON.stringify(tidy(style[key])) !== JSON.stringify(tidy(voice.style[key]));
}

export function ReplyStyleFields({
  style,
  errors,
  errorId,
  disabled,
  onChange,
  voice,
  legend = 'How it replies',
  guidanceHint = "Applies to every reply and to text it writes in flows. A flow's agent step can change any of these for that step.",
  children,
  collapseMore = false,
}: {
  style: ReplyStyle;
  errors: FormErrors;
  errorId: (key: string) => string;
  disabled: boolean;
  onChange: (patch: Partial<ReplyStyle>) => void;
  /** The agent's voice: settings that differ from it are marked and can go back to it. */
  voice?: StyleVoice | null;
  legend?: string;
  guidanceHint?: string;
  /** Shown under the legend (the voice select). */
  children?: ReactNode;
  /** Only tone, length and format show; the rest sit under "More settings" (D-310). */
  collapseMore?: boolean;
}) {
  const moreErrors = MORE_STYLE_KEYS.some(
    (key) => errors[key] !== undefined || Object.keys(errors).some((k) => k.startsWith(`${key}.`)),
  );
  const [moreOpen, setMoreOpen] = useState(() => !collapseMore || moreSettingsChanged(style));
  useEffect(() => {
    if (moreErrors) setMoreOpen(true);
  }, [moreErrors]);
  const base = useId();
  const id = (key: string) => `${base}-${key}`;
  const words = REPLY_WORDS[style.length];

  /** "Changed for this agent" with the way back to the voice's setting. */
  const changed = (key: ReplyStyleKey) =>
    differs(style, voice, key) && voice ? (
      <p className="flex flex-wrap items-center gap-x-2 text-[12.5px] text-muted-foreground">
        <span>Changed for this agent.</span>
        {disabled ? null : (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-[12.5px]"
            onClick={() => onChange({ [key]: voice.style[key] } as Partial<ReplyStyle>)}
            aria-label={`Use the ${voice.name} voice’s ${FIELD_LABELS[key]}`}
          >
            <Undo2 aria-hidden="true" />
            Use the voice’s
          </Button>
        )}
      </p>
    ) : null;

  const describedBy = (...parts: (string | false | null | undefined)[]) =>
    parts.filter(Boolean).join(' ') || undefined;

  const select = <
    K extends 'tone' | 'length' | 'format' | 'language' | 'spelling' | 'emoji' | 'dateFormat',
  >(
    key: K,
    label: string,
    options: readonly ReplyStyle[K][],
    labels: Readonly<Record<ReplyStyle[K], string>>,
    hint?: string,
  ) => (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id(key)}>{label}</Label>
      <Select
        value={style[key]}
        disabled={disabled}
        onValueChange={(value) => onChange({ [key]: value } as Partial<ReplyStyle>)}
      >
        <SelectTrigger
          id={id(key)}
          className="w-full"
          aria-describedby={hint ? id(`${key}-hint`) : undefined}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {labels[option]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {hint ? (
        <p id={id(`${key}-hint`)} className="text-[12.5px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {changed(key)}
    </div>
  );

  const list = (key: 'wordsToUse' | 'wordsToAvoid', label: string, hint: string) => (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id(key)}>{label}</Label>
      <Textarea
        id={id(key)}
        data-field={key}
        rows={4}
        value={style[key].join('\n')}
        disabled={disabled}
        onChange={(e) => onChange({ [key]: e.target.value.split('\n') } as Partial<ReplyStyle>)}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={describedBy(id(`${key}-hint`), errors[key] && errorId(key))}
      />
      <p id={id(`${key}-hint`)} className="text-[12.5px] text-muted-foreground">
        {hint}
      </p>
      <FieldError id={errorId(key)} message={errors[key]} />
      {changed(key)}
    </div>
  );

  const examples = style.examples;
  const setExample = (index: number, value: string) =>
    onChange({ examples: examples.map((e, i) => (i === index ? value : e)) });

  return (
    <fieldset className="m-0 grid min-w-0 gap-4 border-0 border-t p-0 pt-4">
      <legend className="float-left mb-1 w-full font-semibold text-sm">{legend}</legend>
      {children ? <div className="clear-both">{children}</div> : null}
      <div className="clear-both grid gap-4 sm:grid-cols-3">
        {select('tone', 'Tone', REPLY_TONES, REPLY_TONE_LABELS)}
        {select(
          'length',
          'Length',
          REPLY_LENGTHS,
          REPLY_LENGTH_LABELS,
          `Up to ${words.chat} words in a chat, ${words.email} in an email.`,
        )}
        {select(
          'format',
          'Write replies',
          REPLY_FORMATS,
          REPLY_FORMAT_LABELS,
          'Emails get a greeting and a sign-off. Chats stay short.',
        )}
      </div>
      {collapseMore ? (
        <button
          type="button"
          className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md font-medium text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          aria-expanded={moreOpen}
          aria-controls={id('more')}
          onClick={() => setMoreOpen((open) => !open)}
        >
          <ChevronRight
            aria-hidden="true"
            className={`size-4 transition-transform ${moreOpen ? 'rotate-90' : ''}`}
          />
          More settings
          <span className="hidden font-normal text-muted-foreground sm:inline">
            Language, spelling, emoji, dates, sign-off, words, guidance and examples
          </span>
        </button>
      ) : null}
      <div id={id('more')} className={moreOpen ? 'grid gap-4' : 'hidden'}>
        <div className="grid gap-4 sm:grid-cols-3">
          {select(
            'language',
            'Reply language',
            REPLY_LANGUAGES,
            REPLY_LANGUAGE_LABELS,
            'Match the guest answers in the language each guest writes in.',
          )}
          {select(
            'spelling',
            'Spelling',
            REPLY_SPELLINGS,
            REPLY_SPELLING_LABELS,
            'Used when it writes in English.',
          )}
          {select('emoji', 'Emoji', REPLY_EMOJI, REPLY_EMOJI_LABELS)}
        </div>
        <div className="sm:max-w-sm">
          {select(
            'dateFormat',
            'Date formats',
            REPLY_DATE_FORMATS,
            REPLY_DATE_FORMAT_LABELS,
            'How dates are written to guests. When a guest names a day, such as Sunday, the reply gives that day with the date.',
          )}
        </div>
        <div className="grid gap-1.5 sm:max-w-sm">
          <Label htmlFor={id('signOff')}>Email sign-off</Label>
          <Input
            id={id('signOff')}
            data-field="signOff"
            maxLength={REPLY_STYLE_LIMITS.signOffMax}
            placeholder="The team"
            value={style.signOff}
            disabled={disabled}
            onChange={(e) => onChange({ signOff: e.target.value })}
            aria-invalid={errors.signOff ? true : undefined}
            aria-describedby={errors.signOff ? errorId('signOff') : undefined}
          />
          <FieldError id={errorId('signOff')} message={errors.signOff} />
          {changed('signOff')}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {list(
            'wordsToUse',
            'Words and phrases to use',
            `One per line, up to ${REPLY_STYLE_LIMITS.wordsMax}. It uses them where they fit.`,
          )}
          {list(
            'wordsToAvoid',
            'Words and phrases to avoid',
            `One per line, up to ${REPLY_STYLE_LIMITS.wordsMax}. It never uses them.`,
          )}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={id('instructions')}>How to respond</Label>
          <Textarea
            id={id('instructions')}
            data-field="instructions"
            rows={3}
            maxLength={REPLY_STYLE_LIMITS.instructionsMax}
            placeholder="For example: use the guest's first name, and offer to book a taxi when they arrive late."
            value={style.instructions}
            disabled={disabled}
            onChange={(e) => onChange({ instructions: e.target.value })}
            aria-invalid={errors.instructions ? true : undefined}
            aria-describedby={describedBy(
              id('instructions-hint'),
              errors.instructions && errorId('instructions'),
            )}
          />
          <p id={id('instructions-hint')} className="text-[13px] text-muted-foreground">
            {guidanceHint}
          </p>
          <FieldError id={errorId('instructions')} message={errors.instructions} />
          {changed('instructions')}
        </div>
        <fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
          <legend className="float-left w-full font-medium text-sm">Example replies</legend>
          <div className="clear-both grid gap-0.5">
            <p id={id('examples-hint')} className="text-[13px] text-muted-foreground">
              Up to {REPLY_STYLE_LIMITS.examplesMax}, each up to {REPLY_STYLE_LIMITS.exampleMax}{' '}
              characters. It copies their style, never their facts, names or prices.
            </p>
          </div>
          {examples.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No example replies.</p>
          ) : (
            <ol className="grid gap-2">
              {examples.map((example, index) => (
                // Examples have no identity of their own; the list only grows at the end.
                // biome-ignore lint/suspicious/noArrayIndexKey: position is the identity here
                <li key={index} className="grid gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={id(`example-${index}`)} className="font-normal">
                      Example {index + 1}
                    </Label>
                    {disabled ? null : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove example ${index + 1}`}
                        onClick={() =>
                          onChange({ examples: examples.filter((_, i) => i !== index) })
                        }
                      >
                        <X aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                  <Textarea
                    id={id(`example-${index}`)}
                    data-field={index === 0 ? 'examples' : undefined}
                    rows={3}
                    maxLength={REPLY_STYLE_LIMITS.exampleMax}
                    value={example}
                    disabled={disabled}
                    onChange={(e) => setExample(index, e.target.value)}
                    aria-invalid={errors.examples ? true : undefined}
                    aria-describedby={describedBy(
                      id('examples-hint'),
                      errors.examples && errorId('examples'),
                    )}
                  />
                </li>
              ))}
            </ol>
          )}
          <FieldError id={errorId('examples')} message={errors.examples} />
          {disabled ? null : (
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-field={examples.length === 0 ? 'examples' : undefined}
                disabled={examples.length >= REPLY_STYLE_LIMITS.examplesMax}
                onClick={() => onChange({ examples: [...examples, ''] })}
              >
                <Plus aria-hidden="true" />
                Add an example
              </Button>
            </div>
          )}
          {changed('examples')}
        </fieldset>
      </div>
    </fieldset>
  );
}
