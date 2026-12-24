// Versions tab (prototype agents-pages §5, SPEC FR-31, D-115): every published version, newest
// first, with its change note, who published it and when. Earlier versions stay valid for callers
// that pin them.

import type { ContractVersionItem } from '@weir/core';
import { Badge, Card, CardContent } from '@weir/ui';
import { formatDateTime } from '../../../../../lib/events/format';

export function VersionsTab({
  versions,
  timeZone,
}: {
  versions: ContractVersionItem[];
  timeZone: string;
}) {
  return (
    <Card>
      <CardContent className="pt-[18px]">
        <ol className="flex flex-col" aria-label="Versions">
          {versions.map((version, index) => (
            <li
              key={version.version}
              className="flex items-start gap-3 border-b py-3 last:border-b-0"
            >
              <Badge variant={index === 0 ? 'success' : 'outline'}>v{version.version}</Badge>
              <div className="min-w-0 flex-1">
                <div className="break-words font-medium text-[13.5px]">{version.note}</div>
                <div className="text-muted-foreground text-xs">
                  {version.publishedByName ?? 'Former member'} ·{' '}
                  <time dateTime={version.createdAt}>
                    {formatDateTime(version.createdAt, timeZone)}
                  </time>
                </div>
              </div>
              {index === 0 ? <Badge variant="secondary">Current</Badge> : null}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}
