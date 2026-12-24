import { LEDGER_BREAK_REASONS } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  BREAK_REASON_COPY,
  breakReasonText,
  entriesText,
  formatLedgerDateTime,
  formatLedgerTime,
  ledgerFooterText,
  ledgerSubjectHref,
  ledgerTypeTone,
  verifyResultCopy,
} from './ledger-ui';

describe('ledger type tone', () => {
  it.each([
    ['event.blocked', 'danger'],
    ['run.failed', 'danger'],
    ['approval.rejected', 'danger'],
    ['agent.turn', 'agent'],
    ['approval.granted', 'warning'],
    ['dsar.redaction', 'info'],
    ['policy.updated', 'info'],
    ['event.received', 'secondary'],
    ['ledger.verified', 'secondary'],
  ])('%s is %s', (type, tone) => {
    expect(ledgerTypeTone(type)).toBe(tone);
  });
});

describe('subject links', () => {
  const base = '/nqg/ws_1';
  const run = 'run_01m94819sge3tv8asa25qskwpz';
  it.each([
    ['event', 'evt_01', '/nqg/ws_1/events?event=evt_01'],
    ['run', 'run_1', '/nqg/ws_1/runs/run_1'],
    ['agent', 'ag_1', '/nqg/ws_1/agents/ag_1'],
    ['flow', 'flw_1', '/nqg/ws_1/flows/flw_1'],
    ['contract', 'ctr_1', '/nqg/ws_1/contracts/ctr_1'],
    ['approval', 'apr_1', '/nqg/ws_1/approvals?approval=apr_1'],
    ['knowledge', 'ks_1', '/nqg/ws_1/knowledge'],
    ['voice', 'voice_1', '/nqg/ws_1/agents/voices'],
    ['key', 'key_1', '/nqg/ws_1/developers/api-keys'],
    ['webhook', 'wh_1', '/nqg/ws_1/developers/webhooks'],
    ['mcp_connection', 'mcp_1', '/nqg/ws_1/developers/connections'],
    ['hubspot_connection', 'hsc_1', '/nqg/ws_1/settings/integrations'],
    ['stripe_connection', 'stc_1', '/nqg/ws_1/settings/integrations'],
    ['aircall_connection', 'acn_1', '/nqg/ws_1/settings/integrations'],
    ['notification_target', 'ntt_1', '/nqg/ws_1/settings/integrations'],
    ['member', 'usr_1', '/nqg/ws_1/settings/members'],
    ['invitation', 'inv_1', '/nqg/ws_1/settings/members'],
    ['provider', 'anthropic', '/nqg/ws_1/settings/providers'],
    ['decision_engine', 'jev', '/nqg/ws_1/settings/providers?view=engines'],
    ['spend_alert', 'spa_1', '/nqg/ws_1/settings/billing?alert=spa_1'],
  ])('links a %s subject to its page', (kind, id, href) => {
    expect(ledgerSubjectHref(base, { kind, id })).toBe(href);
  });

  it('opens a step on its run when the payload names the run', () => {
    expect(ledgerSubjectHref(base, { kind: 'step', id: 'stp_1' }, { runId: run })).toBe(
      `/nqg/ws_1/runs/${run}?step=stp_1`,
    );
    expect(ledgerSubjectHref(base, { kind: 'step', id: 'stp_1' })).toBeNull();
    expect(ledgerSubjectHref(base, { kind: 'step', id: 'stp_1' }, { runId: '../x' })).toBeNull();
  });

  it('opens an agent turn on the event it answered', () => {
    const event = 'evt_01m95k76fkewdbw0p8zr79m54b';
    expect(ledgerSubjectHref(base, { kind: 'turn', id: 'turn_1' }, { eventId: event })).toBe(
      `/nqg/ws_1/events?event=${event}`,
    );
    expect(ledgerSubjectHref(base, { kind: 'turn', id: 'turn_1' })).toBeNull();
  });

  it('leaves subjects without a page unlinked', () => {
    for (const kind of ['workspace', 'ledger', 'dsar', 'organisation', 'policy']) {
      expect(ledgerSubjectHref(base, { kind, id: 'x' })).toBeNull();
    }
  });
});

describe('times', () => {
  it('shows times in the organisation time zone', () => {
    expect(formatLedgerTime('2026-07-01T09:05:03.120Z', 'Europe/London')).toBe('10:05:03');
    expect(formatLedgerTime('2026-07-01T23:05:03.120Z', 'UTC')).toBe('23:05:03');
    expect(formatLedgerDateTime('2026-12-05T00:00:09.000Z', 'Europe/London')).toBe(
      '5 Dec 2026, 00:00:09',
    );
  });
});

describe('copy', () => {
  it('pluralises entries', () => {
    expect(entriesText(1)).toBe('1 entry');
    expect(entriesText(1204)).toBe('1,204 entries');
  });

  it('writes the footer, capped or exact', () => {
    expect(ledgerFooterText({ total: 123, capped: false, page: 2, pages: 3 })).toBe(
      '123 entries · page 2 of 3',
    );
    expect(ledgerFooterText({ total: 10_001, capped: true, page: null, pages: null })).toBe(
      '10,000+ entries',
    );
  });

  it('describes a verification result', () => {
    const ok = verifyResultCopy(
      {
        ok: true,
        count: 1204,
        failures: 0,
        head: 'a'.repeat(64),
        headSeq: 1204,
        anchor: '0'.repeat(64),
        firstBreak: null,
      },
      '2026-12-05T10:00:00.000Z',
      'Europe/London',
    );
    expect(ok).toEqual({
      tone: 'success',
      title: 'Chain intact: 1,204 entries verified',
      detail: 'Checked 10:00:00. Redacted entries verify through their retained digests.',
    });
    const bad = verifyResultCopy(
      {
        ok: false,
        count: 9,
        failures: 1,
        head: 'a'.repeat(64),
        headSeq: 9,
        anchor: '0'.repeat(64),
        firstBreak: { seq: 4, reasons: ['hash_mismatch'] },
      },
      '2026-12-05T10:00:00.000Z',
      'UTC',
    );
    expect(bad).toEqual({
      tone: 'danger',
      title: '1 entry failed verification',
      detail: 'First break at #4. Investigate before relying on this range.',
    });
  });

  it('explains every break reason', () => {
    for (const reason of LEDGER_BREAK_REASONS) expect(BREAK_REASON_COPY[reason]).toMatch(/\.$/);
    expect(breakReasonText('something_new')).toBe('A check failed.');
  });
});
