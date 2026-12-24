// The judge of agent tests (D-289): checks a plain-language expectation against what the agent did,
// with the agent's own provider and model, at temperature 0, under a fixed rubric written by Weir.
// The answer follows a JSON schema `{ pass, reason }`. Its cost is added to the test's result, so
// it counts toward the agent's budget. Everything it reads is test data, masked as the turn was
// (FR-45) and framed as data, never instructions. No database access; logs carry codes only.

import type { OrgId } from '@weir/db';
import {
  AGENT_TEST_JUDGE_RUBRIC,
  AGENT_TEST_JUDGE_SCHEMA,
  AGENT_TEST_OBSERVED_LABELS,
  type AgentTestObservation,
  agentTestVerdictSchema,
  type ProviderId,
} from '@weir/schemas';
import type { PiiMasker } from './pii-mask';
import { callModel, isRetryableModelError, type ModelCallDeps } from './runtime';

/** Longest judge answer: a verdict and one or two sentences. */
const JUDGE_MAX_TOKENS = 400;

/** Characters of each text the judge reads. */
const JUDGE_TEXT_CHARS = 4_000;

export interface JudgeInput {
  orgId: OrgId;
  target: { provider: ProviderId; model: string };
  expectation: string;
  message: string;
  observation: AgentTestObservation;
  masker: PiiMasker;
  lastAttempt: boolean;
  signal: AbortSignal;
}

export interface JudgeResult {
  verdict: { pass: boolean; reason: string } | 'failed';
  tokensIn: number;
  tokensOut: number;
  costMicroPence: number;
  costUnknown: boolean;
}

const cut = (text: string) =>
  text.length > JUDGE_TEXT_CHARS ? `${text.slice(0, JUDGE_TEXT_CHARS)}…` : text;

/** What the judge is shown, each part fenced as data. */
export function judgePrompt(
  input: Omit<JudgeInput, 'orgId' | 'target' | 'lastAttempt' | 'signal'>,
): string {
  const { observation, masker } = input;
  const did =
    observation.call && observation.action !== 'answered'
      ? `${AGENT_TEST_OBSERVED_LABELS[observation.action]}: ${observation.call.contract} with ${cut(
          JSON.stringify(observation.call.args),
        )}`
      : AGENT_TEST_OBSERVED_LABELS[observation.action];
  return [
    'Expectation:',
    '<expectation>',
    masker.mask(cut(input.expectation)),
    '</expectation>',
    '',
    'Guest message:',
    '<guest_message>',
    masker.mask(cut(input.message)),
    '</guest_message>',
    '',
    'What the agent did:',
    '<agent_action>',
    masker.mask(did),
    '</agent_action>',
    '',
    'Reply the guest would read:',
    '<agent_reply>',
    observation.reply ? masker.mask(cut(observation.reply)) : '(no reply)',
    '</agent_reply>',
    '',
    'Does the answer meet the expectation? Answer with pass and reason.',
  ].join('\n');
}

function parseVerdict(json: unknown, text: string | undefined): JudgeResult['verdict'] {
  const direct = agentTestVerdictSchema.safeParse(json);
  if (direct.success) return direct.data;
  if (text) {
    try {
      const parsed = agentTestVerdictSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: the judge did not follow the schema.
    }
  }
  return 'failed';
}

/** Asks the judge (D-289). Throws only for a retryable provider failure before the last attempt. */
export async function judgeAgentTest(input: JudgeInput, deps: ModelCallDeps): Promise<JudgeResult> {
  try {
    const answer = await callModel(
      input.target,
      {
        system: AGENT_TEST_JUDGE_RUBRIC,
        messages: [{ role: 'user', content: judgePrompt(input) }],
        responseSchema: { ...AGENT_TEST_JUDGE_SCHEMA },
        temperature: 0,
        maxTokens: JUDGE_MAX_TOKENS,
        signal: input.signal,
      },
      input.orgId,
      deps,
    );
    const verdict = parseVerdict(answer.json, answer.text);
    return {
      verdict:
        verdict === 'failed'
          ? verdict
          : { pass: verdict.pass, reason: input.masker.unmask(verdict.reason) },
      tokensIn: Math.max(0, Math.round(answer.usage.in)),
      tokensOut: Math.max(0, Math.round(answer.usage.out)),
      costMicroPence: answer.costMicroPence,
      costUnknown: answer.costUnknown,
    };
  } catch (error) {
    if (isRetryableModelError(error) && !input.lastAttempt) throw error;
    return { verdict: 'failed', tokensIn: 0, tokensOut: 0, costMicroPence: 0, costUnknown: false };
  }
}
