import { describe, expect, it } from 'vitest';
import type { InspectorCatalog } from './inspector-catalog';
import {
  approvalFieldErrors,
  approvalFieldKeyOf,
  cfgFromForm,
  conditionPreview,
  decisionHints,
  describeCron,
  durationSeconds,
  emitListeners,
  eventNameSuggestions,
  formFromCfg,
  hubspotSendOptions,
  jevQuestionErrors,
  jevRouterChoices,
  messageToHint,
  nameSlug,
  newApprovalField,
  newJevStepQuestion,
  numberOrRaw,
  recordFromRows,
  stepFieldErrors,
  triggerForKind,
  upstreamSteps,
  withCurrent,
} from './inspector-forms';
import { BUILTIN_NODE_TYPES } from './registry';

const catalog: Pick<InspectorCatalog, 'contracts' | 'flowName' | 'flows' | 'agents'> = {
  flowName: 'Late checkout',
  contracts: [
    {
      id: 'ctr_01jq0000000000000000000000',
      name: 'guest.checkout.late_request',
      title: 'Late checkout',
      version: 2,
      risk: 'medium',
      status: 'active',
      agentNames: ['Concierge'],
      fields: [{ name: 'reservationId', type: 'string', required: true, description: '' }],
    },
  ],
  flows: [
    { id: 'flw_1', name: 'Reply', status: 'active', triggerName: 'guest.reply.requested' },
    { id: 'flw_2', name: 'Paused', status: 'paused', triggerName: 'guest.reply.requested' },
  ],
  agents: [
    {
      id: 'ag_1',
      name: 'Concierge',
      model: 'm',
      providerLabel: 'Anthropic',
      providerConnected: true,
      status: 'active',
      knowledgeCount: 1,
      subscribes: ['guest.reply.requested'],
    },
  ],
};

