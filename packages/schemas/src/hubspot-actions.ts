// HubSpot CRM write actions (D-243): the built-in actions an admin can turn on per HubSpot
// connection. Each one that is on is a connector contract `<prefix>.<action>`, like an MCP tool
// (D-167): agents are granted it like any contract, flows call it with the `mcp` step, and the
// gateway, approval rules (D-170), ledger and budgets apply unchanged. There are no deletes.
//
// The fields here are the contract's fields (FR-30), so the gateway validates an agent's call and
// the builder offers one value per field. Values never reach the ledger, logs or spans (D-95).

import { z } from 'zod';
import {
  type ContractField,
  type ContractJsonSchema,
  type ContractRisk,
  contractJsonSchema,
} from './contract';

export const HUBSPOT_ACTIONS = [
  'create_contact',
  'update_contact',
  'create_ticket',
  'update_ticket',
  'add_note',
  'associate',
] as const;
export type HubspotActionName = (typeof HUBSPOT_ACTIONS)[number];

export const isHubspotAction = (value: unknown): value is HubspotActionName =>
  typeof value === 'string' && (HUBSPOT_ACTIONS as readonly string[]).includes(value);

/** CRM objects an action can name. */
export const HUBSPOT_RECORD_TYPES = ['contact', 'ticket', 'company', 'deal'] as const;
export type HubspotRecordType = (typeof HUBSPOT_RECORD_TYPES)[number];

/** HubSpot's object type names for the CRM API paths. */
export const HUBSPOT_OBJECT_TYPES: Readonly<Record<HubspotRecordType, string>> = {
  contact: 'contacts',
  ticket: 'tickets',
  company: 'companies',
  deal: 'deals',
};

/** Ticket priorities HubSpot knows. */
export const HUBSPOT_TICKET_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH'] as const;

/**
 * D-243: the ticket property Weir creates (unique values) and fills with the call's Weir key, so
 * a repeated step or agent call finds the ticket it created instead of creating a second one.
 */
export const HUBSPOT_WEIR_KEY_PROPERTY = 'weir_key';

/** Default prefix of a connection's action contracts; the next free one is `hubspot_2`. */
export const HUBSPOT_ACTION_PREFIX = 'hubspot';

export const HUBSPOT_ACTION_LIMITS = {
  /** Characters of a note's text. */
  noteMax: 10_000,
  /** Extra properties one call may set. */
  propertiesMax: 50,
  /** Characters of one property value. */
  valueMax: 10_000,
  /** Notes of a record read when looking for one this call already added. */
  notesScanMax: 200,
} as const;

export interface HubspotActionDefinition {
  name: HubspotActionName;
  /** Sentence case, as the builder palette and Integrations show it. */
  title: string;
  /** What the action does, for agents (the tool description) and the palette. */
  description: string;
  fields: ContractField[];
  risk: ContractRisk;
  /** HubSpot scopes the action needs. */
  scopes: string[];
  /** True when the action creates a record and so looks for it first. */
  creates: boolean;
  /** What a flow step reads from the step's output. */
  outputSchema: Record<string, unknown>;
}

const text = (name: string, description: string, required = false): ContractField => ({
  name,
  type: 'string',
  required,
  description,
});

const PROPERTIES: ContractField = {
  name: 'properties',
  type: 'object',
  required: false,
  description:
    'Other HubSpot properties by internal name, such as {"jobtitle": "Manager"}. Values are text.',
};

const contactFields = (): ContractField[] => [
  text('firstName', 'First name.'),
  text('lastName', 'Last name.'),
  text('phone', 'Phone number.'),
  text('company', 'Company name, as text on the contact.'),
  PROPERTIES,
];

const ticketFields = (): ContractField[] => [
  text('content', 'What the ticket is about.'),
  {
    name: 'priority',
    type: 'enum',
    required: false,
    description: 'Ticket priority.',
    options: [...HUBSPOT_TICKET_PRIORITIES],
  },
];

