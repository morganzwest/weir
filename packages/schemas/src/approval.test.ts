import { describe, expect, it } from 'vitest';
import {
  APPROVAL_COPY,
  APPROVAL_SUMMARY,
  type ApprovalFormField,
  approvalContextOf,
  approvalLedgerType,
  approvalNumberOf,
  approvalRoleAllows,
  approvalSlaJobSchema,
  checkApprovalValues,
  decideApprovalSchema,
  delegateApprovalSchema,
  HIDDEN_VALUE,
  isSecretKey,
  parkedStepResolutionSchema,
  prefilledApprovalValues,
  renderedApprovalField,
} from './approval';

describe('approval rules (FR-80..84, D-28, D-98, D-132)', () => {
  it('lets only roles at or above the step role decide (SPEC §2.1)', () => {
    expect(['owner', 'admin', 'approver'].map((r) => approvalRoleAllows(r, 'approver'))).toEqual([
      true,
      true,
      true,
    ]);
    expect(['owner', 'admin', 'approver'].map((r) => approvalRoleAllows(r, 'admin'))).toEqual([
      true,
      true,
      false,
    ]);
    expect(['owner', 'admin', 'approver'].map((r) => approvalRoleAllows(r, 'owner'))).toEqual([
      true,
      false,
      false,
    ]);
    for (const role of ['builder', 'viewer', 'nobody']) {
      expect(approvalRoleAllows(role, 'approver')).toBe(false);
    }
    expect(APPROVAL_COPY.roleRequired('admin')).toBe(
      'Only an admin or owner can decide this approval.',
    );
  });

  it('requires a comment to reject and trims comments (FR-82)', () => {
    expect(decideApprovalSchema.parse({ decision: 'approved' })).toEqual({ decision: 'approved' });
    expect(decideApprovalSchema.parse({ decision: 'approved', comment: '  ' })).toEqual({
      decision: 'approved',
    });
    const reject = decideApprovalSchema.safeParse({ decision: 'rejected', comment: ' ' });
    expect(reject.success).toBe(false);
    expect(reject.error?.issues[0]).toMatchObject({
      path: ['comment'],
      message: APPROVAL_COPY.commentRequired,
    });
    expect(
      decideApprovalSchema.parse({ decision: 'rejected', comment: ' Not ready yet. ' }),
    ).toEqual({ decision: 'rejected', comment: 'Not ready yet.' });
    expect(
      decideApprovalSchema.safeParse({ decision: 'rejected', comment: 'x'.repeat(2001) }).success,
    ).toBe(false);
    expect(decideApprovalSchema.safeParse({ decision: 'maybe' }).success).toBe(false);
    expect(decideApprovalSchema.safeParse({ decision: 'approved', by: 'me' }).success).toBe(false);
  });

  it('summarises with step and flow names only (D-95)', () => {
    expect(APPROVAL_SUMMARY.requested('Finance approval', 'Refund')).toBe(
      'Finance approval requested (Refund)',
    );
    expect(APPROVAL_SUMMARY.decided('Finance approval', 'Refund', 'rejected')).toBe(
      'Finance approval rejected (Refund)',
    );
    expect(APPROVAL_SUMMARY.withdrawn('Finance approval', 'Refund')).toBe(
      'Finance approval withdrawn (Refund)',
    );
    expect(APPROVAL_SUMMARY.slaBreached('Finance approval', 'Refund')).toBe(
      'Finance approval past SLA (Refund)',
    );
    expect(approvalLedgerType('approved')).toBe('approval.granted');
    expect(approvalLedgerType('rejected')).toBe('approval.rejected');
    expect(APPROVAL_COPY.log.waiting('approver')).toBe(
      'Waiting for an approver in the approvals inbox',
    );
  });

  it('hides credentials in the context at any depth and keeps everything else', () => {
    const context = approvalContextOf({
      reservationId: 'AA-26001',
      amount: 40,
      Password: 'hunter2',
      guest: { name: 'Jane', 'api-key': 'k', cards: [{ cardNumber: '4111', last4: '1111' }] },
      tokens: 12,
    });
    expect(context).toEqual({
      reservationId: 'AA-26001',
      amount: 40,
      Password: HIDDEN_VALUE,
      guest: {
        name: 'Jane',
        'api-key': HIDDEN_VALUE,
        cards: [{ cardNumber: HIDDEN_VALUE, last4: '1111' }],
      },
      tokens: 12,
    });
    expect(isSecretKey('access_token')).toBe(true);
    expect(isSecretKey('Authorization')).toBe(true);
    expect(isSecretKey('pinned')).toBe(false);
    expect(isSecretKey('tokens')).toBe(false);
    expect(approvalContextOf('text')).toEqual({ value: 'text' });
    expect(approvalContextOf(undefined)).toEqual({});
    const sneaky = approvalContextOf(JSON.parse('{"__proto__":{"polluted":true}}'));
    expect(Object.getPrototypeOf(sneaky)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('validates the SLA job and the resolution handed to the engine', () => {
    expect(
      approvalSlaJobSchema.safeParse({ approvalId: 'apr_01jbz8k7m2n3p4q5r6s7t8v9wx' }).success,
    ).toBe(true);
    expect(
      approvalSlaJobSchema.safeParse({ approvalId: 'run_01jbz8k7m2n3p4q5r6s7t8v9wx' }).success,
    ).toBe(false);
    expect(
      parkedStepResolutionSchema.safeParse({
        stepId: 'stp_01jbz8k7m2n3p4q5r6s7t8v9wx',
        port: 'rejected',
        output: { decision: 'rejected' },
      }).success,
    ).toBe(true);
    expect(
      parkedStepResolutionSchema.safeParse({
        stepId: 'stp_01jbz8k7m2n3p4q5r6s7t8v9wx',
        port: 'true',
        output: {},
      }).success,
    ).toBe(false);
  });
});

describe('approval delegation (D-279)', () => {
  it('takes a member ID only', () => {
    const toUserId = 'usr_01jf0000000000000000000000';
    expect(delegateApprovalSchema.parse({ toUserId })).toEqual({ toUserId });
    expect(
      delegateApprovalSchema.safeParse({ toUserId: 'mem_01jf0000000000000000000000' }).success,
    ).toBe(false);
    expect(delegateApprovalSchema.safeParse({ toUserId, note: 'x' }).success).toBe(false);
  });

  it('names the step and flow on the ledger, and who may receive it in refusals', () => {
    expect(APPROVAL_SUMMARY.delegated('Finance approval', 'Refunds')).toBe(
      'Finance approval delegated (Refunds)',
    );
    expect(APPROVAL_COPY.delegate.notEligible('owner')).toBe(
      'Choose a member who can decide this approval: an owner.',
    );
  });
});

describe('approval details and fields (D-314)', () => {
  const fields: ApprovalFormField[] = [
    { key: 'amount', label: 'Amount', type: 'number', value: 40, required: true, min: 0, max: 120 },
    {
      key: 'guestEmail',
      label: 'Email to the guest',
      type: 'longtext',
      value: 'Dear guest',
      required: true,
    },
    { key: 'note', label: 'Note', type: 'text', value: '', required: false },
  ];

  it('renders a field from its template text', () => {
    expect(
      renderedApprovalField(
        { key: 'amount', label: 'Amount', type: 'number', required: true, min: 0 },
        ' 120.5 ',
      ),
    ).toEqual({
      key: 'amount',
      label: 'Amount',
      type: 'number',
      value: 120.5,
      required: true,
      min: 0,
    });
    expect(
      renderedApprovalField({ key: 'amount', label: 'Amount', type: 'number' }, 'unknown').value,
    ).toBeNull();
    expect(
      renderedApprovalField({ key: 'note', label: 'Note', type: 'text' }, 'x'.repeat(600)).value,
    ).toHaveLength(500);
    expect(
      renderedApprovalField({ key: 'note', label: 'Note', type: 'longtext' }, '  Hi\n').value,
    ).toBe('Hi');
  });

  it('reads numbers the way people type them', () => {
    expect(approvalNumberOf('£1,250.50')).toBe(1250.5);
    expect(approvalNumberOf('40')).toBe(40);
    expect(approvalNumberOf('-3')).toBe(-3);
    expect(approvalNumberOf('four')).toBeNull();
    expect(approvalNumberOf('')).toBeNull();
    expect(approvalNumberOf(null)).toBeNull();
  });

  it('keeps prefilled values when nothing is given, and says nothing changed', () => {
    expect(checkApprovalValues(fields)).toEqual({
      ok: true,
      values: { amount: 40, guestEmail: 'Dear guest', note: '' },
      edited: [],
    });
  });

  it('takes edited values and names the changed keys only', () => {
    expect(checkApprovalValues(fields, { amount: '35', guestEmail: 'Dear guest' })).toEqual({
      ok: true,
      values: { amount: 35, guestEmail: 'Dear guest', note: '' },
      edited: ['amount'],
    });
  });

  it('refuses blanks in required fields, bad numbers, out of range and unknown keys', () => {
    const result = checkApprovalValues(fields, { amount: '500', guestEmail: '  ', other: 'x' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([
      { key: 'other', message: 'other is not a field of this approval.' },
      { key: 'amount', message: 'Amount must be at most 120.' },
      { key: 'guestEmail', message: 'Fill in Email to the guest.' },
    ]);
    const nan = checkApprovalValues(fields, { amount: 'lots' });
    expect(nan.ok ? [] : nan.issues).toEqual([
      { key: 'amount', message: 'Amount must be a number.' },
    ]);
    const blank = checkApprovalValues(fields, { amount: '' });
    expect(blank.ok ? [] : blank.issues).toEqual([{ key: 'amount', message: 'Fill in Amount.' }]);
    const low = checkApprovalValues(fields, { amount: -1 });
    expect(low.ok ? [] : low.issues).toEqual([
      { key: 'amount', message: 'Amount must be at least 0.' },
    ]);
  });

  it('caps long text', () => {
    const long = checkApprovalValues(fields, { note: 'x'.repeat(501) });
    expect(long.ok ? [] : long.issues).toEqual([
      { key: 'note', message: 'Note can be at most 500 characters.' },
    ]);
  });

  it('gives the prefilled values for a rejection', () => {
    expect(prefilledApprovalValues(fields)).toEqual({
      amount: 40,
      guestEmail: 'Dear guest',
      note: '',
    });
  });

  it('accepts values with a decision', () => {
    expect(
      decideApprovalSchema.parse({ decision: 'approved', values: { amount: '35', note: null } })
        .values,
    ).toEqual({ amount: '35', note: null });
  });
});