describe('form <-> cfg round trip', () => {
  it('keeps every built-in default cfg unchanged', () => {
    for (const def of BUILTIN_NODE_TYPES) {
      const cfg = def.defaultCfg({ draft: { nodes: [], edges: [] } as never, agents: [] });
      const type = def.type as Parameters<typeof formFromCfg>[0];
      expect(cfgFromForm(type, formFromCfg(type, cfg), cfg), def.type).toEqual(cfg);
    }
  });

  it('turns blank retries into "inherit" and numbers into numbers', () => {
    const form = formFromCfg('http', { method: 'GET', url: 'https://a.example/x', retries: 2 });
    expect(form.retries).toBe('2');
    expect(cfgFromForm('http', { ...form, retries: '' })).not.toHaveProperty('retries');
    expect(cfgFromForm('http', { ...form, retries: '5' }).retries).toBe(5);
  });

  it('keeps a sample response only on steps a test run can simulate (ADR 0009)', () => {
    const http = formFromCfg('http', { method: 'POST', url: 'https://a.example/x' });
    const filled = { ...http, sampleResponse: '{"id":1}' };
    expect(cfgFromForm('http', filled).sampleResponse).toBe('{"id":1}');
    expect(cfgFromForm('http', { ...filled, method: 'GET' })).not.toHaveProperty('sampleResponse');
    expect(cfgFromForm('http', { ...filled, sampleResponse: ' ' })).not.toHaveProperty(
      'sampleResponse',
    );
    const record = formFromCfg('record', { connector: 'pms', op: 'create', object: 'a', key: '' });
    const bad = cfgFromForm('record', { ...record, sampleResponse: 'OK' });
    expect(stepFieldErrors('record', bad)).toEqual({
      sampleResponse: 'The sample response must be a JSON object.',
    });
  });

  it('keeps keys the form does not edit', () => {
    const prev = { agentId: 'ag_1', instruction: 'x', decisions: ['a'], outputSchema: { a: 1 } };
    const cfg = cfgFromForm('agent', formFromCfg('agent', prev), prev);
    expect(cfg.outputSchema).toEqual({ a: 1 });
  });

  it('keeps an agent step on its agent’s style unless the step changes it (D-222)', () => {
    const prev = { agentId: 'ag_1', instruction: 'x', decisions: ['a'] };
    const form = formFromCfg('agent', prev);
    expect(cfgFromForm('agent', form, prev)).not.toHaveProperty('replyStyle');
    const changed = cfgFromForm(
      'agent',
      { ...form, styleTone: 'warm', styleSignOff: '  Front desk ', styleInstructions: ' ' },
      prev,
    );
    expect(changed.replyStyle).toEqual({ tone: 'warm', signOff: 'Front desk' });
    expect(formFromCfg('agent', changed)).toMatchObject({
      styleTone: 'warm',
      styleLength: '',
      styleSignOff: 'Front desk',
    });
    expect(
      cfgFromForm(
        'agent',
        { ...formFromCfg('agent', changed), styleTone: '', styleSignOff: '' },
        changed,
      ),
    ).not.toHaveProperty('replyStyle');
  });

  it('changes the D-231 settings for an agent step: lists by line, examples by ---', () => {
    const prev = { agentId: 'ag_1', instruction: 'x', decisions: ['a'] };
    const form = formFromCfg('agent', prev);
    const changed = cfgFromForm(
      'agent',
      {
        ...form,
        styleLanguage: 'da',
        styleEmoji: 'sparingly',
        styleWordsToUse: ' lovely \n\n  delighted',
        styleWordsToAvoid: '',
        styleExamples: 'Hej!\nSee you soon.\n---\n  Welcome back.  \n---\n',
      },
      prev,
    );
    expect(changed.replyStyle).toEqual({
      language: 'da',
      emoji: 'sparingly',
      wordsToUse: ['lovely', 'delighted'],
      examples: ['Hej!\nSee you soon.', 'Welcome back.'],
    });
    expect(formFromCfg('agent', changed)).toMatchObject({
      styleLanguage: 'da',
      styleSpelling: '',
      styleWordsToUse: 'lovely\ndelighted',
      styleExamples: 'Hej!\nSee you soon.\n---\nWelcome back.',
    });
    expect(
      stepFieldErrors('agent', {
        agentId: 'ag_1',
        instruction: 'x',
        replyStyle: { examples: ['x'.repeat(501)] },
      }),
    ).toMatchObject({ styleExamples: expect.any(String) });
  });

  it('splits decisions and "is one of" values on commas', () => {
    expect(
      cfgFromForm('agent', {
        ...formFromCfg('agent', {}),
        decisions: 'a, b ,,c',
      }).decisions,
    ).toEqual(['a', 'b', 'c']);
    const cond = { stepNodeId: 'n2', field: 'decision', op: 'in', value: 'x, y' };
    expect(cfgFromForm('condition', cond).value).toEqual(['x', 'y']);
    expect(cfgFromForm('condition', { ...cond, op: 'eq' }).value).toBe('x, y');
    expect(formFromCfg('condition', { ...cond, value: ['x', 'y'] }).value).toBe('x, y');
  });

  it('maps key/value rows and drops blank rows', () => {
    expect(
      recordFromRows([
        { key: 'X-Trace', value: '{{run.id}}' },
        { key: '', value: '' },
      ]),
    ).toEqual({ 'X-Trace': '{{run.id}}' });
    expect(recordFromRows([{ key: '', value: '' }])).toBeUndefined();
    const own = recordFromRows([{ key: '__proto__', value: 'x' }]);
    expect(Object.keys(own ?? {})).toEqual(['__proto__']);
  });

  it('only sends record fields for create and update', () => {
    const form = {
      connector: 'pms',
      op: 'get',
      object: 'reservation',
      key: 'k',
      fields: [{ key: 'a', value: 'b' }],
      sampleResponse: '',
      retries: '',
    };
    expect(cfgFromForm('record', form)).not.toHaveProperty('fields');
    expect(cfgFromForm('record', { ...form, op: 'update' }).fields).toEqual({ a: 'b' });
  });

  it('keeps only the keys of the trigger kind', () => {
    const cfg = cfgFromForm('trigger', {
      kind: 'event',
      name: 'a.b',
      contractId: 'ctr_x',
      cron: '0 7 * * *',
      filter: ' ',
    });
    expect(cfg).toEqual({ kind: 'event', name: 'a.b' });
  });

  it('keeps unreadable numbers as typed so the error shows', () => {
    expect(numberOrRaw('')).toBeUndefined();
    expect(numberOrRaw(' 3 ')).toBe(3);
    expect(numberOrRaw('abc')).toBe('abc');
  });
});

