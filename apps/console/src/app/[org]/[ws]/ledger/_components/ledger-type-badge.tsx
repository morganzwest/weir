// Ledger entry type badge (prototype `ltypeBadge`): the type itself in mono, tinted by kind. The
// word is the type, so colour is never the only signal.

import { Badge, cn } from '@weir/ui';
import { ledgerTypeTone } from '../../../../../lib/ledger-ui';

export function LedgerTypeBadge({ type, className }: { type: string; className?: string }) {
  return (
    <Badge variant={ledgerTypeTone(type)} className={cn('font-mono text-[11.5px]', className)}>
      {type}
    </Badge>
  );
}
