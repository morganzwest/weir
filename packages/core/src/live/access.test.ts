import { type ApiKeyScope, LIVE_TOPICS } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { permittedLiveTopics } from './access';

describe('live topic permissions', () => {
  it('lets every SPEC §2.1 role follow every topic, since all of them can read', () => {
    for (const role of ['owner', 'admin', 'builder', 'approver', 'viewer']) {
      expect(permittedLiveTopics({ kind: 'session', role }, LIVE_TOPICS)).toEqual([...LIVE_TOPICS]);
    }
  });

  it('grants nothing to an unknown role', () => {
    expect(permittedLiveTopics({ kind: 'session', role: 'superuser' }, LIVE_TOPICS)).toEqual([]);
  });

  it('grants API keys the topics behind their read scopes', () => {
    const key = (...scopes: ApiKeyScope[]) => ({ kind: 'api_key' as const, scopes });
    expect(permittedLiveTopics(key('events:write'), LIVE_TOPICS)).toEqual([]);
    expect(permittedLiveTopics(key('runs:read'), LIVE_TOPICS)).toEqual([
      'events',
      'runs',
      'approvals',
    ]);
    expect(permittedLiveTopics(key('ledger:read'), LIVE_TOPICS)).toEqual(['ledger']);
    expect(permittedLiveTopics(key('approvals:write'), LIVE_TOPICS)).toEqual(['approvals']);
  });

  it('never lets an API key follow members’ notifications (D-133)', () => {
    const every: ApiKeyScope[] = [
      'events:write',
      'contracts:call',
      'runs:read',
      'runs:write',
      'approvals:write',
      'ledger:read',
    ];
    expect(permittedLiveTopics({ kind: 'api_key', scopes: every }, ['notifications'])).toEqual([]);
    expect(permittedLiveTopics({ kind: 'session', role: 'viewer' }, ['notifications'])).toEqual([
      'notifications',
    ]);
  });

  it('lets members, never API keys, follow replies being written (D-273)', () => {
    const every: ApiKeyScope[] = ['events:write', 'contracts:call', 'runs:read', 'ledger:read'];
    expect(permittedLiveTopics({ kind: 'api_key', scopes: every }, ['replies'])).toEqual([]);
    expect(permittedLiveTopics({ kind: 'session', role: 'viewer' }, ['replies'])).toEqual([
      'replies',
    ]);
  });

  it('keeps only requested topics, in LIVE_TOPICS order', () => {
    expect(permittedLiveTopics({ kind: 'session', role: 'viewer' }, ['ledger', 'events'])).toEqual([
      'events',
      'ledger',
    ]);
  });
});
