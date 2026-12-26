// The red notice at the top of every page while the backups of a self-hosted server do not work
// (NFR-05, ADR 0006 section 7). The layout shows it to Owners and Admins only.

import { BACKUP_COPY, type BackupProblem, backupProblemText } from '@weir/schemas';
import { Alert, AlertDescription, AlertTitle } from '@weir/ui';
import { CircleX } from 'lucide-react';

export function BackupNotice({
  problems,
  timeZone,
}: {
  problems: readonly BackupProblem[];
  timeZone: string;
}) {
  if (problems.length === 0) return null;
  return (
    <Alert variant="danger" className="mb-4">
      <CircleX aria-hidden="true" />
      <AlertTitle>{BACKUP_COPY.notWorking}</AlertTitle>
      <AlertDescription>
        <p>
          {problems.map((problem) => backupProblemText(problem, timeZone)).join(' ')} On the server,
          run <code className="font-mono text-xs">{BACKUP_COPY.doctor}</code>
        </p>
      </AlertDescription>
    </Alert>
  );
}
