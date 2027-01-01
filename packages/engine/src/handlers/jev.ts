// Jev decision step (D-309): asks Jev, TypeSafe's decision model, the step's questions about its
// state (a template over the run, default the trigger's event data) in one request, with the
// organisation's Jev key and model. The answers are the step's output
// (`answers.<name>.noul|choice|score|confidence`, and `model`). One question may route the run:
// yes or no leaves through `yes` (probability at least the threshold, default 0.5) or `no`; a
// choice leaves through `choice:<option>`, or `other` for an answer outside the options or an
// option with no connection. Without a router the step leaves through `out`.
//
// Read-only: asking Jev changes nothing elsewhere, so test runs call it too. The side-effect key
// `runId:nodeId:firstAttempt` goes as `Idempotency-Key`. Rate limits, outages and time-outs fail the
// attempt retryably (the advancer backs off); a refused key or a bad request does not retry. The
// handler writes nothing (golden rule 4): Jev's tokens and cost go back as `usage`, which the
// advancer adds to the run. Logs name questions and counts, never the state or the answers.

import { isJevError } from '@weir/providers';
import {
  choicePort,
  type EdgePort,
  type JevAnswer,
  type JevConfig,
  type JevQuestion,
  jevStatePayload,
  outgoingEdges,
  renderTemplate,
  renderTemplateText,
  type TemplateWarning,
} from '@weir/schemas';
import { JEV_ENGINE_COPY, type JevDeps } from '../jev';
import { ProviderKeyError } from '../provider-keys';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

export const JEV_STEP_COPY = {
  asked: (count: number, model: string, ms: number) =>
    `Jev (${model}) answered ${count === 1 ? '1 question' : `${count} questions`} in ${ms} ms`,
  routed: (port: string) => `Continuing on the ${port} branch`,
  unanswered: (name: string) => `Jev did not answer ${name}.`,
  failed: (message: string) => `Jev failed: ${message}`,
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

/** The port the answers route through (D-309), or null when the router was not answered. */
export function jevRoute(
  cfg: Pick<JevConfig, 'router' | 'questions'>,
  answers: Readonly<Record<string, JevAnswer>>,
  connected: ReadonlySet<string>,
): EdgePort | null {
  if (!cfg.router) return 'out';
  const answer = answers[cfg.router.question];
  if (!answer) return null;
  if (answer.type === 'noul') return answer.noul >= (cfg.router.atLeast ?? 0.5) ? 'yes' : 'no';
  if (answer.type === 'choice') {
    const question = cfg.questions.find((q) => q.name === cfg.router?.question);
    const options = question?.type === 'choice' ? Object.keys(question.criteria) : [];
    const port = choicePort(answer.choice);
    return options.includes(answer.choice) && connected.has(port) ? port : 'other';
  }
  return 'out';
}

/** The jev step handler (CONVENTIONS §7: no database writes). */
export function createJevHandler(deps: { jev: () => JevDeps }): StepHandlerEntry<'jev'> {
  return {
    timeoutMs: () => 45_000,
    async run(node, context, stepDeps): Promise<StepOutcome> {
      const { cfg } = node;
      const rendered = renderTemplate(cfg.state, context.template);
      const logs: StepLogInput[] = warningLogs(rendered.warnings);
      const questions: Record<string, JevQuestion> = {};
      for (const q of cfg.questions) {
        const text = q.instructions?.trim()
          ? renderTemplateText(q.instructions, context.template)
          : null;
        if (text) logs.push(...warningLogs(text.warnings));
        const instructions = text?.value.trim() ? { instructions: text.value.trim() } : {};
        questions[q.name] =
          q.type === 'noul'
            ? { type: 'noul', ...instructions, ...(q.criteria ? { criteria: q.criteria } : {}) }
            : q.type === 'choice'
              ? { type: 'choice', ...instructions, criteria: q.criteria }
              : { type: 'score', ...instructions, criteria: q.criteria };
      }
      const input = {
        questions: cfg.questions.map((q) => q.name),
        ...(cfg.router ? { router: cfg.router.question } : {}),
      };
      const fail = (error: string, retryable: boolean, extra: Partial<StepOutcome> = {}) =>
        ({
          kind: 'failed',
          error,
          retryable,
          input,
          logs: [...logs, { level: 'warn', msg: JEV_STEP_COPY.failed(error) }],
          ...extra,
        }) as StepOutcome;

      const state = jevStatePayload(rendered.value);
      if (!state.ok) return fail(state.reason, false);

      const jev = deps.jev();
      let key: Awaited<ReturnType<JevDeps['keys']['resolve']>>;
      try {
        key = await jev.keys.resolve(context.run.orgId);
      } catch (error) {
        if (error instanceof ProviderKeyError) return fail(error.message, error.retryable);
        throw error;
      }
      if (!key) return fail(JEV_ENGINE_COPY.notSetUp, false);

      const started = performance.now();
      let result: Awaited<ReturnType<JevDeps['client']['ask']>>;
      try {
        result = await jev.client.ask({
          apiKey: key.apiKey,
          model: key.model,
          state: state.state,
          questions,
          signal: stepDeps.signal,
          idempotencyKey: stepDeps.idempotencyKey,
        });
      } catch (error) {
        if (!isJevError(error)) throw error;
        return fail(error.message, error.retryable);
      }
      const ms = Math.round(performance.now() - started);
      const usage = {
        tokensIn: result.usage.tokensIn,
        tokensOut: result.usage.tokensOut,
        costMicroPence: result.usage.costMicroPence,
      };
      logs.push({
        level: 'info',
        msg: JEV_STEP_COPY.asked(Object.keys(result.answers).length, result.model, ms),
      });
      const missing = cfg.questions.find((q) => !result.answers[q.name]);
      if (missing) {
        // Usage still counts: Jev read the state.
        return fail(JEV_STEP_COPY.unanswered(missing.name), true, { usage });
      }
      const connected = new Set<string>(
        context.definition ? outgoingEdges(context.definition, node.id).map((e) => e.port) : [],
      );
      const port = jevRoute(cfg, result.answers, connected) ?? 'out';
      if (cfg.router) logs.push({ level: 'info', msg: JEV_STEP_COPY.routed(port) });
      return {
        kind: 'completed',
        port,
        output: { answers: result.answers, model: result.model, usage },
        input,
        logs,
        usage,
      };
    },
  };
}
