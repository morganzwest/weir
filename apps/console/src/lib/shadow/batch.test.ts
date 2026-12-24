import { describe, expect, it } from 'vitest';
import {
  batchActive,
  batchHref,
  batchProgress,
  batchVersionLabel,
  defaultBatchRange,
  firstReplyText,
} from './batch';

// D-323: the batch dialog's defaults and the batch page's labels.

describe('batch Shadow helpers', () => {
  it('starts with the last seven days, in UTC', () => {
    expect(defaultBatchRange(new Date('2026-12-09T08:00:00Z'))).toEqual({
      from: '2026-12-02',
      to: '2026-12-09',
    });
  });

  it('links to the batch page', () => {
    expect(batchHref('/acme/main', 'ag_1', 'shb_1')).toBe('/acme/main/agents/ag_1/shadow/shb_1');
  });

  it('names the version a batch ran', () => {
    expect(batchVersionLabel({ agentVersion: 17, draft: false })).toBe('v17');
    expect(batchVersionLabel({ agentVersion: 17, draft: true })).toBe('Draft (from v17)');
    expect(batchVersionLabel({ agentVersion: null, draft: false })).toBe('Live');
  });

  it('says how far it is', () => {
    const summary = { total: 4, done: 1 };
    expect(batchProgress({ status: 'importing', summary, queued: 2 })).toBe(
      'Reading tickets from HubSpot: 2 of 4',
    );
    expect(batchProgress({ status: 'started', summary, queued: 4 })).toBe('1 of 4 tickets done');
    expect(batchActive({ status: 'started', summary })).toBe(true);
    expect(batchActive({ status: 'started', summary: { total: 4, done: 4 } })).toBe(false);
    expect(batchActive({ status: 'failed', summary })).toBe(false);
  });

  it('compares first replies with the team', () => {
    expect(firstReplyText(null)).toBe('Not known yet');
    expect(firstReplyText({ agentMs: 4000, teamMs: 72 * 60_000, tickets: 3 })).toBe(
      "4 s vs the team's 1 h 12 min",
    );
  });
});