const recordOutput = (extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: {
    id: { type: 'string', description: 'The record’s HubSpot ID.' },
    url: { type: 'string', description: 'The record in HubSpot.' },
    ...extra,
  },
  required: ['id'],
});

const CREATED = {
  created: {
    type: 'boolean',
    description: 'False when the record already existed, so nothing was created.',
  },
};

export const HUBSPOT_ACTION_DEFINITIONS: Readonly<
  Record<HubspotActionName, HubspotActionDefinition>
> = {
  create_contact: {
    name: 'create_contact',
    title: 'Create a contact',
    description:
      'Creates a HubSpot contact. When a contact with the email address exists, that contact is returned and nothing is created.',
    fields: [
      { ...text('email', 'The contact’s email address.', true), format: 'email' },
      ...contactFields(),
    ],
    risk: 'medium',
    scopes: ['crm.objects.contacts.write'],
    creates: true,
    outputSchema: recordOutput(CREATED),
  },
  update_contact: {
    name: 'update_contact',
    title: 'Update a contact',
    description:
      'Changes properties of a HubSpot contact, found by its HubSpot ID or email address. Fields left empty are not changed.',
    fields: [
      text('contact', 'The contact’s HubSpot ID, or their email address.', true),
      ...contactFields(),
    ],
    risk: 'medium',
    scopes: ['crm.objects.contacts.write'],
    creates: false,
    outputSchema: recordOutput(),
  },
  create_ticket: {
    name: 'create_ticket',
    title: 'Create a ticket',
    description:
      'Creates a HubSpot ticket, optionally linked to a contact. A repeated call for the same flow step or agent call returns the ticket it already created.',
    fields: [
      text('subject', 'The ticket’s name.', true),
      ...ticketFields(),
      text('pipeline', 'Pipeline ID. The help desk pipeline when empty.'),
      text('stage', 'Pipeline stage ID. The pipeline’s first stage when empty.'),
      text('contact', 'A contact’s HubSpot ID or email address to link the ticket to.'),
      PROPERTIES,
    ],
    risk: 'medium',
    scopes: ['crm.objects.tickets.write', 'crm.schemas.tickets.read', 'crm.schemas.tickets.write'],
    creates: true,
    outputSchema: recordOutput(CREATED),
  },
  update_ticket: {
    name: 'update_ticket',
    title: 'Update a ticket',
    description:
      'Changes properties of a HubSpot ticket, such as its stage or priority. Fields left empty are not changed.',
    fields: [
      text('ticket', 'The ticket’s HubSpot ID.', true),
      text('subject', 'The ticket’s name.'),
      ...ticketFields(),
      text('stage', 'Pipeline stage ID.'),
      PROPERTIES,
    ],
    risk: 'medium',
    scopes: ['crm.objects.tickets.write'],
    creates: false,
    outputSchema: recordOutput(),
  },
  add_note: {
    name: 'add_note',
    title: 'Add a note',
    description:
      'Adds a note to a HubSpot contact or ticket. A repeated call for the same flow step or agent call does not add it twice.',
    fields: [
      {
        name: 'on',
        type: 'enum',
        required: true,
        description: 'What the note is about.',
        options: ['contact', 'ticket'],
      },
      text(
        'record',
        'The contact’s or ticket’s HubSpot ID. A contact may also be given by email address.',
        true,
      ),
      text('body', 'The note’s text.', true),
    ],
    risk: 'medium',
    scopes: ['crm.objects.contacts.write', 'crm.objects.tickets.write'],
    creates: true,
    outputSchema: recordOutput(CREATED),
  },
  associate: {
    name: 'associate',
    title: 'Link two records',
    description:
      'Links two HubSpot records with HubSpot’s default association, such as a contact and a ticket. Linking records that are already linked changes nothing.',
    fields: [
      {
        name: 'fromType',
        type: 'enum',
        required: true,
        description: 'The first record’s type.',
        options: [...HUBSPOT_RECORD_TYPES],
      },
      text('fromId', 'The first record’s HubSpot ID.', true),
      {
        name: 'toType',
        type: 'enum',
        required: true,
        description: 'The second record’s type.',
        options: [...HUBSPOT_RECORD_TYPES],
      },
      text('toId', 'The second record’s HubSpot ID.', true),
    ],
    risk: 'medium',
    scopes: ['crm.objects.contacts.write', 'crm.objects.tickets.write'],
    creates: false,
    outputSchema: {
      type: 'object',
      properties: {
        associated: { type: 'boolean', description: 'True once the records are linked.' },
        fromType: { type: 'string' },
        fromId: { type: 'string' },
        toType: { type: 'string' },
        toId: { type: 'string' },
      },
      required: ['associated'],
    },
  },
};

