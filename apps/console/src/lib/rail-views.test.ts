import { describe, expect, it } from 'vitest';
import { API_VIEWS, BILLING_VIEWS, billingView, pickView, viewHref } from './rail-views';

describe('rail page views (D-338)', () => {
  it('picks a known view and falls back to the first', () => {
    expect(pickView(API_VIEWS, 'sdk')).toBe('sdk');
    expect(pickView(API_VIEWS, 'nope')).toBe('http');
    expect(pickView(API_VIEWS, undefined)).toBe('http');
  });

  it('opens Billing on the tab a link implies', () => {
    expect(billingView({})).toBe('plan');
    expect(billingView({ view: 'alerts' })).toBe('alerts');
    // A spend alert notification links to `?alert=spa_…`.
    expect(billingView({ alert: 'spa_01' })).toBe('alerts');
    // Older spend links carry only the filters.
    expect(billingView({ range: '90' })).toBe('spend');
    expect(billingView({ workspace: 'ws_1' })).toBe('spend');
    expect(billingView({ view: 'plan', alert: 'spa_01' })).toBe('plan');
    expect(BILLING_VIEWS.map((v) => v.label)).toEqual([
      'Plan and invoices',
      'Model spend',
      'Spend alerts',
    ]);
  });

  it('links the first view without a query', () => {
    expect(viewHref('/a/ws/settings/billing', BILLING_VIEWS, 'plan')).toBe(
      '/a/ws/settings/billing',
    );
    expect(viewHref('/a/ws/settings/billing', BILLING_VIEWS, 'alerts')).toBe(
      '/a/ws/settings/billing?view=alerts',
    );
  });
});
