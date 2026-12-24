// The Shadow mode judge (D-320): compares the reply the team sent with the reply the agent would
// have sent, with the agent's own provider and model at temperature 0, under a fixed rubric
// written by Weir, and answers same, better or worse with a one-sentence why. Everything it reads
// is masked as the turn was (FR-45) and fenced as data, never instructions. Its cost is added to
// the run's. No database access; logs carry codes only, never the prompt or the answer.

import type { OrgId } from '@weir/db';
import {
  AGENT_TEST_OBSERVED_LABELS,
  type AgentTestObservation,
  formatShadowDuration,
  historyText,
  type ProviderId,
  SHADOW_JUDGE_RUBRIC,
  SHADOW_JUDGE_SCHEMA,
  SHADOW_LIMITS,
  type ShadowExchange,
  type ShadowJudgeAnswer,
  shadowJudgeAnswerSchema,
  teamDelayMs,
} from '@weir/schemas';
import type { PiiMasker } from './pii-mask';
import { callModel, isRetryableModelError, type ModelCallDeps } from './runtime';

/** Longest judge answer: a verdict and one sentence. */
// D-324: room for a full why; at 300 a cut-off answer could not be parsed and the reply went unjudged.
const JUDGE_MAX_TOKENS = 1_000;

/** Characters of each text the judge reads. */
const JUDGE_TEXT_CHARS = 3_000;

/** Characters of the agent's instructions the judge reads. */
const RULES_CHARS = 6_000;

/** Earlier messages the judge sees for context. */
const JUDGE_HISTORY_MESSAGES = 12;

export interface ShadowJudgeInput {
  orgId: OrgId;
  target: { provider: ProviderId; model: string };
  exchange: ShadowExchange;
  observation: AgentTestObservation;
  /** The tool the agent chose, if any: captured (`ran` false) or a read-only tool it read. */
  call: { contract: string; ran: boolean } | null;
  masker: PiiMasker;
  /**
   * The agent's own instructions: what it is allowed to do. A reply is not worse for keeping a
   * rule (for example never sending a door code) that the team, as people, did not have to keep.
   */
  agentRules?: string | null;
  lastAttempt: boolean;
  signal: AbortSignal;
}

export interface ShadowJudgeResult {
  answer: ShadowJudgeAnswer | null;
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
  costUnknown: boolean;
}

const cut = (text: string) =>
  text.length > JUDGE_TEXT_CHARS ? `${text.slice(0, JUDGE_TEXT_CHARS)}…` : text;

/** What the judge is shown, each part masked and fenced as data. Exported for tests. */
function shadowJudgePrompt(
  input: Pick<ShadowJudgeInput, 'exchange' | 'observation' | 'call' | 'masker' | 'agentRules'>,
): string {
  const { exchange, observation, call, masker, agentRules } = input;
  const mask = (text: string) => masker.mask(cut(text));
  const history = exchange.history
    .slice(-JUDGE_HISTORY_MESSAGES)
    .map((m) => `${m.from === 'guest' ? 'Guest' : 'Team'}: ${mask(historyText(m.text))}`);
  const delay = teamDelayMs(exchange);
  const did =
    observation.action === 'handed_off'
      ? 'Handed the conversation to the team.'
      : call && !call.ran
        ? `${AGENT_TEST_OBSERVED_LABELS[observation.action]}: ${call.contract} (not run in this comparison)`
        : AGENT_TEST_OBSERVED_LABELS[observation.action];
  const rules = agentRules?.trim()
    ? [
        "The agent's rules (what it is allowed to do; the team are people and may do more):",
        '<agent_rules>',
        masker.mask(
          agentRules.length > RULES_CHARS ? `${agentRules.slice(0, RULES_CHARS)}…` : agentRules,
        ),
        '</agent_rules>',
        'Do not count the agent reply as worse for something its rules forbid it to do (such as sending a door code or confirming a booking change). Judge whether it did the best it could within its rules.',
        '',
      ]
    : [];
  return [
    ...rules,
    'Conversation before the guest message:',
    '<history>',
    history.length > 0 ? history.join('\n') : '(none)',
    '</history>',
    '',
    'Guest message:',
    '<guest_message>',
    mask(exchange.guest.text),
    '</guest_message>',
    '',
    delay === null
      ? 'The team did not reply to this message.'
      : `The team replied after ${formatShadowDuration(delay)}:`,
    '<team_reply>',
    exchange.team ? mask(exchange.team.text) : '(no reply)',
    '</team_reply>',
    '',
    `The agent would have replied within ${formatShadowDuration(observation.latencyMs)}.`,
    'What the agent did:',
    '<agent_action>',
    masker.mask(did),
    '</agent_action>',
    'Reply the guest would have read from the agent:',
    '<agent_reply>',
    observation.reply ? mask(observation.reply) : '(no reply)',
    '</agent_reply>',
    '',
    'Compare the agent reply with the team reply. Answer with verdict and why.',
  ].join('\n');
}

function parseAnswer(json: unknown, text: string | undefined): ShadowJudgeAnswer | null {
  const direct = shadowJudgeAnswerSchema.safeParse(json);
  if (direct.success) return direct.data;
  if (text) {
    try {
      const parsed = shadowJudgeAnswerSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: the judge did not follow the schema.
    }
  }
  return null;
}

/** Asks the judge. Throws only for a retryable provider failure before the last attempt. */
export async function judgeShadowReply(
  input: ShadowJudgeInput,
  deps: ModelCallDeps,
): Promise<ShadowJudgeResult> {
  try {
    const answer = await callModel(
      input.target,
      {
        system: SHADOW_JUDGE_RUBRIC,
        messages: [{ role: 'user', content: shadowJudgePrompt(input) }],
        responseSchema: { ...SHADOW_JUDGE_SCHEMA },
        temperature: 0,
        maxTokens: JUDGE_MAX_TOKENS,
        signal: input.signal,
      },
      input.orgId,
      deps,
    );
    const parsed = parseAnswer(answer.json, answer.text);
    const why = parsed ? input.masker.unmask(parsed.why).trim() : '';
    return {
      answer: parsed
        ? {
            verdict: parsed.verdict,
            why:
              why.length > SHADOW_LIMITS.whyChars
                ? `${why.slice(0, SHADOW_LIMITS.whyChars - 1)}…`
                : why,
          }
        : null,
      tokensIn: Math.max(0, Math.round(answer.usage.in)),
      tokensOut: Math.max(0, Math.round(answer.usage.out)),
      costMicroPence: answer.costMicroPence,
      costUnknown: answer.costUnknown,
    };
  } catch (error) {
    if (isRetryableModelError(error) && !input.lastAttempt) throw error;
    return { answer: null, tokensIn: 0, tokensOut: 0, costMicroPence: 0, costUnknown: false };
  }
}
