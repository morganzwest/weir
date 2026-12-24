import { describe, expect, it } from 'vitest';
import { agentTab, hasPlayground, jevTab, visibleAgentTabs, visibleJevTabs } from './tabs';

// Prototype agents-pages §2: the Playground only for guest.message.received, then the default.

describe('agent tabs', () => {
  it('shows the Playground first for agents that take guest messages', () => {
    expect(hasPlayground(['guest.message.received'])).toBe(true);
    expect(hasPlayground(['ngn.client.request.received'])).toBe(false);
    expect(visibleAgentTabs(true)).toEqual([
      'playground',
      'config',
      'access',
      'tests',
      'activity',
      'history',
    ]);
    expect(visibleAgentTabs(false)).toEqual(['config', 'access', 'tests', 'activity', 'history']);
  });

  it('defaults to the Playground when shown, else Configuration', () => {
    expect(agentTab(undefined, true)).toBe('playground');
    expect(agentTab(undefined, false)).toBe('config');
    expect(agentTab('playground', false)).toBe('config');
    expect(agentTab('activity', true)).toBe('activity');
    expect(agentTab('history', false)).toBe('history');
    expect(agentTab('tests', false)).toBe('tests');
    expect(agentTab('nope', true)).toBe('playground');
  });
});

describe('Jev tabs (D-256)', () => {
  it('shows Rules first and by default, and the Playground last when it takes guest messages', () => {
    expect(visibleJevTabs(true)).toEqual([
      'rules',
      'access',
      'subscriptions',
      'activity',
      'history',
      'playground',
    ]);
    expect(visibleJevTabs(false)).not.toContain('playground');
    expect(jevTab('history')).toBe('history');
    expect(jevTab(undefined, true)).toBe('rules');
    expect(jevTab('playground', false)).toBe('rules');
    expect(jevTab('subscriptions')).toBe('subscriptions');
  });
});
