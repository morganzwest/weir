import type * as React from 'react';
import { Badge } from '../components/badge';

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

const RISK = {
  low: { tone: 'success', label: 'Low risk' },
  medium: { tone: 'warning', label: 'Medium risk' },
  high: { tone: 'danger', label: 'High risk' },
} as const satisfies Record<RiskLevel, { tone: 'success' | 'warning' | 'danger'; label: string }>;

type RiskBadgeProps = Omit<React.ComponentProps<'span'>, 'children'> & { risk: RiskLevel };

/** Approval and contract risk (prototype: word only, tone by level). */
function RiskBadge({ risk, ...props }: RiskBadgeProps) {
  const { tone, label } = RISK[risk];
  return (
    <Badge variant={tone} data-risk={risk} {...props}>
      {label}
    </Badge>
  );
}

export { RiskBadge, type RiskBadgeProps };
