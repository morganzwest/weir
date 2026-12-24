import { SETUP_STEP_KEYS } from '@weir/core';
import { CONTRACT_FIELD_FORMATS, CONTRACT_FIELD_TYPES } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_TEMPLATES,
  contractTemplateValues,
  nextStepSentence,
  parseSetupStep,
  SETUP_COPY,
  SETUP_STEPS,
} from './steps';

describe('setup steps', () => {
  it('has copy for every step, in the guide order', () => {
    expect(SETUP_STEPS.map((s) => s.key)).toEqual([...SETUP_STEP_KEYS]);
  });

  it('keeps UI copy free of em dashes', () => {
    const all = JSON.stringify([SETUP_STEPS, SETUP_COPY, CONTRACT_TEMPLATES]);
    expect(all).not.toContain('—');
  });

  it('parses ?step= values', () => {
    expect(parseSetupStep('agent')).toBe('agent');
    expect(parseSetupStep(['team'])).toBe('team');
    expect(parseSetupStep('dance')).toBeNull();
    expect(parseSetupStep(undefined)).toBeNull();
  });

  it('says what is next', () => {
    expect(nextStepSentence(2, 8, 'systems')).toBe('2 of 8 done. Next: connect your systems.');
    expect(nextStepSentence(8, 8, null)).toBe('8 of 8 done.');
  });

  it('turns templates into valid contract form rows', () => {
    let n = 0;
    for (const template of CONTRACT_TEMPLATES) {
      const values = contractTemplateValues(template, () => `k${++n}`);
      expect(values.name).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
      for (const row of values.rows ?? []) {
        expect(CONTRACT_FIELD_TYPES).toContain(row.type);
        expect(['none', ...CONTRACT_FIELD_FORMATS]).toContain(row.format);
        expect(row.key).toMatch(/^k\d+$/);
      }
    }
  });
});
