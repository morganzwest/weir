import { describe, expect, it } from 'vitest';
import {
  APPROVAL_INBOX_MAX,
  approvalContextRows,
  approvalInboxRequestSchema,
  approvalListLine,
  approvalOutcomes,
  approvalPastSla,
  humaniseKey,
} from './approval-inbox';

describe('approval inbox request (FR-81)', () => {
  it('defaults to the pending tab and the inbox maximum', () => {
    expect(approvalInboxRequestSchema.parse({})).toEqual({
      tab: 'pending',
      limit: APPROVAL_INBOX_MAX,
    });
    expect(approvalInboxRequestSchema.parse({ tab: 'decided', limit: 4 })).toEqual({
      tab: 'decided',
      limit: 4,
    });
  });

  it('refuses unknown tabs and limits outside 1..80', () => {
    expect(approvalInboxRequestSchema.safeParse({ tab: 'all' }).success).toBe(false);
    expect(approvalInboxRequestSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(approvalInboxRequestSchema.safeParse({ limit: 81 }).success).toBe(false);
    expect(approvalInboxRequestSchema.safeParse({ limit: 2.5 }).success).toBe(false);
    expect(approvalInboxRequestSchema.safeParse({ tab: 'pending', extra: 1 }).success).toBe(false);
  });
});

describe('approval context rows (prototype main-pages.md §7, D-135)', () => {
  it('shows the prototype fields in order, with amount and budget formatted', () => {
    expect(
      approvalContextRows({
        reason: 'Left one night early',
        amount: 160,
        currency: 'EUR',
        reservationId: 'AA-24811',
        guestName: 'Amelia Hart',
        unit: 'Arvel 4B',
        requestedTime: '11:00',
        clientId: 'ACME',
        city: 'Leeds',
        budget: 2800,
      }),
    ).toEqual([
      { label: 'Guest', value: 'Amelia Hart' },
      { label: 'Reservation', value: 'AA-24811' },
      { label: 'Apartment', value: 'Arvel 4B' },
      { label: 'Requested time', value: '11:00' },
      { label: 'Amount', value: 'EUR 160.00' },
      { label: 'Client', value: 'ACME' },
      { label: 'City', value: 'Leeds' },
      { label: 'Budget', value: '£2,800 per month' },
      { label: 'Guest said', value: 'Left one night early' },
    ]);
  });

  it('defaults the currency to GBP and falls back to the description', () => {
    expect(approvalContextRows({ amount: '40.5', description: 'Radiator is cold' })).toEqual([
      { label: 'Amount', value: 'GBP 40.50' },
      { label: 'Guest said', value: 'Radiator is cold' },
    ]);
  });

  it('adds other top-level values with readable labels, skipping hidden and nested ones', () => {
    expect(
      approvalContextRows({
        orderId: 'O-1',
        express_delivery: true,
        itemCount: 1200,
        password: '[hidden]',
        payment: { amount: 3 },
        notes: '',
        tags: ['a'],
        empty: null,
      }),
    ).toEqual([
      { label: 'Order ID', value: 'O-1' },
      { label: 'Express delivery', value: 'Yes' },
      { label: 'Item count', value: '1,200' },
    ]);
  });

  it('shows at most 12 rows and clips long values', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field${i}`, 'x']));
    expect(approvalContextRows(many)).toHaveLength(12);
    const [row] = approvalContextRows({ guestName: 'y'.repeat(600) });
    expect(row?.value).toHaveLength(300);
    expect(row?.value.endsWith('…')).toBe(true);
  });

  it('ignores a context that is not an object', () => {
    expect(approvalContextRows(null)).toEqual([]);
    expect(approvalContextRows('text')).toEqual([]);
  });

  it('reads guest or client, then reservation or city, for the list line', () => {
    expect(approvalListLine({ guestName: 'Amelia Hart', reservationId: 'AA-1' })).toEqual({
      who: 'Amelia Hart',
      where: 'AA-1',
    });
    expect(approvalListLine({ clientId: 'ACME', city: 'Leeds' })).toEqual({
      who: 'ACME',
      where: 'Leeds',
    });
    expect(approvalListLine({ guestName: '', reservationId: 7 })).toEqual({
      who: null,
      where: '7',
    });
    expect(approvalListLine({ guestName: { nested: true } })).toEqual({ who: null, where: null });
    expect(approvalListLine([])).toEqual({ who: null, where: null });
  });

  it('humanises keys in sentence case', () => {
    expect(humaniseKey('conversationId')).toBe('Conversation ID');
    expect(humaniseKey('callback_url')).toBe('Callback URL');
    expect(humaniseKey('VIP-level')).toBe('VIP level');
    expect(humaniseKey('apiResponseJSON')).toBe('API response JSON');
  });
});

describe('approval outcomes (prototype "If approved" / "If rejected")', () => {
  const snapshot = {
    nodes: [
      { id: 'ok', name: 'Duty manager sign-off', type: 'approval' },
      { id: 'yes', name: 'Confirm early arrival', type: 'message' },
      { id: 'no', name: 'Tell guest to arrive at 15:00', type: 'message' },
    ],
    edges: [
      { from: 'ok', to: 'yes', port: 'approved' },
      { from: 'ok', to: 'no', port: 'rejected' },
    ],
  };

  it('names the step each port leads to', () => {
    expect(approvalOutcomes(snapshot, 'ok')).toEqual({
      approved: 'Confirm early arrival',
      rejected: 'Tell guest to arrive at 15:00',
    });
  });

  it('is null for an unconnected port and tolerates odd snapshots', () => {
    expect(approvalOutcomes({ ...snapshot, edges: snapshot.edges.slice(0, 1) }, 'ok')).toEqual({
      approved: 'Confirm early arrival',
      rejected: null,
    });
    expect(approvalOutcomes(null, 'ok')).toEqual({ approved: null, rejected: null });
    expect(approvalOutcomes({ nodes: 'x', edges: [{}] }, 'ok')).toEqual({
      approved: null,
      rejected: null,
    });
  });
});

describe('past SLA (FR-83)', () => {
  const due = '2026-12-05T10:15:00.000Z';
  it('is past once the due time passes or the SLA job marked it, while pending', () => {
    const now = Date.parse('2026-12-05T10:14:59.000Z');
    expect(approvalPastSla({ status: 'pending', slaDueAt: due, slaBreachedAt: null }, now)).toBe(
      false,
    );
    expect(
      approvalPastSla({ status: 'pending', slaDueAt: due, slaBreachedAt: null }, now + 1000),
    ).toBe(true);
    expect(approvalPastSla({ status: 'pending', slaDueAt: due, slaBreachedAt: due }, now)).toBe(
      true,
    );
    expect(
      approvalPastSla({ status: 'approved', slaDueAt: due, slaBreachedAt: due }, now + 1000),
    ).toBe(false);
  });
});
