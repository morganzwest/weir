// Weir's HubSpot app on HubSpot's developer platform (D-313): app-level webhooks for every account
// that installed the app, and the "Create Weir event" custom workflow action. The api verifies
// each call with the app's client secret (WEIR_HUBSPOT_CLIENT_SECRET); core routes it by the
// HubSpot account (portal) to the workspaces that connected that account with "Connect with
// HubSpot" (D-242). These shapes are shared by @weir/integrations, core, the api and the console.

import { z } from 'zod';
import { eventNameSchema } from './event';

/** App-level webhooks (D-313): HubSpot calls this for every installed account. */
export const HUBSPOT_APP_WEBHOOK_PATH = '/v1/hooks/hubspot/app';
/** The "Create Weir event" workflow action's `actionUrl` (D-313). */
export const HUBSPOT_CREATE_EVENT_ACTION_PATH = '/v1/hooks/hubspot/actions/create-event';
/** The action's "Weir workspace" options (`optionsUrl`, D-313). */
export const HUBSPOT_CREATE_EVENT_OPTIONS_PATH =
  '/v1/hooks/hubspot/actions/create-event/workspaces';

export const HUBSPOT_WORKFLOW_LIMITS = {
  /** Record properties copied into the event's data. */
  propertiesMax: 50,
  propertyNameMax: 100,
  propertyValueMax: 2000,
  /** Characters of the Details input. */
  detailsMax: 10_000,
  /** A callback ID used as is in the idempotency key; longer ones are hashed. */
  callbackIdPlainMax: 120,
  /** Workspaces listed in the "Weir workspace" options. */
  workspaceOptionsMax: 50,
} as const;

/** Input field names of the "Create Weir event" action (match the app's -hsmeta.json). */
export const HUBSPOT_WORKFLOW_INPUTS = {
  eventType: 'event_type',
  details: 'details',
  workspace: 'weir_workspace',
} as const;

/** Output field names of the action (match the app's -hsmeta.json). */
export const HUBSPOT_WORKFLOW_OUTPUTS = {
  eventId: 'weir_event_id',
  status: 'weir_status',
  message: 'weir_message',
} as const;

export const HUBSPOT_WORKFLOW_COPY = {
  accepted: 'Weir accepted the event.',
  refused: (reason: string) => `Weir refused the event. ${reason}`.slice(0, 500),
  eventType:
    'Event type must be lower case words joined by dots, such as guest.checkin.early_request.',
  notConnected:
    'This HubSpot account is not connected to Weir. In Weir, open Settings > Integrations and choose Connect with HubSpot.',
  turnedOff:
    'HubSpot workflows cannot create Weir events for this connection. Turn it on in Weir under Settings > Integrations.',
  chooseWorkspace:
    'This HubSpot account is connected to more than one Weir workspace. Choose the Weir workspace in the action.',
  workspaceUnknown:
    'The chosen Weir workspace is not connected to this HubSpot account. Choose it again in the action.',
  invalid: 'Weir could not read the request from HubSpot.',
} as const;

/** The event source label of events a HubSpot workflow created (D-313). */
export const hubspotWorkflowSourceLabel = (connectionName: string): string =>
  `HubSpot workflows · ${connectionName}`.slice(0, 200);

const hubspotId = z.union([
  z
    .number()
    .int()
    .nonnegative()
    .refine((n) => Number.isSafeInteger(n))
    .transform(String),
  z.string().regex(/^\d{1,30}$/),
]);

