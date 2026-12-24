import { describe, expect, it } from 'vitest';
import { contractFieldsSchema, contractNameSchema } from './contract';
import {
  HUBSPOT_ACTION_DEFINITIONS,
  HUBSPOT_ACTION_PREFIX,
  HUBSPOT_ACTION_PREFIX_PATTERN,
  HUBSPOT_ACTIONS,
  hubspotActionContractName,
  hubspotActionInputSchema,
  isHubspotAction,
  missingHubspotScopes,
  updateHubspotActionSchema,
} from './hubspot-actions';

describe('HubSpot CRM actions (D-243)', () => {
  it('describes every action with valid contract fields and names', () => {
    for (const action of HUBSPOT_ACTIONS) {
      const definition = HUBSPOT_ACTION_DEFINITIONS[action];
      expect(definition.name).toBe(action);
      // The stored fields are exactly what the contract builder would store.
      expect(contractFieldsSchema.parse(definition.fields)).toEqual(definition.fields);
      expect(
        contractNameSchema.safeParse(hubspotActionContractName(HUBSPOT_ACTION_PREFIX, action))
          .success,
      ).toBe(true);
      expect(definition.title.length).toBeGreaterThanOrEqual(3);
      expect(definition.scopes.length).toBeGreaterThan(0);
    }
  });

  it('has no delete action and rates creates and updates medium', () => {
    expect(HUBSPOT_ACTIONS.some((a) => a.includes('delete'))).toBe(false);
    for (const action of ['create_contact', 'update_contact', 'create_ticket', 'update_ticket']) {
      expect(HUBSPOT_ACTION_DEFINITIONS[action as 'create_contact'].risk).toBe('medium');
    }
  });

  it('gives the builder a strict JSON Schema of the fields', () => {
    const schema = hubspotActionInputSchema('hubspot', 'create_contact');
    expect(schema).toMatchObject({
      title: 'hubspot.create_contact',
      type: 'object',
      required: ['email'],
      additionalProperties: false,
    });
    expect(Object.keys(schema.properties)).toEqual([
      'email',
      'firstName',
      'lastName',
      'phone',
      'company',
      'properties',
    ]);
  });

  it('names the scopes an OAuth connection was not granted, and none for private app tokens', () => {
    expect(missingHubspotScopes('create_contact', ['oauth', 'tickets'])).toEqual([
      'crm.objects.contacts.write',
    ]);
    // D-313: the old `tickets` scope still covers the ticket scopes that replaced it.
    expect(missingHubspotScopes('create_ticket', ['oauth', 'tickets'])).toEqual([]);
    expect(missingHubspotScopes('add_note', ['tickets', 'crm.objects.contacts.write'])).toEqual([]);
    expect(missingHubspotScopes('create_ticket', ['oauth', 'crm.objects.tickets.read'])).toEqual([
      'crm.objects.tickets.write',
      'crm.schemas.tickets.read',
      'crm.schemas.tickets.write',
    ]);
    expect(
      missingHubspotScopes('update_ticket', [
        'crm.objects.tickets.read',
        'crm.objects.tickets.write',
      ]),
    ).toEqual([]);
    expect(missingHubspotScopes('create_contact', null)).toEqual([]);
  });

  it('checks prefixes, action names and changes', () => {
    expect(HUBSPOT_ACTION_PREFIX_PATTERN.test('hubspot_2')).toBe(true);
    expect(HUBSPOT_ACTION_PREFIX_PATTERN.test('Hub')).toBe(false);
    expect(isHubspotAction('add_note')).toBe(true);
    expect(isHubspotAction('delete_contact')).toBe(false);
    expect(updateHubspotActionSchema.parse({ enabled: true, riskOverride: null })).toEqual({
      enabled: true,
      riskOverride: null,
    });
    expect(updateHubspotActionSchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });
});
