import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HUBSPOT_APP_WEBHOOK_PATH,
  HUBSPOT_CREATE_EVENT_ACTION_PATH,
  HUBSPOT_CREATE_EVENT_OPTIONS_PATH,
  HUBSPOT_WORKFLOW_INPUTS,
  HUBSPOT_WORKFLOW_LIMITS,
  HUBSPOT_WORKFLOW_OUTPUTS,
  hubspotWorkflowEventData,
  parseHubspotWorkflowAction,
  readWorkflowDetails,
  readWorkflowProperties,
} from './hubspot-app';
import {
  HUBSPOT_OAUTH_CALLBACK_PATH,
  HUBSPOT_OAUTH_OPTIONAL_SCOPES,
  HUBSPOT_OAUTH_SCOPES,
} from './integrations';

/** A component of Weir's HubSpot project (apps/hubspot-weir, D-313). */
const component = (file: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../apps/hubspot-weir/src/app/${file}`, import.meta.url), 'utf8'),
  );
const pathOf = (url: string) => new URL(url).pathname;

const request = (inputFields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  callbackId: 'ap-102-4-77',
  origin: { portalId: 20000002, actionDefinitionId: 9, actionDefinitionVersion: 1 },
  context: { source: 'WORKFLOWS', workflowId: 4242 },
  object: { objectId: 501, objectType: 'TICKET', properties: { subject: 'Early check-in' } },
  inputFields,
  ...extra,
});

describe('"Create Weir event" requests (D-313)', () => {
  it('reads the inputs and the enrolled record into event data', () => {
    const parsed = parseHubspotWorkflowAction(
      request({ event_type: ' guest.checkin.early_request ', details: 'Arrives at 11' }),
    );
    expect(parsed).toEqual({
      ok: true,
      input: {
        callbackId: 'ap-102-4-77',
        portalId: '20000002',
        workflowId: '4242',
        eventType: 'guest.checkin.early_request',
        details: 'Arrives at 11',
        workspaceId: null,
        objectId: '501',
        objectType: 'TICKET',
        properties: { subject: 'Early check-in' },
      },
    });
    if (!parsed.ok) return;
    expect(hubspotWorkflowEventData(parsed.input)).toEqual({
      details: 'Arrives at 11',
      hubspot: {
        portalId: '20000002',
        workflowId: '4242',
        objectId: '501',
        objectType: 'TICKET',
        properties: { subject: 'Early check-in' },
      },
    });
  });

  it('refuses an event type that is not an event name, and bodies that are not HubSpot’s', () => {
    for (const eventType of [undefined, '', 'Early check-in', 'single', 'a..b']) {
      expect(parseHubspotWorkflowAction(request({ event_type: eventType }))).toEqual({
        ok: false,
        reason: 'event_type',
        portalId: '20000002',
      });
    }
    expect(parseHubspotWorkflowAction({ inputFields: {} })).toMatchObject({ reason: 'invalid' });
    expect(parseHubspotWorkflowAction(null)).toMatchObject({ reason: 'invalid' });
    expect(
      parseHubspotWorkflowAction({ callbackId: 'x', origin: { portalId: 'abc' } }),
    ).toMatchObject({ reason: 'invalid' });
  });

  it('takes the chosen workspace, and leaves out an empty record', () => {
    const parsed = parseHubspotWorkflowAction(
      request(
        { event_type: 'a.b', weir_workspace: 'ws_01' },
        { object: undefined, context: undefined },
      ),
    );
    expect(parsed.ok && parsed.input.workspaceId).toBe('ws_01');
    if (!parsed.ok) return;
    expect(hubspotWorkflowEventData(parsed.input)).toEqual({ hubspot: { portalId: '20000002' } });
  });

  it('reads Details as a JSON object when it is one, else as text', () => {
    expect(readWorkflowDetails('{"nights": 2}')).toEqual({ nights: 2 });
    expect(readWorkflowDetails('{not json')).toBe('{not json');
    expect(readWorkflowDetails('[1,2]')).toBe('[1,2]');
    expect(readWorkflowDetails({ already: true })).toEqual({ already: true });
    expect(readWorkflowDetails('   ')).toBeNull();
    expect(readWorkflowDetails(undefined)).toBeNull();
    expect(readWorkflowDetails('x'.repeat(20_000))).toHaveLength(
      HUBSPOT_WORKFLOW_LIMITS.detailsMax,
    );
  });

  it('keeps record properties as capped strings', () => {
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`p${i}`, i]));
    expect(Object.keys(readWorkflowProperties(many))).toHaveLength(
      HUBSPOT_WORKFLOW_LIMITS.propertiesMax,
    );
    expect(
      readWorkflowProperties({
        ok: true,
        'bad name': 'x',
        nested: { a: 1 },
        long: 'y'.repeat(3000),
      }),
    ).toEqual({ ok: 'true', long: 'y'.repeat(HUBSPOT_WORKFLOW_LIMITS.propertyValueMax) });
    expect(readWorkflowProperties(['a'])).toEqual({});
  });
});

describe('HubSpot app scopes (D-242, D-313)', () => {
  it('asks for D-242’s required scopes with HubSpot’s ticket scope, and no workflow scope', () => {
    expect(HUBSPOT_OAUTH_SCOPES).toEqual([
      'oauth',
      'conversations.read',
      'conversations.write',
      'crm.objects.tickets.read',
      'crm.objects.contacts.read',
      'crm.objects.owners.read',
    ]);
    expect(HUBSPOT_OAUTH_OPTIONAL_SCOPES).toEqual([
      'crm.objects.contacts.write',
      'crm.objects.companies.write',
      'crm.objects.deals.write',
      'crm.objects.tickets.write',
      'crm.schemas.tickets.read',
      'crm.schemas.tickets.write',
    ]);
  });
});

describe('Weir’s HubSpot project matches Weir (D-313)', () => {
  const app = component('app-hsmeta.json');
  const hooks = component('webhooks/webhooks-hsmeta.json');
  const action = component('workflow-actions/create-weir-event-hsmeta.json');

  it('lists exactly the scopes Connect with HubSpot asks for (HubSpot refuses any difference)', () => {
    expect(app.config.auth.requiredScopes).toEqual([...HUBSPOT_OAUTH_SCOPES]);
    expect(app.config.auth.optionalScopes).toEqual([...HUBSPOT_OAUTH_OPTIONAL_SCOPES]);
    for (const url of app.config.auth.redirectUrls) {
      expect(pathOf(url)).toBe(HUBSPOT_OAUTH_CALLBACK_PATH);
    }
  });

  it('points HubSpot at the api’s routes, with the input and output names Weir reads', () => {
    expect(pathOf(hooks.config.settings.targetUrl)).toBe(HUBSPOT_APP_WEBHOOK_PATH);
    expect(pathOf(action.config.actionUrl)).toBe(HUBSPOT_CREATE_EVENT_ACTION_PATH);
    const inputs = action.config.inputFields.map(
      (f: { typeDefinition: { name: string } }) => f.typeDefinition.name,
    );
    expect(inputs).toEqual(Object.values(HUBSPOT_WORKFLOW_INPUTS));
    expect(pathOf(action.config.inputFields[2].typeDefinition.optionsUrl)).toBe(
      HUBSPOT_CREATE_EVENT_OPTIONS_PATH,
    );
    const outputs = action.config.outputFields.map(
      (f: { typeDefinition: { name: string } }) => f.typeDefinition.name,
    );
    expect(outputs).toEqual(Object.values(HUBSPOT_WORKFLOW_OUTPUTS));
  });
});
