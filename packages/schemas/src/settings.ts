// Settings tabs (T7.9, SPEC FR-04, FR-120, prototype gov-pages §4, D-42, D-159): the inputs of
// General, Workspaces and Data and privacy, the time zone list and copy.
// Shared by @weir/core (validation) and apps/console (forms).

import { z } from 'zod';

export {
  USAGE_ROLLUP_CRON,
  type UsageRollupOrgJob,
  usageRollupJobSchema,
  usageRollupOrgJobSchema,
} from './jobs';

/** Time zones offered in Settings > General (D-159). A stored zone outside the list is kept. */
export const ORG_TIME_ZONES = [
  'Europe/London',
  'Europe/Dublin',
  'Europe/Copenhagen',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'Asia/Singapore',
  'Australia/Sydney',
  'UTC',
] as const;

/**
 * True for a zone the runtime knows by IANA name (`Area/Location`) or `UTC`. Offset strings such
 * as `+05:00` and abbreviations are refused even where Intl accepts them: Postgres reads POSIX
 * offsets with the opposite sign, so the usage roll-up would count months in another zone.
 */
export function isValidTimeZone(value: string): boolean {
  if (value !== 'UTC' && !/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const trimmed = (min: number, max: number, short: string, long: string) =>
  z
    .string()
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(min, short).max(max, long));

/** "Save" on Settings > General. `expectedUpdatedAt` catches a stale form. */
export const updateOrgGeneralSchema = z.strictObject({
  name: trimmed(2, 80, 'Organisation name is required', 'Use at most 80 characters'),
  timeZone: z
    .string()
    .max(64)
    .refine(isValidTimeZone, { message: 'Choose a time zone from the list' }),
  expectedUpdatedAt: z.string().min(1).max(64),
});
export type UpdateOrgGeneral = z.input<typeof updateOrgGeneralSchema>;

const workspaceName = trimmed(2, 60, 'Name the workspace', 'Use at most 60 characters');
const workspaceDescription = z
  .string()
  .max(200, 'Use at most 200 characters')
  .transform((value) => value.trim());

/** "New workspace" dialog (FR-04). */
export const createWorkspaceSchema = z.strictObject({
  name: workspaceName,
  description: workspaceDescription.optional(),
  copyPolicies: z.boolean(),
});
export type CreateWorkspace = z.input<typeof createWorkspaceSchema>;

/** "Rename workspace" dialog. */
export const renameWorkspaceSchema = z.strictObject({
  workspaceId: z.string().min(1).max(100),
  name: workspaceName,
  description: workspaceDescription,
});
export type RenameWorkspace = z.input<typeof renameWorkspaceSchema>;

/** "Archive workspace" dialog: the name must be typed exactly (D-159). */
export const archiveWorkspaceSchema = z.strictObject({
  workspaceId: z.string().min(1).max(100),
  confirmName: z.string().max(200),
});

/** `YYYY-MM` of a calendar month. */
export const USAGE_PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Fixed copy of the Settings services (D-159). */
export const SETTINGS_COPY = {
  stale: 'Someone else changed these settings. Reload to see their changes.',
  duplicateWorkspace: 'A workspace with this name already exists.',
  primaryArchive: 'The primary workspace cannot be archived.',
  confirmName: 'Type the workspace name exactly to confirm.',
  alreadyArchived: 'This workspace is already archived.',
  notArchived: 'This workspace is not archived.',
  archivedWorkspace: 'This workspace is archived. Restore it in Settings to send events.',
  exportTooSoon: 'An export was already requested in the last 24 hours.',
} as const;
