// Formatting for the Spend view and spend alert form (D-283, D-284). Amounts arrive in integer
// micro-pence (1p = 1,000,000) or pence and are shown as pounds sterling; days are `YYYY-MM-DD`
// in the organisation's time zone and are labelled as calendar dates (no zone conversion).

import { MICRO_PENCE_PER_PENNY, SPEND_ALERT_LIMITS } from '@weir/schemas';

/** Pounds as a chart value (a float, for the axis scale only; labels use poundsLabel). */
export const microToPounds = (micro: number): number => micro / MICRO_PENCE_PER_PENNY / 100;

/** "£1,234.56" from micro-pence. */
export function poundsLabel(micro: number): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(
    microToPounds(micro),
  );
}

/** An axis tick: "£0", "£25", "£1.5k". */
export function poundsTick(pounds: number): string {
  if (pounds >= 1000)
    return `£${(pounds / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 })}k`;
  return `£${pounds.toLocaleString('en-GB', { maximumFractionDigits: pounds < 10 ? 2 : 0 })}`;
}

/** "18.6m", "4,210": tokens and call counts. */
export function countLabel(n: number): string {
  if (n >= 100_000) {
    return new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 }).format(
      n,
    );
  }
  return n.toLocaleString('en-GB');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "8 Dec" for an axis tick. */
export function dayTick(day: string): string {
  const [, month = '1', date = '1'] = day.split('-');
  return `${Number(date)} ${MONTHS[Number(month) - 1] ?? ''}`;
}

/** "Tue 8 Dec 2026" for tooltips and tables. */
export function dayLabel(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
    .format(date)
    .replace(',', '');
}

/**
 * Whole pence from what someone typed as pounds ("50", "£1,250.5", "0.75"), or null when it is
 * not an amount from £0.01 to £1,000,000 with at most two decimal places.
 */
export function parsePounds(text: string): number | null {
  const cleaned = text.trim().replace(/^£/, '').replaceAll(',', '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole = '0', fraction = ''] = cleaned.split('.');
  const pence = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(pence) || pence < 1 || pence > SPEND_ALERT_LIMITS.thresholdPenceMax) {
    return null;
  }
  return pence;
}

/** "50.00" to prefill the amount field. */
export const penceInput = (pence: number | null): string =>
  pence === null ? '' : (pence / 100).toFixed(2);

/** A whole percentage from 1 to 100, or null. */
export function parsePercent(text: string): number | null {
  const cleaned = text.trim().replace(/%$/, '').trim();
  if (!/^\d{1,3}$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return n >= SPEND_ALERT_LIMITS.percentMin && n <= SPEND_ALERT_LIMITS.percentMax ? n : null;
}

/** The Billing tab URL with the Spend filters (`?range=90&workspace=ws_…`), keeping others out. */
export function spendViewHref(
  base: string,
  view: { days: number; workspaceId: string | null },
): string {
  // D-338: the Model spend tab of Billing and usage.
  const query = new URLSearchParams({ view: 'spend' });
  if (view.days !== 30) query.set('range', String(view.days));
  if (view.workspaceId) query.set('workspace', view.workspaceId);
  return `${base}?${query}`;
}