describe('stepFieldErrors (publish schema)', () => {
  it('has no errors for a valid step', () => {
    expect(stepFieldErrors('delay', { duration: '15m' })).toEqual({});
  });

  it('names the field and uses publish copy', () => {
    expect(stepFieldErrors('http', { method: 'GET', url: 'http://x.example' })).toEqual({
      url: 'Use an https URL.',
    });
    expect(
      stepFieldErrors('agent', { agentId: '', instruction: 'x', decisions: [] }),
    ).toMatchObject({
      agentId: 'Choose an agent for this step.',
      decisions: 'List at least one allowed decision.',
    });
    expect(
      stepFieldErrors('http', {
        method: 'GET',
        url: 'https://a.example/x',
        headers: { Authorization: 'x' },
      }).headers,
    ).toBe('Put credentials in a connection, not in the Authorization header.');
    expect(stepFieldErrors('code', { source: 'x', retries: 11 }).retries).toBe(
      'Retries must be 0 to 10',
    );
  });

  it('puts a contract trigger name problem on the contract picker', () => {
    expect(stepFieldErrors('trigger', { kind: 'contract', name: '' })).toMatchObject({
      contractId: 'Choose the contract that starts this flow.',
    });
  });

  it('checks schedule cron and filter', () => {
    const errors = stepFieldErrors('trigger', {
      kind: 'schedule',
      name: 'schedule.x',
      cron: '0 7 *',
      filter: 'event.data ==',
    });
    expect(Object.keys(errors).sort()).toEqual(['cron', 'filter']);
  });
});

describe('trigger kind change', () => {
  const base = { kind: 'event', name: 'a.b', contractId: '', cron: '', filter: 'x' };

  it('schedule gets a slug name and the default cron', () => {
    const { values, nodeName } = triggerForKind('schedule', base, catalog);
    expect(values).toMatchObject({
      name: 'schedule.late_checkout',
      cron: '0 7 * * *',
      filter: 'x',
    });
    expect(nodeName).toBe('Schedule: 0 7 * * *');
  });

  it('contract picks the first contract', () => {
    const { values, nodeName } = triggerForKind('contract', base, catalog);
    expect(values.contractId).toBe('ctr_01jq0000000000000000000000');
    expect(nodeName).toBe('Contract: guest.checkout.late_request');
  });

  it('event and webhook reset the name', () => {
    expect(triggerForKind('webhook', base, catalog)).toEqual({
      values: { kind: 'webhook', name: '', contractId: '', cron: '', filter: 'x' },
      nodeName: 'Webhook',
    });
  });

  it('slugs names', () => {
    expect(nameSlug('Late check-out (VIP)')).toBe('late_check_out_vip');
    expect(nameSlug('!!')).toBe('flow');
  });
});

describe('describeCron', () => {
  it.each([
    ['0 7 *', 'Needs 5 fields'],
    ['0 7 * * *', 'Every day at 07:00'],
    ['30 18 * * 1-5', 'Every weekday at 18:30'],
    ['0 9 * * 1', 'Every week (Monday) at 09:00'],
    ['*/5 * * * *', 'Custom schedule'],
  ])('%s', (cron, text) => {
    expect(describeCron(cron).text).toBe(text);
  });
});

describe('condition helpers', () => {
  const draft = {
    nodes: [
      { id: 'n1', type: 'trigger', name: 'T', x: 0, y: 0, cfg: {} },
      { id: 'n2', type: 'agent', name: 'Classify', x: 0, y: 0, cfg: { decisions: ['a', 'b'] } },
      { id: 'n3', type: 'condition', name: 'If', x: 0, y: 0, cfg: {} },
      { id: 'n4', type: 'emit', name: 'After', x: 0, y: 0, cfg: {} },
    ],
    edges: [
      { from: 'n1', to: 'n2' },
      { from: 'n2', to: 'n3' },
      { from: 'n3', to: 'n4' },
    ],
  } as const;

  it('lists only upstream non-trigger steps', () => {
    expect(upstreamSteps(draft as never, 'n3').map((n) => n.id)).toEqual(['n2']);
  });

  it('hints decisions of an agent source', () => {
    expect(decisionHints(draft as never, 'n2')).toEqual(['a', 'b']);
    expect(decisionHints(draft as never, 'n4')).toEqual([]);
  });

  it('previews the comparison', () => {
    const values = { stepNodeId: 'n2', field: 'decision', op: 'eq', value: 'a' };
    expect(conditionPreview('Classify', values)).toBe('steps["Classify"].decision == "a"');
    expect(conditionPreview('Classify', { ...values, op: 'in', value: 'a, b' })).toBe(
      'steps["Classify"].decision in ["a", "b"]',
    );
  });
});