/** What HubSpot posts to the action's `actionUrl` (only the fields Weir reads). */
export const hubspotWorkflowActionRequestSchema = z.looseObject({
  callbackId: z.string().trim().min(1).max(500),
  origin: z.looseObject({
    portalId: hubspotId,
    actionDefinitionId: hubspotId.optional(),
    actionDefinitionVersion: z.union([z.number(), z.string()]).optional(),
  }),
  context: z
    .looseObject({
      source: z.string().max(50).optional(),
      workflowId: hubspotId.optional(),
    })
    .optional(),
  object: z
    .looseObject({
      objectId: hubspotId.optional(),
      objectType: z.string().max(100).optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  inputFields: z.record(z.string(), z.unknown()).default({}),
});
export type HubspotWorkflowActionRequest = z.infer<typeof hubspotWorkflowActionRequestSchema>;

/** What HubSpot posts to the action's `optionsUrl` (only the fields Weir reads). */
export const hubspotWorkflowOptionsRequestSchema = z.looseObject({
  origin: z.looseObject({ portalId: hubspotId }),
  inputFieldName: z.string().max(100).optional(),
  fetchOptions: z
    .looseObject({ q: z.string().max(200).optional(), after: z.string().max(200).optional() })
    .optional(),
});
export type HubspotWorkflowOptionsRequest = z.infer<typeof hubspotWorkflowOptionsRequestSchema>;

/** What the action answers: HubSpot reads `outputFields`, `hs_execution_state` included. */
export interface HubspotWorkflowActionResponse {
  outputFields: {
    weir_event_id: string;
    weir_status: 'accepted' | 'refused';
    weir_message: string;
    hs_execution_state: 'SUCCESS' | 'FAIL_CONTINUE';
  };
}

/** The action's request, read into what Weir publishes. */
export interface HubspotWorkflowActionInput {
  callbackId: string;
  portalId: string;
  workflowId: string | null;
  eventType: string;
  /** A JSON object, or text, from the Details input; null when empty. */
  details: Record<string, unknown> | string | null;
  /** A workspace ID from the "Weir workspace" input; null when not chosen. */
  workspaceId: string | null;
  objectId: string | null;
  objectType: string | null;
  properties: Record<string, string>;
}

const text = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
};

/** The Details input: a JSON object when it is one, else trimmed text; null when empty. */
export function readWorkflowDetails(value: unknown): Record<string, unknown> | string | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  const raw = text(value)?.trim() ?? '';
  if (raw === '') return null;
  const clipped = raw.slice(0, HUBSPOT_WORKFLOW_LIMITS.detailsMax);
  if (clipped.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(clipped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON: kept as text.
    }
  }
  return clipped;
}

/** Record properties HubSpot sent, as strings, capped in number and length. */
export function readWorkflowProperties(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (count >= HUBSPOT_WORKFLOW_LIMITS.propertiesMax) break;
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name)) continue;
    const v = text(raw);
    if (v === null) continue;
    out[name] = v.slice(0, HUBSPOT_WORKFLOW_LIMITS.propertyValueMax);
    count += 1;
  }
  return out;
}

export type ParsedWorkflowAction =
  | { ok: true; input: HubspotWorkflowActionInput }
  | { ok: false; reason: 'invalid' | 'event_type'; portalId: string | null };

/** Reads the action's request body; `event_type` when the Event type input is not an event name. */
export function parseHubspotWorkflowAction(body: unknown): ParsedWorkflowAction {
  const parsed = hubspotWorkflowActionRequestSchema.safeParse(body);
  if (!parsed.success) return { ok: false, reason: 'invalid', portalId: null };
  const request = parsed.data;
  const inputs = request.inputFields;
  const portalId = request.origin.portalId;
  const name = eventNameSchema.safeParse(text(inputs[HUBSPOT_WORKFLOW_INPUTS.eventType])?.trim());
  if (!name.success) return { ok: false, reason: 'event_type', portalId };
  const workspace = text(inputs[HUBSPOT_WORKFLOW_INPUTS.workspace])?.trim() ?? '';
  return {
    ok: true,
    input: {
      callbackId: request.callbackId,
      portalId,
      workflowId: request.context?.workflowId ?? null,
      eventType: name.data,
      details: readWorkflowDetails(inputs[HUBSPOT_WORKFLOW_INPUTS.details]),
      workspaceId: workspace === '' ? null : workspace.slice(0, 100),
      objectId: request.object?.objectId ?? null,
      objectType: request.object?.objectType?.trim().slice(0, 100) || null,
      properties: readWorkflowProperties(request.object?.properties),
    },
  };
}

/** The event data a workflow action publishes: the Details and the enrolled record. */
export function hubspotWorkflowEventData(
  input: HubspotWorkflowActionInput,
): Record<string, unknown> {
  return {
    ...(input.details === null ? {} : { details: input.details }),
    hubspot: {
      portalId: input.portalId,
      ...(input.workflowId ? { workflowId: input.workflowId } : {}),
      ...(input.objectId ? { objectId: input.objectId } : {}),
      ...(input.objectType ? { objectType: input.objectType } : {}),
      ...(Object.keys(input.properties).length > 0 ? { properties: input.properties } : {}),
    },
  };
}
