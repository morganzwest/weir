// Settings > General, Backups (NFR-05, ADR 0006 section 7): how the last backups of a self-hosted
// server went, for Owners and Admins. There is nothing to click: `weirctl` manages backups on the
// server.

import type { BackupStatus } from '@weir/schemas';
import { BACKUP_COPY } from '@weir/schemas';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@weir/ui';
import { Check, CircleX, Clock, TriangleAlert } from 'lucide-react';
import { backupRows } from '../../../../../lib/settings/backups';

const ICONS = { success: Check, warning: TriangleAlert, danger: CircleX, info: Clock };

export function BackupsCard({
  status,
  timeZone,
  now,
}: {
  status: BackupStatus;
  timeZone: string;
  now: Date;
}) {
  return (
    <Card className="max-w-[760px]">
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>{BACKUP_COPY.title}</h2>
          </CardTitle>
          <CardDescription>
            {status.nightly ? 'Weir saves itself every night. ' : ''}Restoring and storage are
            managed on the server with <code className="font-mono text-xs">weirctl</code>.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {backupRows(status, timeZone, now).map((row) => {
            const Icon = ICONS[row.tone];
            return (
              <li
                key={row.label}
                className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <p className="font-medium text-sm">{row.label}</p>
                  <p className="break-words text-muted-foreground text-sm">
                    {row.text}
                    {row.command ? (
                      <>
                        {' '}
                        <code className="font-mono text-foreground text-xs">{row.command}</code>
                      </>
                    ) : null}
                  </p>
                </div>
                <Badge variant={row.tone} className="flex-none">
                  <Icon aria-hidden="true" />
                  {row.state}
                </Badge>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
