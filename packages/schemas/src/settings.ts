// Settings tabs (T7.9, SPEC FR-04, FR-120, prototype gov-pages §4, D-42, D-159): the inputs of
// General, Workspaces, Billing and Data and privacy, the time zone list, plan labels and copy.
// Shared by @weir/core (validation) and apps/console (forms).

import { z } from 'zod';
import { typeIdString } from './event';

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

export const PLAN_VALUES = ['trial', 'team', 'business', 'enterprise'] as const;
export type Plan = (typeof PLAN_VALUES)[number];

export const PLAN_LABELS: Record<Plan, string> = {
  trial: 'Trial',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
};

/** Plans offered in "Talk to us about your plan" (D-42: no prices, sales-led). */
export const PLAN_OPTIONS: readonly { value: Exclude<Plan, 'trial'>; description: string }[] = [
  { value: 'team', description: '5 workspaces, 100k runs, email support' },
  { value: 'business', description: 'Unlimited workspaces, 500k runs, SSO' },
  { value: 'enterprise', description: 'Residency, SLA, DSAR tooling' },
];

export const requestPlanChangeSchema = z.strictObject({
  plan: z.enum(['team', 'business', 'enterprise']),
});

export const INVOICE_STATUS_VALUES = ['issued', 'paid', 'void'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUS_VALUES)[number];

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

const invoiceDate = z.iso
  .datetime({ offset: true })
  .or(z.iso.date().transform((day) => `${day}T00:00:00Z`));

/** Input of the `invoice:record` ops script (D-42, D-159). */
export const recordInvoiceSchema = z
  .strictObject({
    orgId: typeIdString('org'),
    number: z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/, 'Use capitals, digits and hyphens'),
    amountPence: z.number().int().min(0),
    periodStart: invoiceDate,
    periodEnd: invoiceDate,
    issuedAt: invoiceDate,
    status: z.enum(INVOICE_STATUS_VALUES).default('issued'),
  })
  .refine((v) => Date.parse(v.periodEnd) >= Date.parse(v.periodStart), {
    path: ['periodEnd'],
    message: 'The period must end after it starts',
  });
export type RecordInvoice = z.input<typeof recordInvoiceSchema>;
