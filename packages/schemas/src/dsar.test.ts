import { describe, expect, it } from 'vitest';
import {
  DSAR_CONFIRM_WORD,
  dsarCandidates,
  dsarExportSummary,
  dsarRedactDescription,
  dsarRedactInputSchema,
  dsarRedactionSummary,
  dsarScrubKeys,
  dsarSearchInputSchema,
  dsarSearchKeys,
} from './dsar';

const counts = {
  events: 2,
  runs: 1,
  steps: 4,
  agentTurns: 1,
  messages: 0,
  approvals: 1,
  handoffs: 2,
  shadowRuns: 0,
  ledger: 9,
};

describe('dsar rules', () => {
  it('needs 3 to 200 characters', () => {
    expect(dsarSearchInputSchema.safeParse({ q: ' ab ' }).success).toBe(false);
    expect(dsarSearchInputSchema.safeParse({ q: 'x'.repeat(201) }).success).toBe(false);
    expect(dsarSearchInputSchema.parse({ q: ' Amelia Hart ' }).q).toBe('Amelia Hart');
  });

  it('builds exact candidates for names, emails, references and phones', () => {
    expect(dsarCandidates('amelia hart')).toEqual(
      expect.arrayContaining(['amelia hart', 'AMELIA HART', 'Amelia Hart']),
    );
    expect(dsarCandidates('Amelia.Hart@Example.com')).toContain('amelia.hart@example.com');
    expect(dsarCandidates('aa-24811')).toContain('AA-24811');
    expect(dsarCandidates('+44 7700 900123')).toEqual(
      expect.arrayContaining(['+44 7700 900123', '447700900123', '+447700900123']),
    );
  });

  it('searches the PII fields plus the reservation reference and scrubs the free-text keys', () => {
    expect(dsarSearchKeys(['guestName', 'email'])).toEqual(['guestName', 'email', 'reservationId']);
    expect(dsarScrubKeys(['guestName'])).toEqual(
      expect.arrayContaining([
        'guestName',
        'message',
        'reason',
        'reply',
        'text',
        'comment',
        'summary',
      ]),
    );
  });

  it('needs the exact confirmation word', () => {
    const base = { q: 'Amelia Hart', reason: 'erasure_request' };
    expect(dsarRedactInputSchema.safeParse({ ...base, confirm: 'redact' }).success).toBe(false);
    expect(dsarRedactInputSchema.safeParse({ ...base, confirm: DSAR_CONFIRM_WORD }).success).toBe(
      true,
    );
  });

  it('writes summaries that name neither the subject nor a person', () => {
    expect(dsarExportSummary(counts)).toBe(
      'Subject access export for one subject: 2 events, 1 run',
    );
    expect(dsarRedactionSummary('erasure_request', counts)).toBe(
      'Personal data redacted for one subject (Erasure request (GDPR Art. 17)): 9 ledger payloads, 2 events',
    );
    expect(dsarRedactDescription('Amelia Hart', counts)).toBe(
      'Removes personal fields matching “Amelia Hart” from 2 events, 1 run, 1 agent turn, 1 approval, 2 hand-offs and 9 ledger payloads. This cannot be undone.',
    );
    expect(dsarRedactDescription('Amelia Hart', { ...counts, shadowRuns: 1 })).toContain(
      '9 ledger payloads. Deletes 1 shadow run. This cannot be undone.',
    );
  });
});
