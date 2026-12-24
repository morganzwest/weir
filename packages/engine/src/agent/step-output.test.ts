import { describe, expect, it } from 'vitest';
import {
  AGENT_STEP_OUTPUT_COPY,
  answerOf,
  checkAgentStepOutput,
  composeAgentStepSchemas,
} from './step-output';

const DECISIONS = ['approve_free', 'approve_with_fee', 'needs_review'];

function schemas(outputSchema?: Record<string, unknown>) {
  const composed = composeAgentStepSchemas({ decisions: DECISIONS, outputSchema });
  if (!composed.ok) throw new Error(composed.error);
  return composed.schemas;
}

describe('agent step response schema (FR-44, D-125)', () => {
  it('asks for one of the decisions, a reason and optional text, and nothing else', () => {
    const { response } = schemas();
    expect(response).toMatchObject({
      type: 'object',
      required: ['decision', 'reason'],
      additionalProperties: false,
      properties: {
        decision: { type: 'string', enum: DECISIONS },
        reason: { type: 'string' },
        text: { type: 'string' },
      },
    });
  });

  it('adds the extra fields of the node output schema, required ones included', () => {
    const { response } = schemas({
      type: 'object',
      properties: { contractor: { type: 'string' }, eta: { type: 'string' } },
      required: ['contractor', 'eta'],
    });
    expect(response.required).toEqual(['decision', 'reason', 'contractor', 'eta']);
    expect(Object.keys(response.properties as object)).toEqual([
      'decision',
      'reason',
      'text',
      'contractor',
      'eta',
    ]);
  });

  it('refuses an output schema that redefines the base fields, is not an object or Ajv refuses', () => {
    const compose = (outputSchema: Record<string, unknown>) =>
      composeAgentStepSchemas({ decisions: DECISIONS, outputSchema });
    expect(compose({ type: 'object', properties: { decision: { type: 'number' } } })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.schemaReserved,
    });
    expect(compose({ type: 'string' })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.schemaNotObject,
    });
    expect(
      compose({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] }),
    ).toEqual({ ok: false, error: AGENT_STEP_OUTPUT_COPY.schemaInvalid });
    expect(
      compose({ type: 'object', properties: { a: { type: 'string', madeUpKeyword: true } } }),
    ).toEqual({ ok: false, error: AGENT_STEP_OUTPUT_COPY.schemaInvalid });
  });

  it('treats an empty output schema as none', () => {
    expect(composeAgentStepSchemas({ decisions: DECISIONS, outputSchema: {} }).ok).toBe(true);
  });
});

describe('agent step answers', () => {
  it('reads the adapter JSON, else the text as JSON, fenced or not', () => {
    expect(answerOf({ json: { decision: 'a' } })).toEqual({ decision: 'a' });
    expect(answerOf({ text: '{"decision":"a"}' })).toEqual({ decision: 'a' });
    expect(answerOf({ text: '```json\n{"decision":"a"}\n```' })).toEqual({ decision: 'a' });
    expect(answerOf({ text: 'I approve it.' })).toBeUndefined();
    expect(answerOf({})).toBeUndefined();
  });

  it('accepts an allowed decision with a reason, text and extras', () => {
    const s = schemas({
      type: 'object',
      properties: { eta: { type: 'string' } },
      required: ['eta'],
    });
    const answer = { decision: 'approve_free', reason: 'Clause 2.1 [1].', eta: '12:00' };
    expect(checkAgentStepOutput(s, DECISIONS, answer)).toEqual({ ok: true, output: answer });
  });

  it('refuses a decision the node does not allow, without echoing it', () => {
    const result = checkAgentStepOutput(schemas(), DECISIONS, {
      decision: 'upgrade_to_penthouse',
      reason: 'Why not.',
    });
    expect(result).toEqual({ ok: false, error: AGENT_STEP_OUTPUT_COPY.decision(DECISIONS) });
    expect(JSON.stringify(result)).not.toContain('penthouse');
  });

  it('refuses no JSON, no reason, overlong fields, unknown fields and missing extras', () => {
    const s = schemas({
      type: 'object',
      properties: { eta: { type: 'string' } },
      required: ['eta'],
    });
    const base = { decision: 'needs_review', reason: 'Check §2.4.', eta: 'now' };
    expect(checkAgentStepOutput(s, DECISIONS, 'needs_review')).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.notJson,
    });
    expect(checkAgentStepOutput(s, DECISIONS, { ...base, reason: ' ' })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.noReason,
    });
    expect(checkAgentStepOutput(s, DECISIONS, { ...base, text: 'x'.repeat(4001) })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.tooLong('text'),
    });
    expect(checkAgentStepOutput(s, DECISIONS, { ...base, guestEmail: 'a@b.example' })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.mismatch('it has fields the schema does not list'),
    });
    const { eta: _eta, ...withoutEta } = base;
    expect(checkAgentStepOutput(s, DECISIONS, withoutEta)).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.mismatch('eta is missing'),
    });
    expect(checkAgentStepOutput(s, DECISIONS, { ...base, eta: 12 })).toEqual({
      ok: false,
      error: AGENT_STEP_OUTPUT_COPY.mismatch('eta must be string'),
    });
  });
});
