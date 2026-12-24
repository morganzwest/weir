// Spend against the daily budget (agents-pages §1, §2.4): warning above 70%, danger above 90%,
// width capped at 100%.

import { formatPence, spendLevel, spendPercent } from '@weir/schemas';
import { cn, Progress } from '@weir/ui';

export function SpendBar({
  spentMicroPence,
  budgetPence,
  className,
  label,
}: {
  spentMicroPence: number;
  budgetPence: number;
  className?: string;
  label: string;
}) {
  const level = spendLevel(spentMicroPence, budgetPence);
  return (
    <Progress
      aria-label={label}
      aria-valuetext={`${spendAmount(spentMicroPence)} of ${formatPence(budgetPence)}`}
      value={spendPercent(spentMicroPence, budgetPence)}
      variant={level === 'bad' ? 'danger' : level === 'warn' ? 'warning' : 'default'}
      className={cn('h-1.5', className)}
    />
  );
}

/** Spend today with two decimals (agents-pages: `£{spend}`). */
export function spendAmount(spentMicroPence: number): string {
  return formatPence(Math.round(spentMicroPence / 1_000_000));
}
