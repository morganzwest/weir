import { describe, expect, it } from 'vitest';
import {
  DECISION_ENGINE_COPY,
  DECISION_ENGINE_IDS,
  DECISION_ENGINE_LABELS,
  decisionEngineIdSchema,
  decisionEngineOfKind,
} from './decision-engine';
import { AGENT_KINDS } from './jev';
import { PROVIDER_IDS } from './provider';

describe('decision engines (D-307)', () => {
  it('are agent kinds, never model providers', () => {
    for (const engine of DECISION_ENGINE_IDS) {
      expect(AGENT_KINDS).toContain(engine);
      expect(PROVIDER_IDS as readonly string[]).not.toContain(engine);
    }
  });

  it('maps an agent kind to its engine', () => {
    expect(decisionEngineOfKind('jev')).toBe('jev');
    expect(decisionEngineOfKind('llm')).toBeNull();
  });

  it('parses only known engines', () => {
    expect(decisionEngineIdSchema.safeParse('jev').success).toBe(true);
    expect(decisionEngineIdSchema.safeParse('anthropic').success).toBe(false);
    expect(decisionEngineIdSchema.safeParse('JEV').success).toBe(false);
  });

  it('names the engine in its refusal and banner copy', () => {
    const label = DECISION_ENGINE_LABELS.jev;
    expect(DECISION_ENGINE_COPY.notSetUp(label)).toBe(
      'Set up Jev in Settings > Model providers first.',
    );
    expect(DECISION_ENGINE_COPY.turnedOffBanner(label)).toBe(
      'Jev is turned off in Model providers, so this decision agent is paused.',
    );
  });
});
