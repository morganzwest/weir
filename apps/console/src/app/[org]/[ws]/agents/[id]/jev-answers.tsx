// A decision agent turn's Jev answers (D-309): each question with its type, the answer and how
// sure Jev was, the model that answered and the input tokens it spent. A turn decided on the
// rules' free checks says so.

import { formatMicroPence, type JevMatch } from '@weir/schemas';
import { jevAnswerRows } from '../../../../../lib/agents/decision-agents';

export function JevAnswers({
  rule,
  tokens,
  costMicroPence,
}: {
  rule: JevMatch;
  tokens: number;
  costMicroPence: number;
}) {
  const rows = jevAnswerRows(rule.jev);
  if (!rule.jev) {
    return <span className="block text-[11.5px] text-muted-foreground">Free checks only</span>;
  }
  return (
    <div className="mt-1 grid gap-0.5 text-[11.5px]">
      <ul className="grid gap-0.5" aria-label="Jev answers">
        {rows.map((row) => (
          <li key={row.name} className="flex flex-wrap gap-x-1.5">
            <span className="font-mono">{row.name}</span>
            <span className="text-muted-foreground">({row.type})</span>
            <span className="font-medium">{row.value}</span>
            <span className="text-muted-foreground">{row.confidence}</span>
          </li>
        ))}
      </ul>
      <span className="text-muted-foreground">
        <span className="font-mono">{rule.jev.model}</span> · {tokens.toLocaleString('en-GB')}{' '}
        tokens · {formatMicroPence(costMicroPence)}
      </span>
    </div>
  );
}