describe('emit helpers', () => {
  it('lists active flows and subscribed agents', () => {
    const listeners = emitListeners(catalog, 'guest.reply.requested');
    expect(listeners.flows.map((f) => f.name)).toEqual(['Reply']);
    expect(listeners.agents).toEqual(['Concierge']);
    expect(emitListeners(catalog, '')).toEqual({ flows: [], agents: [] });
  });

  it('suggests flow trigger and contract names', () => {
    expect(eventNameSuggestions(catalog)).toEqual([
      'guest.checkout.late_request',
      'guest.reply.requested',
    ]);
  });
});

describe('withCurrent', () => {
  it('adds a custom current value', () => {
    expect(withCurrent([{ value: '5m', label: '5 min' }], 'PT3H').at(-1)).toEqual({
      value: 'PT3H',
      label: 'PT3H',
    });
    expect(withCurrent([{ value: '5m', label: '5 min' }], '5m')).toHaveLength(1);
    expect(
      withCurrent([{ value: '5m', label: '5 min' }], 'PT3H', (v) => `label ${v}`).at(-1),
    ).toEqual({ value: 'PT3H', label: 'label PT3H' });
  });
});

describe('durations in the wait and approval forms', () => {
  it('selects the matching option for an ISO duration (no duplicate entry)', () => {
    expect(formFromCfg('approval', { title: 't', role: 'approver', sla: 'PT15M' }).sla).toBe('15m');
    expect(formFromCfg('approval', { title: 't', role: 'approver', sla: 'PT4H' }).sla).toBe('4h');
    expect(
      formFromCfg('wait', { event: 'e', match: 'correlationId', timeout: 'PT30M' }).timeout,
    ).toBe('30m');
    // No matching option: kept as stored.
    expect(formFromCfg('approval', { title: 't', role: 'approver', sla: 'PT3H' }).sla).toBe('PT3H');
  });

  it('parses short and ISO durations', () => {
    expect(durationSeconds('PT1H30M')).toBe(5400);
    expect(durationSeconds('1h30m')).toBe(5400);
    expect(durationSeconds('P1D')).toBe(86_400);
    expect(durationSeconds('soon')).toBeNull();
    expect(durationSeconds('PT')).toBeNull();
  });
});

