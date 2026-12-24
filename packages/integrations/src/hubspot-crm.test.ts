import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import {
  HubspotActionError,
  hubspotCallRef,
  hubspotNoteBody,
  runHubspotAction,
} from './hubspot-crm';

const TOKEN = 'pat-test';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const ctx = (key = 'run_01jfx0a7q8x4y5z6a7b8c9d0ef:create:1') => ({
  idempotencyKey: key,
  portalId: '20000002',
  uiDomain: 'app-eu1.hubspot.com',
  now: NOW,
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A HubSpot CRM in memory: contacts, tickets, notes and associations. */
function fakeCrm() {
  const state = {
    contacts: new Map<string, Record<string, string>>([
      ['501', { email: 'sam@weir.example', firstname: 'Sam' }],
    ]),
    tickets: new Map<string, Record<string, string>>(),
    notes: new Map<string, Record<string, string>>(),
    links: [] as string[],
    weirKey: false,
    nextId: 900,
    calls: [] as string[],
    bodies: [] as unknown[],
    /** Answer the next create with this status instead (a lost answer, a conflict). */
    failNextCreate: null as number | null,
  };
  const find = (map: Map<string, Record<string, string>>, prop: string, value: string) =>
    [...map.entries()].find(([, p]) => p[prop] === value)?.[0];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const path = url.pathname;
    state.calls.push(`${method} ${path}`);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    state.bodies.push(body);
    if (new Headers(init.headers).get('authorization') !== `Bearer ${TOKEN}`) return json(401, {});
    const idProperty = url.searchParams.get('idProperty');
    const one = /^\/crm\/v3\/objects\/(contacts|tickets)\/([^/]+)$/.exec(path);
    if (one?.[1] && one[2]) {
      const map = one[1] === 'contacts' ? state.contacts : state.tickets;
      const key = decodeURIComponent(one[2]);
      if (idProperty === 'weir_key' && !state.weirKey) return json(400, {});
      const id = idProperty ? find(map, idProperty, key) : map.has(key) ? key : undefined;
      if (!id) return json(404, {});
      if (method === 'PATCH') Object.assign(map.get(id) ?? {}, body.properties);
      return json(200, { id, properties: map.get(id) });
    }
    const create = /^\/crm\/v3\/objects\/(contacts|tickets|notes)$/.exec(path);
    if (method === 'POST' && create?.[1]) {
      const map =
        create[1] === 'contacts'
          ? state.contacts
          : create[1] === 'tickets'
            ? state.tickets
            : state.notes;
      const unique =
        create[1] === 'contacts' ? 'email' : create[1] === 'tickets' ? 'weir_key' : null;
      if (unique && find(map, unique, body.properties[unique])) return json(409, {});
      state.nextId += 1;
      const id = String(state.nextId);
      map.set(id, body.properties);
      for (const a of body.associations ?? []) {
        state.links.push(`${create[1]}:${id}->${a.to.id}:${a.types[0].associationTypeId}`);
      }
      if (state.failNextCreate) {
        const status = state.failNextCreate;
        state.failNextCreate = null;
        return json(status, {});
      }
      return json(201, { id });
    }
    if (path === '/crm/v3/properties/tickets/weir_key') {
      return state.weirKey ? json(200, { name: 'weir_key' }) : json(404, {});
    }
    if (method === 'POST' && path === '/crm/v3/properties/tickets') {
      expect(body).toMatchObject({ name: 'weir_key', hasUniqueValue: true });
      state.weirKey = true;
      return json(201, {});
    }
    const notes = /^\/crm\/v4\/objects\/(contacts|tickets)\/(\d+)\/associations\/notes$/.exec(path);
    if (notes?.[2]) {
      const results = state.links
        .filter((l) => l.startsWith('notes:') && l.includes(`->${notes[2]}:`))
        .map((l) => ({ toObjectId: Number(l.split(':')[1]?.split('->')[0]) }));
      return json(200, { results });
    }
    if (method === 'POST' && path === '/crm/v3/objects/notes/batch/read') {
      return json(200, {
        results: body.inputs.map((i: { id: string }) => ({
          id: i.id,
          properties: { hs_note_body: state.notes.get(i.id)?.hs_note_body ?? '' },
        })),
      });
    }
    const link = /^\/crm\/v4\/objects\/(\w+)\/(\d+)\/associations\/default\/(\w+)\/(\d+)$/.exec(
      path,
    );
    if (method === 'PUT' && link) {
      state.links.push(`${link[1]}:${link[2]}->${link[3]}:${link[4]}`);
      return json(200, {});
    }
    return json(404, {});
  };
  return { state, fetch };
}

describe('HubSpot CRM actions (D-243)', () => {
  it('creates a contact once: an existing email is returned, not created again', async () => {
    const crm = fakeCrm();
    const created = await runHubspotAction(
      TOKEN,
      'create_contact',
      { email: 'Alex@Weir.example', firstName: 'Alex', properties: { jobtitle: 'Manager' } },
      ctx(),
      { fetch: crm.fetch },
    );
    expect(created).toEqual({
      id: '901',
      url: 'https://app-eu1.hubspot.com/contacts/20000002/record/0-1/901',
      created: true,
    });
    expect(crm.state.contacts.get('901')).toEqual({
      email: 'alex@weir.example',
      firstname: 'Alex',
      jobtitle: 'Manager',
    });
    const again = await runHubspotAction(
      TOKEN,
      'create_contact',
      { email: 'alex@weir.example' },
      ctx(),
      { fetch: crm.fetch },
    );
    expect(again).toMatchObject({ id: '901', created: false });
    expect(crm.state.contacts.size).toBe(2);
  });

  it('creates a ticket once per call across retries, with Weir’s key property', async () => {
    const crm = fakeCrm();
    const args = { subject: 'Broken heater', priority: 'high', contact: 'sam@weir.example' };
    // The first attempt reaches HubSpot but its answer is lost.
    crm.state.failNextCreate = 503;
    const lost = await runHubspotAction(TOKEN, 'create_ticket', args, ctx(), {
      fetch: crm.fetch,
    }).catch((e: unknown) => e);
    expect(lost).toBeInstanceOf(HubspotActionError);
    expect(lost).toMatchObject({ code: 'unavailable', retryable: true, maybeApplied: true });
    expect(crm.state.weirKey).toBe(true);
    // The retry (attempt 2 of the same step) finds it.
    const retried = await runHubspotAction(
      TOKEN,
      'create_ticket',
      args,
      ctx('run_01jfx0a7q8x4y5z6a7b8c9d0ef:create:2'),
      { fetch: crm.fetch },
    );
    expect(retried).toMatchObject({ id: '901', created: false });
    expect(crm.state.tickets.size).toBe(1);
    expect(crm.state.tickets.get('901')).toMatchObject({
      subject: 'Broken heater',
      hs_ticket_priority: 'HIGH',
      hs_pipeline: '0',
      hs_pipeline_stage: '1',
      weir_key: expect.stringMatching(/^weir-[0-9a-f]{40}$/),
    });
    expect(crm.state.links).toContain('tickets:901->501:16');
    // Another step makes another ticket.
    const other = await runHubspotAction(
      TOKEN,
      'create_ticket',
      args,
      ctx('run_01jfx0a7q8x4y5z6a7b8c9d0ef:other:1'),
      { fetch: crm.fetch },
    );
    expect(other).toMatchObject({ created: true });
    expect(crm.state.tickets.size).toBe(2);
  });

  it('adds a note once, escaped, with Weir’s ref', async () => {
    const crm = fakeCrm();
    const args = { on: 'contact', record: '501', body: 'Asked for <late> check-out\nRoom 4' };
    const first = await runHubspotAction(
      TOKEN,
      'add_note',
      args,
      ctx('turn:trn_1:hubspot.add_note'),
      {
        fetch: crm.fetch,
      },
    );
    expect(first).toMatchObject({ id: '901', created: true });
    const note = crm.state.notes.get('901');
    expect(note?.hs_timestamp).toBe('2026-12-08T10:00:00.000Z');
    expect(note?.hs_note_body).toContain('<p>Asked for &lt;late&gt; check-out</p><p>Room 4</p>');
    expect(note?.hs_note_body).toMatch(/Added by Weir, ref [0-9a-f]{16}/);
    expect(crm.state.links).toContain('notes:901->501:202');
    const again = await runHubspotAction(
      TOKEN,
      'add_note',
      args,
      ctx('turn:trn_1:hubspot.add_note'),
      { fetch: crm.fetch },
    );
    expect(again).toMatchObject({ id: '901', created: false });
    expect(crm.state.notes.size).toBe(1);
  });

  it('updates and links records, and refuses bad arguments with fixed copy', async () => {
    const crm = fakeCrm();
    expect(
      await runHubspotAction(
        TOKEN,
        'update_contact',
        { contact: 'sam@weir.example', lastName: 'Hart' },
        ctx(),
        { fetch: crm.fetch },
      ),
    ).toMatchObject({ id: '501' });
    expect(crm.state.contacts.get('501')).toMatchObject({ lastname: 'Hart' });
    expect(
      await runHubspotAction(
        TOKEN,
        'associate',
        { fromType: 'contact', fromId: '501', toType: 'company', toId: '77' },
        ctx(),
        { fetch: crm.fetch },
      ),
    ).toEqual({
      associated: true,
      fromType: 'contact',
      fromId: '501',
      toType: 'company',
      toId: '77',
    });
    expect(crm.state.links).toContain('contacts:501->companies:77');

    for (const [action, args] of [
      ['update_ticket', { ticket: 'abc' }],
      ['create_contact', { email: 'not an email' }],
      ['create_ticket', { subject: 'x', properties: { weir_key: 'mine' } }],
      ['create_ticket', { subject: 'x', priority: 'urgent' }],
    ] as const) {
      const error = await runHubspotAction(TOKEN, action, args, ctx(), { fetch: crm.fetch }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: 'invalid_argument', retryable: false });
    }
    const missing = await runHubspotAction(
      TOKEN,
      'update_ticket',
      { ticket: '404', subject: 'Private words' },
      ctx(),
      { fetch: crm.fetch },
    ).catch((e: unknown) => e);
    expect(missing).toMatchObject({
      code: 'not_found',
      message: 'HubSpot has no ticket with that ID.',
    });
    // A refused token stays an HTTP error so the broker can renew it.
    const refused = await runHubspotAction('other', 'update_ticket', { ticket: '1' }, ctx(), {
      fetch: crm.fetch,
    }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ name: 'IntegrationHttpError', code: 'unauthorized' });
  });

  it('names one call across retries, not across steps', () => {
    expect(hubspotCallRef('run_01jfx0a7q8x4y5z6a7b8c9d0ef:n1:1', 'add_note')).toBe(
      hubspotCallRef('run_01jfx0a7q8x4y5z6a7b8c9d0ef:n1:3', 'add_note'),
    );
    expect(hubspotCallRef('run_01jfx0a7q8x4y5z6a7b8c9d0ef:n1:1', 'add_note')).not.toBe(
      hubspotCallRef('run_01jfx0a7q8x4y5z6a7b8c9d0ef:n2:1', 'add_note'),
    );
    expect(hubspotNoteBody('a & b', 'f'.repeat(64))).toBe(
      `<p>a &amp; b</p><p>Added by Weir, ref ${'f'.repeat(16)}</p>`,
    );
  });
});