/** `<prefix>.<action>`: the action's contract name (an event name, FR-21). */
export const hubspotActionContractName = (prefix: string, action: HubspotActionName): string =>
  `${prefix}.${action}`;

/** The action's arguments as JSON Schema, for the builder's `mcp` step (`cfg.inputSchema`). */
export function hubspotActionInputSchema(
  prefix: string,
  action: HubspotActionName,
): ContractJsonSchema {
  return contractJsonSchema(
    hubspotActionContractName(prefix, action),
    HUBSPOT_ACTION_DEFINITIONS[action].fields,
  );
}

/**
 * The scopes of `action` a connection lacks: only OAuth connections know what HubSpot granted;
 * a private app token's scopes are checked by HubSpot on each call.
 */
export function missingHubspotScopes(
  action: HubspotActionName,
  granted: readonly string[] | null,
): string[] {
  if (granted === null) return [];
  const have = new Set(granted);
  return HUBSPOT_ACTION_DEFINITIONS[action].scopes.filter(
    (scope) => !have.has(scope) && !(have.has('tickets') && isTicketScope(scope)),
  );
}

/**
 * D-313: HubSpot replaced the `tickets` scope with `crm.objects.tickets.*` and
 * `crm.schemas.tickets.*`. An account that granted `tickets` before keeps every ticket scope.
 */
const isTicketScope = (scope: string): boolean =>
  scope.startsWith('crm.objects.tickets.') || scope.startsWith('crm.schemas.tickets.');

export const HUBSPOT_ACTION_PREFIX_PATTERN = /^[a-z][a-z0-9_]{1,30}$/;

export const HUBSPOT_ACTION_COPY = {
  notFound: 'HubSpot action not found.',
  prefixTaken: (prefix: string) =>
    `Contracts named ${prefix}.… already belong to another connection.`,
  contractTaken: (name: string) =>
    `A contract named ${name} already exists. Rename or deprecate it, then try again.`,
  enabled: (contract: string) => `${contract} is on`,
  disabled: (contract: string) => `${contract} is off`,
  /** Engine copy: what a failed call says on the step and to the agent (never HubSpot's words). */
  unreadable: (name: string) =>
    `The credentials of ${name} can't be opened. Connect it again in Settings > Integrations.`,
  refused: 'HubSpot refused the values. Check the fields and try again.',
  missingRecord: (type: string) => `HubSpot has no ${type} with that ID.`,
  scopeMissing: (scope: string) =>
    `The HubSpot connection is missing the ${scope} scope. Add it in HubSpot, then connect again.`,
  unavailable: 'HubSpot did not answer. Try again in a minute.',
  rateLimited: 'HubSpot asked Weir to slow down. Try again in a minute.',
  invalidArgument: (field: string) => `${field} is missing or not valid.`,
  weirKeyFailed:
    'Weir could not add its key property to HubSpot tickets, which stops a ticket being created twice. Check the connection’s scopes and try again.',
} as const;

/** Change one action of a connection (Owner and Admin). */
export const updateHubspotActionSchema = z.strictObject({
  enabled: z.boolean().optional(),
  /** The admin's tier; null puts the action's own back. */
  riskOverride: z.enum(['low', 'medium', 'high']).nullable().optional(),
  /** Agents' calls wait for a person (a flow with an approval step) instead of running. */
  requireApproval: z.boolean().optional(),
});
export type UpdateHubspotActionInput = z.input<typeof updateHubspotActionSchema>;
