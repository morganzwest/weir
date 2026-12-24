// Card header of the Contract page's cards: an h2 title, an optional description and action.

import { CardAction, CardDescription, CardHeader, CardTitle } from '@weir/ui';
import type { ReactNode } from 'react';

export function CardHead({
  title,
  description,
  action,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <CardHeader>
      <div className="min-w-0">
        <CardTitle>
          <h2>{title}</h2>
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </div>
      {action ? <CardAction>{action}</CardAction> : null}
    </CardHeader>
  );
}
