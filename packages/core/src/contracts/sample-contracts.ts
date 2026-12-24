// The reference tenant's contracts (prototype `data.js`, agents-pages.md §7, D-20, D-115) with
// their version history, and `seedSampleContracts()`, which stores them through the contracts
// service for `pnpm db:seed` and tests. Idempotent: contracts whose name already exists are left
// alone. Agent grants wait for agents (T3.5, T4.6).

import { type ContractId, contracts, type WorkspaceId, withTenant } from '@weir/db';
import type { ContractFieldInput, ContractRisk } from '@weir/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import type { SampleWorkspace } from '../flows/sample-flows';
import { assertContractAccess, type ContractActor } from './access';
import { createContract, publishContractVersion } from './manage';

/** Symbolic keys, as in `SampleFlowRefs.contracts` plus the ungranted `amend`. */
export type SampleContractKey = 'checkin' | 'issue' | 'refund' | 'amend' | 'dkIssue' | 'quote';

interface SampleContractVersion {
  title: string;
  description: string;
  fields: ContractFieldInput[];
  /** Change note; version 1 always reads "First version". */
  note: string;
}

export interface SampleContract {
  /** The prototype's ID (`c_checkin`). */
  key: SampleContractKey;
  workspace: SampleWorkspace;
  name: string;
  risk: ContractRisk;
  approvalPolicy: string;
  /** Oldest first; the last one is live. */
  versions: SampleContractVersion[];
}

const reservationId = (description: string): ContractFieldInput => ({
  name: 'reservationId',
  type: 'string',
  required: true,
  description,
});

const CHECKIN_TITLE = 'Request early check-in';
const CHECKIN_DESCRIPTION =
  "Ask operations to bring a guest's arrival forward. The flow checks readiness, applies policy and replies to the guest.";
const checkinV1: ContractFieldInput[] = [
  reservationId('Reservation reference, e.g. AA-24811'),
  { name: 'guestName', type: 'string', required: true, description: 'As on the reservation' },
  {
    name: 'requestedTime',
    type: 'string',
    required: true,
    description: 'HH:MM, 24-hour, London time',
  },
  { name: 'reason', type: 'string', required: false, description: 'Free text from the guest' },
];
const conversationField = (description: string): ContractFieldInput => ({
  name: 'conversationId',
  type: 'string',
  required: true,
  description,
});
const checkinV2 = [...checkinV1, conversationField('Channel conversation to reply into')];
const checkinV3 = checkinV2.map((f) =>
  f.name === 'requestedTime' ? { ...f, format: 'time' as const } : f,
);

const ISSUE_TITLE = 'Report a fault in an apartment';
const ISSUE_DESCRIPTION =
  'Log a fault a guest reports. Triage, work order and contractor dispatch happen in the maintenance flows.';
const CATEGORIES = ['heating', 'plumbing', 'electrical', 'appliance', 'wifi', 'other'];
const issueFields = (category: ContractFieldInput): ContractFieldInput[] => [
  reservationId('Reservation reference'),
  { name: 'guestName', type: 'string', required: false, description: '' },
  { name: 'unit', type: 'string', required: true, description: 'Building and apartment' },
  category,
  { name: 'description', type: 'string', required: true, description: "In the guest's words" },
  conversationField('Conversation to update'),
];

