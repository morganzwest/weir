import { describe, expect, it } from 'vitest';
import { advancedNeedsOpen, advancedSummary } from './inspector-advanced';

describe('Advanced section', () => {
  it('stays collapsed with default values and no errors', () => {
    expect(advancedNeedsOpen({ retries: '' }, {})).toBe(false);
    expect(advancedNeedsOpen({ retries: '  ', keepFromAgent: false }, {})).toBe(false);
    expect(advancedNeedsOpen({}, {})).toBe(false);
  });

  it('opens when retries are set for the step', () => {
    expect(advancedNeedsOpen({ retries: '2' }, {})).toBe(true);
    expect(advancedNeedsOpen({ retries: '0' }, {})).toBe(true);
  });

  it('opens when the message is kept from the agent', () => {
    expect(advancedNeedsOpen({ retries: '', keepFromAgent: true }, {})).toBe(true);
  });

  it('opens when a field inside has an error, and ignores errors elsewhere', () => {
    expect(advancedNeedsOpen({ retries: '' }, { retries: { message: 'Too many' } })).toBe(true);
    expect(advancedNeedsOpen({ retries: '' }, { url: { message: 'Required' } })).toBe(false);
  });

  it('summarises what is inside', () => {
    expect(advancedSummary({})).toBe('Retries');
    expect(advancedSummary({ keepFromAgent: true })).toBe('Retries, personal details');
  });
});
