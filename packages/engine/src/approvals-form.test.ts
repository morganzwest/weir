// D-314: what an approval shows the approver, rendered from the run when it parks.

import type { FlowNodeOf } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { detailsOf, fieldsOf } from './approvals';
import type { RunContext } from './types';

const context = {
  template: {
    event: { data: { reservationId: '20270115-00042', amount: 250 } },
    steps: {
      'Assess and draft': { amount: 0, guestEmail: 'Dear guest,\nThere is nothing to refund.' },
    },
    run: {},
  },
} as unknown as RunContext;

const node = (cfg: Partial<FlowNodeOf<'approval'>['cfg']>): FlowNodeOf<'approval'> =>
  ({
    id: 'ap',
    type: 'approval',
    name: 'Approve the refund',
    x: 0,
    y: 0,
    cfg: { title: 'Refund', role: 'approver', sla: 'PT4H', ...cfg },
  }) as FlowNodeOf<'approval'>;

describe('approval details and fields (D-314)', () => {
  it('renders the details, or none when blank', () => {
    expect(detailsOf(node({ details: 'Booking {{ event.data.reservationId }}' }), context)).toBe(
      'Booking 20270115-00042',
    );
    expect(detailsOf(node({ details: '  ' }), context)).toBeNull();
    expect(detailsOf(node({}), context)).toBeNull();
  });

  it('cuts long details to the limit', () => {
    const details = detailsOf(node({ details: 'x'.repeat(5000) }), context);
    expect(details).toHaveLength(4000);
    expect(details?.endsWith('…')).toBe(true);
  });

  it('prefills each field from its template, reading numbers', () => {
    expect(
      fieldsOf(
        node({
          fields: [
            {
              key: 'amount',
              label: 'Amount',
              type: 'number',
              value: '{{ steps["Assess and draft"].amount }}',
              required: true,
              min: 0,
              max: 250,
            },
            {
              key: 'guestEmail',
              label: 'Email to the guest',
              type: 'longtext',
              value: '{{ steps["Assess and draft"].guestEmail }}',
            },
            { key: 'note', label: 'Note', type: 'text' },
          ],
        }),
        context,
      ),
    ).toEqual([
      {
        key: 'amount',
        label: 'Amount',
        type: 'number',
        value: 0,
        required: true,
        min: 0,
        max: 250,
      },
      {
        key: 'guestEmail',
        label: 'Email to the guest',
        type: 'longtext',
        value: 'Dear guest,\nThere is nothing to refund.',
        required: false,
      },
      { key: 'note', label: 'Note', type: 'text', value: '', required: false },
    ]);
    expect(fieldsOf(node({}), context)).toBeNull();
    expect(fieldsOf(node({ fields: [] }), context)).toBeNull();
  });
});