/** The prototype's six contracts (agents-pages §7 "Contracts"). */
export const SAMPLE_CONTRACTS: readonly SampleContract[] = [
  {
    key: 'checkin',
    workspace: 'arvel',
    name: 'guest.checkin.early_request',
    risk: 'medium',
    approvalPolicy: 'When the policy agent does not approve it free',
    versions: [
      {
        title: CHECKIN_TITLE,
        description: CHECKIN_DESCRIPTION,
        fields: checkinV1,
        note: 'First version',
      },
      {
        title: CHECKIN_TITLE,
        description: CHECKIN_DESCRIPTION,
        fields: checkinV2,
        note: 'Added conversationId so replies thread',
      },
      {
        title: CHECKIN_TITLE,
        description: CHECKIN_DESCRIPTION,
        fields: checkinV3,
        note: 'Added requestedTime format check',
      },
    ],
  },
  {
    key: 'issue',
    workspace: 'arvel',
    name: 'guest.issue.report',
    risk: 'low',
    approvalPolicy: 'None',
    versions: [
      {
        title: ISSUE_TITLE,
        description: ISSUE_DESCRIPTION,
        fields: issueFields({
          name: 'category',
          type: 'string',
          required: true,
          description: CATEGORIES.join(' | '),
        }),
        note: 'First version',
      },
      {
        title: ISSUE_TITLE,
        description: ISSUE_DESCRIPTION,
        fields: issueFields({
          name: 'category',
          type: 'enum',
          required: true,
          description: 'Kind of fault',
          options: CATEGORIES,
        }),
        note: 'Category is now an enum',
      },
    ],
  },
  {
    key: 'refund',
    workspace: 'arvel',
    name: 'billing.refund.request',
    risk: 'high',
    approvalPolicy: 'Always, by Finance',
    versions: [
      {
        title: 'Request a refund',
        description:
          'Raise a refund for Finance to approve. Money only moves after a person approves it.',
        fields: [
          reservationId('Reservation reference'),
          { name: 'guestName', type: 'string', required: false, description: '' },
          { name: 'amount', type: 'number', required: true, description: 'Requested amount' },
          {
            name: 'currency',
            type: 'enum',
            required: true,
            description: 'Currency of the amount',
            options: ['GBP', 'EUR', 'DKK'],
          },
          {
            name: 'reason',
            type: 'string',
            required: true,
            description: 'Why the guest is asking',
          },
          conversationField('Conversation to reply into'),
        ],
        note: 'First version',
      },
    ],
  },
  {
    key: 'amend',
    workspace: 'arvel',
    name: 'booking.amend',
    risk: 'high',
    approvalPolicy: 'Always',
    versions: [
      {
        title: 'Amend a booking',
        description:
          'Change dates or occupancy on a reservation. Not granted to any agent yet: reservations staff call it from the console.',
        fields: [
          reservationId('Reservation reference'),
          {
            name: 'arrival',
            type: 'string',
            required: false,
            description: 'YYYY-MM-DD',
            format: 'date',
          },
          {
            name: 'departure',
            type: 'string',
            required: false,
            description: 'YYYY-MM-DD',
            format: 'date',
          },
          { name: 'guests', type: 'number', required: false, description: 'Number of guests' },
        ],
        note: 'First version',
      },
    ],
  },
  {
    key: 'dkIssue',
    workspace: 'ndk',
    name: 'guest.issue.report',
    risk: 'low',
    approvalPolicy: 'None',
    versions: [
      {
        title: 'Report a fault (DK)',
        description: 'Copenhagen fault reporting.',
        fields: [
          reservationId('Reservation reference'),
          { name: 'unit', type: 'string', required: true, description: 'Apartment' },
          { name: 'description', type: 'string', required: true, description: 'Fault description' },
          conversationField('Conversation'),
        ],
        note: 'First version',
      },
    ],
  },
  {
    key: 'quote',
    workspace: 'ngn',
    name: 'ngn.quote.request',
    risk: 'medium',
    approvalPolicy: 'Account manager',
    versions: [
      {
        title: 'Prepare a supplier quote',
        description: 'Prepare a shortlist and quote for a relocation client.',
        fields: [
          { name: 'clientId', type: 'string', required: true, description: 'Client account' },
          { name: 'city', type: 'string', required: true, description: 'Destination city' },
          { name: 'budget', type: 'number', required: true, description: 'Monthly budget' },
          {
            name: 'moveIn',
            type: 'string',
            required: true,
            description: 'YYYY-MM-DD',
            format: 'date',
          },
          { name: 'nights', type: 'number', required: true, description: 'Length of stay' },
        ],
        note: 'First version',
      },
    ],
  },
];

export interface SeededContract {
  key: SampleContractKey;
  contractId: ContractId;
  /** Live version after seeding. */
  version: number;
  /** False when a contract with the same name was already there. */
  created: boolean;
}

/**
 * Creates the workspace's sample contracts with their version history. The actor needs
 * `contracts:publish` and becomes the publisher of every version.
 */
export async function seedSampleContracts(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  workspace: SampleWorkspace,
): Promise<SeededContract[]> {
  assertContractAccess(actor, workspaceId, 'contracts:publish');
  const samples = SAMPLE_CONTRACTS.filter((c) => c.workspace === workspace);
  if (samples.length === 0) return [];
  const existing = await withTenant(actor.tenant, (tx) =>
    tx
      .select({ id: contracts.id, name: contracts.name, version: contracts.currentVersion })
      .from(contracts)
      .where(
        and(
          eq(contracts.workspaceId, workspaceId),
          inArray(
            contracts.name,
            samples.map((s) => s.name),
          ),
        ),
      ),
  );
  const byName = new Map(existing.map((row) => [row.name, row]));

  const seeded: SeededContract[] = [];
  for (const sample of samples) {
    const found = byName.get(sample.name);
    if (found) {
      seeded.push({
        key: sample.key,
        contractId: found.id,
        version: found.version,
        created: false,
      });
      continue;
    }
    const [first, ...later] = sample.versions;
    if (!first) continue;
    let detail = await createContract(actor, workspaceId, {
      name: sample.name,
      title: first.title,
      description: first.description,
      risk: sample.risk,
      approvalPolicy: sample.approvalPolicy,
      fields: first.fields,
    });
    for (const next of later) {
      detail = await publishContractVersion(actor, workspaceId, detail.id, {
        expectedVersion: detail.currentVersion,
        title: next.title,
        description: next.description,
        fields: next.fields,
        note: next.note,
      });
    }
    seeded.push({
      key: sample.key,
      contractId: detail.id as ContractId,
      version: detail.currentVersion,
      created: true,
    });
  }
  return seeded;
}