describe('WhatsApp, SMS and email steps through HubSpot (D-237)', () => {
  const HSC = 'hsc_01jq3m5v8k2x7r9t4w6y0z1a2b';
  const connections = [
    {
      id: HSC,
      name: 'Guest help desk',
      status: 'active' as const,
      accounts: [
        { id: '56', kind: 'email' as const, name: 'stay@arvel.example' },
        { id: '57', kind: 'sms' as const, name: 'Front desk SMS' },
      ],
    },
    {
      id: 'hsc_01jq3m5v8k2x7r9t4w6y0z1a2c',
      name: 'Old desk',
      status: 'paused' as const,
      accounts: [{ id: '60', kind: 'sms' as const, name: 'Old number' }],
    },
  ];

  it('keeps the connection and account only on WhatsApp, SMS and email', () => {
    const cfg = {
      channel: 'sms',
      to: '{{ event.data.phone }}',
      template: 'Your room is ready.',
      hubspotConnectionId: HSC,
      channelAccountId: '57',
    };
    expect(cfgFromForm('message', formFromCfg('message', cfg), cfg)).toEqual(cfg);
    const web = cfgFromForm('message', { ...formFromCfg('message', cfg), channel: 'webchat' }, cfg);
    expect(web).not.toHaveProperty('hubspotConnectionId');
    expect(web).not.toHaveProperty('channelAccountId');
    // An account without a connection means nothing.
    const anyConnection = cfgFromForm(
      'message',
      { ...formFromCfg('message', cfg), hubspotConnectionId: '' },
      cfg,
    );
    expect(anyConnection).not.toHaveProperty('channelAccountId');
  });

  it('keeps one attachment link per line on HubSpot channels only (D-241)', () => {
    const cfg = { channel: 'email', to: 'a@b.example', template: 'Attached.' };
    const form = {
      ...formFromCfg('message', cfg),
      attachments: ' https://f.example/a.pdf \n\n{{ event.data.file }}\n',
    };
    expect(cfgFromForm('message', form, cfg).attachments).toEqual([
      'https://f.example/a.pdf',
      '{{ event.data.file }}',
    ]);
    expect(formFromCfg('message', cfgFromForm('message', form, cfg)).attachments).toBe(
      'https://f.example/a.pdf\n{{ event.data.file }}',
    );
    expect(cfgFromForm('message', { ...form, channel: 'webchat' }, cfg)).not.toHaveProperty(
      'attachments',
    );
    expect(cfgFromForm('message', { ...form, attachments: '  ' }, cfg)).not.toHaveProperty(
      'attachments',
    );
  });

  it('offers the connections with the channel and the chosen one’s accounts on it', () => {
    const sms = hubspotSendOptions(connections, 'sms', HSC, '');
    expect(sms.connections).toEqual([
      { value: HSC, label: 'Guest help desk' },
      { value: 'hsc_01jq3m5v8k2x7r9t4w6y0z1a2c', label: 'Old desk (paused)' },
    ]);
    expect(sms.accounts).toEqual([{ value: '57', label: 'Front desk SMS' }]);
    expect(sms.available).toBe(true);
    const whatsapp = hubspotSendOptions(connections, 'whatsapp', '', '');
    expect(whatsapp).toEqual({ connections: [], accounts: [], available: false });
    // A chosen account HubSpot no longer lists stays visible.
    expect(hubspotSendOptions(connections, 'email', HSC, '99').accounts).toContainEqual({
      value: '99',
      label: 'Email account no longer available',
    });
    expect(hubspotSendOptions(connections, 'webchat', HSC, '').connections).toEqual([]);
  });

  it('says what To takes on each channel', () => {
    expect(messageToHint('email')).toContain('email address');
    expect(messageToHint('sms')).toContain('phone number');
    expect(messageToHint('webchat')).toContain('Insert value');
  });
});

describe('Hand off step form (D-278)', () => {
  it('stores no points when both are ticked and the chosen one otherwise', () => {
    const form = formFromCfg('handoff', { reason: 'Needs a person' });
    expect(form).toEqual({ reason: 'Needs a person', summary: '', hubspot: true, teams: true });
    expect(cfgFromForm('handoff', form)).toEqual({ reason: 'Needs a person' });
    expect(cfgFromForm('handoff', { ...form, hubspot: false, summary: 'Late' })).toEqual({
      reason: 'Needs a person',
      summary: 'Late',
      points: ['teams'],
    });
    expect(cfgFromForm('handoff', { ...form, hubspot: false, teams: false }).points).toEqual([]);
    expect(formFromCfg('handoff', { reason: 'r', points: [] })).toMatchObject({
      hubspot: false,
      teams: false,
    });
  });

  it('flags an empty reason from the publish schema', () => {
    expect(stepFieldErrors('handoff', { reason: '' })).toHaveProperty('reason');
    expect(stepFieldErrors('handoff', { reason: 'Needs a person' })).toEqual({});
  });
});

