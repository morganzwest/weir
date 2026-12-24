// Input validation in append() happens before any SQL, so these run without a database.
// The database behaviour is covered by ledger.int.test.ts.

import { newId, type TenantCtx, type Tx } from '@weir/db';
import { NotFound, ValidationFailed } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { append, type LedgerInput, parseLedgerInput, summaryNamesPerson } from './append';

const orgId = newId('org');
const workspaceId = newId('ws');
const ctx: TenantCtx = {
  orgId,
  workspaceIds: [workspaceId],
  actor: { kind: 'system', id: 'test', label: 'Test' },
};

const valid: LedgerInput = {
  workspaceId,
  type: 'event.received',
  actor: { kind: 'api', id: 'key_1', label: 'Booking API' },
  subject: { kind: 'event', id: newId('evt') },
  correlationId: newId('cor'),
  summary: 'Event guest.checkin.requested received',
  payload: { status: 'accepted' },
};

/** A transaction that fails the test if append() reaches the database. */
function unreachableTx(): { tx: Tx; execute: ReturnType<typeof vi.fn> } {
  const execute = vi.fn(() => {
    throw new Error('append() must validate before touching the database');
  });
  return { tx: { execute } as unknown as Tx, execute };
}

describe('parseLedgerInput', () => {
  it('accepts a complete entry and defaults payload and correlation', () => {
    const { payload: _p, correlationId: _c, ...rest } = valid;
    expect(parseLedgerInput(rest)).toMatchObject({ payload: {}, correlationId: null });
  });

  it.each([
    ['an unknown type', { type: 'event.exploded' }],
    ['an empty summary', { summary: '   ' }],
    ['a summary over 1000 characters', { summary: 'x'.repeat(1001) }],
    ['a subject ID with the hash separator', { subject: { kind: 'event', id: 'evt|1' } }],
    ['an actor without a label', { actor: { kind: 'api', id: 'key_1' } }],
    ['a correlation ID that is not a TypeID', { correlationId: 'abc' }],
    ['a workspace ID that is not a TypeID', { workspaceId: 'ws_nope' }],
    ['a payload that is an array', { payload: [1, 2] }],
    ['a payload with a non-finite number', { payload: { amount: Number.POSITIVE_INFINITY } }],
    ['a payload with a Date', { payload: { at: new Date(0) } }],
    ['a payload with a NUL character', { payload: { note: 'a\u0000b' } }],
    ['a payload key with a NUL character', { payload: { 'a\u0000': 1 } }],
  ])('rejects %s', (_name, change) => {
    expect(() => parseLedgerInput({ ...valid, ...change })).toThrow(ValidationFailed);
  });

  it('names the offending payload path without echoing its value', () => {
    try {
      parseLedgerInput({ ...valid, payload: { guest: { email: 'a\u0000@example.com' } } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationFailed);
      const failure = error as ValidationFailed;
      expect(failure.issues).toEqual([expect.objectContaining({ path: 'payload.guest.email' })]);
      expect(JSON.stringify(failure.toProblemDetails())).not.toContain('example.com');
    }
  });
});

describe('summaries name no person (D-76)', () => {
  const person = { kind: 'human', id: 'usr_1', label: 'Morgan West' };

  it('refuses a summary that contains a human actor label', () => {
    try {
      parseLedgerInput({
        ...valid,
        actor: person,
        summary: 'Morgan West exported 3 ledger entries',
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationFailed);
      expect((error as ValidationFailed).issues).toEqual([
        expect.objectContaining({ path: 'summary' }),
      ]);
    }
  });

  it('accepts an impersonal summary from a human actor', () => {
    expect(
      parseLedgerInput({ ...valid, actor: person, summary: 'Exported 3 ledger entries' }).summary,
    ).toBe('Exported 3 ledger entries');
  });

  it('allows labels of non-human actors, such as an API key name', () => {
    expect(() =>
      parseLedgerInput({ ...valid, summary: 'order.created accepted from Booking API' }),
    ).not.toThrow();
  });

  it.each([
    ['the whole label', 'Zoë', 'Integrity check by Zoë: 3 entries', true],
    ['the label inside a longer word', 'Zoë', 'Zoëtrope created', false],
    ['a one-letter label', 'a', 'a person did it', false],
    ['regex characters in the label', '(Ann)', 'Checked by (Ann)', true],
  ])('handles %s', (_name, label, summary, expected) => {
    expect(summaryNamesPerson(summary, { kind: 'human', label })).toBe(expected);
  });

  it('refuses a summary that names the human in the tenant context, without querying', async () => {
    const { tx, execute } = unreachableTx();
    const asPerson: TenantCtx = { ...ctx, actor: person };
    await expect(
      append(tx, asPerson, { ...valid, summary: 'Integrity check by Morgan West: 3 entries' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('append', () => {
  it('refuses a workspace outside the tenant context without querying', async () => {
    const { tx, execute } = unreachableTx();
    await expect(append(tx, ctx, { ...valid, workspaceId: newId('ws') })).rejects.toBeInstanceOf(
      NotFound,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses invalid input without querying', async () => {
    const { tx, execute } = unreachableTx();
    await expect(append(tx, ctx, { ...valid, summary: '' })).rejects.toBeInstanceOf(
      ValidationFailed,
    );
    expect(execute).not.toHaveBeenCalled();
  });
});