describe('Jev decision step form (D-309)', () => {
  const cfg = {
    state: '{{ event.data }}',
    questions: [
      { name: 'is_urgent', type: 'noul', instructions: 'Is this urgent?' },
      { name: 'kind', type: 'choice', criteria: { repair: 'Broken', clean: 'Dirty' } },
      { name: 'mood', type: 'score', criteria: ['Calm', 'Cross'] },
    ],
    router: { question: 'is_urgent', atLeast: 0.7 },
  };

  it('round-trips the data, questions and router, with the threshold in per cent', () => {
    const form = formFromCfg('jev', cfg);
    expect(form).toMatchObject({
      state: '{{ event.data }}',
      router: 'is_urgent',
      routerAtLeast: '70',
    });
    expect(form.questions.map((q) => [q.name, q.type])).toEqual([
      ['is_urgent', 'noul'],
      ['kind', 'choice'],
      ['mood', 'score'],
    ]);
    expect(cfgFromForm('jev', form)).toEqual(cfg);
    expect(stepFieldErrors('jev', cfg)).toEqual({});
  });

  it('drops the router, or its threshold when the routing question is not yes or no', () => {
    const form = formFromCfg('jev', cfg);
    expect(cfgFromForm('jev', { ...form, router: '' })).not.toHaveProperty('router');
    expect(cfgFromForm('jev', { ...form, router: 'kind' }).router).toEqual({ question: 'kind' });
    expect(cfgFromForm('jev', { ...form, routerAtLeast: '' }).router).toEqual({
      question: 'is_urgent',
    });
  });

  it('offers only yes or no and one of a list questions to route on', () => {
    expect(jevRouterChoices(formFromCfg('jev', cfg).questions)).toEqual([
      { value: 'is_urgent', label: 'is_urgent: yes or no' },
      { value: 'kind', label: 'kind: one output per option' },
    ]);
  });

  it('keys question problems by question and part, and the rest by field', () => {
    const bad = {
      state: '',
      questions: [
        { name: 'is_urgent', type: 'noul' },
        { name: 'is_urgent', type: 'choice', criteria: {} },
      ],
      router: { question: 'mood' },
    };
    expect(jevQuestionErrors(bad)).toMatchObject({
      '1.name': expect.any(String),
      '1.criteria': expect.any(String),
    });
    expect(stepFieldErrors('jev', bad)).toHaveProperty('state');
    expect(jevQuestionErrors(cfg)).toEqual({});
  });

  it("names a new question past the step's others", () => {
    const questions = formFromCfg('jev', cfg).questions;
    expect(newJevStepQuestion(questions).name).toBe('question_4');
  });
});

describe('approval details and fields (D-314)', () => {
  const cfg = {
    title: 'Refund',
    details: 'Booking {{ event.data.reservationId }}',
    role: 'approver',
    sla: 'PT4H',
    fields: [
      {
        key: 'amount',
        label: 'Amount',
        type: 'number',
        value: '{{ steps["A"].amount }}',
        required: true,
        min: 0,
        max: 500,
      },
      { key: 'guestEmail', label: 'Email to the guest', type: 'longtext' },
    ],
  };

  it('round-trips details and fields through the form', () => {
    const form = formFromCfg('approval', cfg);
    expect(form.details).toBe(cfg.details);
    expect(form.fields.map((f) => [f.key, f.type, f.value, f.required, f.min, f.max])).toEqual([
      ['amount', 'number', '{{ steps["A"].amount }}', true, '0', '500'],
      ['guestEmail', 'longtext', '', false, '', ''],
    ]);
    // The SLA is shown as its option (4h), which normalises back to PT4H on publish.
    expect(cfgFromForm('approval', form, cfg)).toEqual({ ...cfg, sla: '4h' });
  });

  it('drops blank details and an empty field list', () => {
    const form = { ...formFromCfg('approval', cfg), details: '  ', fields: [] };
    const out = cfgFromForm('approval', form, cfg);
    expect(out.details).toBeUndefined();
    expect(out.fields).toBeUndefined();
  });

  it('keeps unreadable numbers so the schema can say so, and drops min and max off numbers', () => {
    const form = formFromCfg('approval', cfg);
    const [amount, email] = form.fields;
    if (!amount || !email) throw new Error('fields missing');
    const out = cfgFromForm(
      'approval',
      {
        ...form,
        fields: [
          { ...amount, min: 'abc' },
          { ...email, min: '1' },
        ],
      },
      cfg,
    );
    const fields = out.fields as Record<string, unknown>[];
    expect(Number.isNaN(fields[0]?.min)).toBe(true);
    expect(fields[1]?.min).toBeUndefined();
    expect(approvalFieldErrors(out)['0.min']).toBeDefined();
  });

  it('names fields from labels and never repeats a new name', () => {
    expect(approvalFieldKeyOf('Amount to refund')).toBe('amountToRefund');
    expect(approvalFieldKeyOf('Email to the guest!')).toBe('emailToTheGuest');
    expect(approvalFieldKeyOf('2 nights')).toBe('nights');
    const first = newApprovalField([]);
    expect(first.key).toBe('field1');
    expect(newApprovalField([first, { ...first, uid: 'x', key: 'field2' }]).key).toBe('field3');
  });

  it('reports repeated names by row', () => {
    expect(
      approvalFieldErrors({
        ...cfg,
        fields: [cfg.fields[1], cfg.fields[1]],
      })['1.key'],
    ).toBe('Each field needs its own name.');
  });
});
