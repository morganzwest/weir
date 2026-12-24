/* Weir seed data: organisations, agents, contracts, flows, knowledge. All people, guests and figures are sample data. */
'use strict';
const NT = {
  trigger: { label: 'Trigger', cat: 'trigger', icon: 'zap', desc: 'What starts the flow', ports: ['out'] },
  record: { label: 'Record action', cat: 'action', icon: 'database', desc: 'Get, create or update a record in a connected system', ports: ['out'], dur: [400, 1100], fail: .05 },
  http: { label: 'HTTP request', cat: 'action', icon: 'globe', desc: 'Call any REST endpoint with a stored connection', ports: ['out'], dur: [500, 1500], fail: .08 },
  message: { label: 'Send message', cat: 'action', icon: 'send', desc: 'WhatsApp, SMS, email or web chat', ports: ['out'], dur: [400, 900], fail: .03 },
  code: { label: 'Code (TypeScript)', cat: 'code', icon: 'square-terminal', desc: 'Sandboxed TypeScript isolate', ports: ['out'], dur: [80, 400], fail: .02 },
  agent: { label: 'Agent step', cat: 'agent', icon: 'bot', desc: 'An agent reasons, retrieves and decides', ports: ['out'], dur: [1800, 4200], fail: .02 },
  knowledge: { label: 'Knowledge lookup', cat: 'agent', icon: 'book-open', desc: 'Retrieve chunks from knowledge sources', ports: ['out'], dur: [250, 700] },
  condition: { label: 'Condition', cat: 'control', icon: 'split', desc: 'Branch on a previous step’s output', ports: ['true', 'false'], dur: [10, 40] },
  delay: { label: 'Delay', cat: 'control', icon: 'timer', desc: 'Durable sleep, survives restarts', ports: ['out'] },
  wait: { label: 'Await event', cat: 'control', icon: 'hourglass', desc: 'Pause until a correlated reply event arrives', ports: ['out'] },
  approval: { label: 'Human approval', cat: 'human', icon: 'user-check', desc: 'Pause for a decision in the approvals inbox', ports: ['approved', 'rejected'] },
  emit: { label: 'Emit event', cat: 'emit', icon: 'radio-tower', desc: 'Publish an event that can trigger other flows and agents', ports: ['out'], dur: [40, 120] }
};
const CATS = [['trigger', 'Triggers'], ['action', 'Low-code actions'], ['code', 'Custom code'], ['agent', 'AI'], ['control', 'Control'], ['human', 'People'], ['emit', 'Events']];

function seedData() {
  const now = Date.now(), H = 3600e3, D = 24 * H;
  const d = {
    orgs: [{ id: 'nqg', name: 'Northquay Group', plan: 'Enterprise', region: 'UK (London)', slug: 'nqg', created: now - 210 * D }],
    workspaces: [
      { id: 'arvel', org: 'nqg', name: 'Arvel Apartments', desc: 'Serviced apartments, London' },
      { id: 'ndk', org: 'nqg', name: 'Nordly Apartments', desc: 'Serviced apartments, Copenhagen' },
      { id: 'ngn', org: 'nqg', name: 'Northquay Global Network', desc: 'Global relocation services' }
    ],
    members: [
      { id: 'u1', org: 'nqg', name: 'Morgan West', email: 'morgan.west@nqg.example', role: 'Owner', status: 'active', last: now - 60e3, mfa: true },
      { id: 'u2', org: 'nqg', name: 'Priya Shah', email: 'priya.shah@nqg.example', role: 'Admin', status: 'active', last: now - 2 * H, mfa: true },
      { id: 'u3', org: 'nqg', name: 'Tom Hughes', email: 'tom.hughes@nqg.example', role: 'Approver', status: 'active', last: now - 9 * 60e3, mfa: true, note: 'Duty manager, Arvel' },
      { id: 'u4', org: 'nqg', name: 'Sam Okafor', email: 'sam.okafor@nqg.example', role: 'Approver', status: 'active', last: now - 40 * 60e3, mfa: true, note: 'Finance' },
      { id: 'u5', org: 'nqg', name: 'Lena Madsen', email: 'lena.madsen@nqg.example', role: 'Builder', status: 'active', last: now - 3 * D, mfa: false },
      { id: 'u6', org: 'nqg', name: 'Daniel Brooks', email: 'daniel.brooks@nqg.example', role: 'Viewer', status: 'invited', last: null, mfa: false }
    ],
    providers: [
      { id: 'anthropic', org: 'nqg', name: 'Anthropic', models: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'], status: 'connected', keyHint: 'sk-ant-…4f2c', region: 'EU data processing', added: now - 120 * D },
      { id: 'openai', org: 'nqg', name: 'OpenAI', models: ['gpt-5', 'gpt-5-mini'], status: 'connected', keyHint: 'sk-proj-…9a1b', region: 'EU data residency', added: now - 90 * D },
      { id: 'google', org: 'nqg', name: 'Google Gemini', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], status: 'connected', keyHint: 'AIza…77Qe', region: 'europe-west2', added: now - 40 * D },
      { id: 'mistral', org: 'nqg', name: 'Mistral', models: ['mistral-large', 'mistral-small'], status: 'disconnected', keyHint: '', region: '', added: null },
      { id: 'azure', org: 'nqg', name: 'Azure OpenAI', models: ['gpt-5 (deployment)'], status: 'disconnected', keyHint: '', region: '', added: null }
    ],
    agents: [
      { id: 'ag_guest', ws: 'arvel', name: 'Guest Experience', provider: 'anthropic', model: 'claude-sonnet-5-5', status: 'active', temp: .3,
        purpose: 'Front line for guest conversations on WhatsApp and web chat. Answers from the knowledge base and triggers processes through contracts.',
        prompt: 'You are the Guest Experience agent for Arvel Apartments in London. Be warm, brief and precise. Answer only from the knowledge sources you are given. When a guest needs something done (early check-in, a fault, a refund), call the matching contract instead of promising an outcome. Never share another guest\'s details.',
        subscribes: ['guest.message.received'], contracts: ['c_checkin', 'c_issue', 'c_refund'], knowledge: ['ks_handbook', 'ks_checkin', 'ks_rules', 'ks_refund'], dailyBudget: 40, maxTokens: 4000, created: now - 60 * D },
      { id: 'ag_ops', ws: 'arvel', name: 'Operations Policy', provider: 'google', model: 'gemini-2.5-pro', status: 'active', temp: 0,
        purpose: 'Applies the arrival and departure policy to requests and recommends an outcome with a reason.',
        prompt: 'You apply Arvel\'s check-in and check-out policy. Return one decision: approve_free, approve_with_fee or needs_review, with a one-line reason citing the policy clause.',
        subscribes: [], contracts: [], knowledge: ['ks_checkin'], dailyBudget: 15, maxTokens: 1500, created: now - 50 * D },
      { id: 'ag_maint', ws: 'arvel', name: 'Maintenance Coordinator', provider: 'openai', model: 'gpt-5-mini', status: 'active', temp: .2,
        purpose: 'Triages reported faults by severity and books the right contractor within the SLA.',
        prompt: 'Classify faults as urgent, standard or cosmetic using the maintenance SLA. Choose a contractor from the approved list and propose the earliest slot that meets the SLA.',
        subscribes: [], contracts: [], knowledge: ['ks_sla'], dailyBudget: 20, maxTokens: 2000, created: now - 45 * D },
      { id: 'ag_rev', ws: 'arvel', name: 'Revenue and Billing', provider: 'anthropic', model: 'claude-haiku-5-5', status: 'active', temp: 0,
        purpose: 'Assesses refund requests against the cancellation policy and drafts a recommendation for Finance.',
        prompt: 'Assess refund requests strictly against the cancellation and refund policy. Recommend full, partial or decline, with the clause and amount.',
        subscribes: [], contracts: [], knowledge: ['ks_refund'], dailyBudget: 10, maxTokens: 1500, created: now - 30 * D },
      { id: 'ag_dk', ws: 'ndk', name: 'Guest Experience DK', provider: 'openai', model: 'gpt-5', status: 'active', temp: .3,
        purpose: 'Guest conversations for Nordly Apartments in Copenhagen, in Danish and English.',
        prompt: 'You are the Nordly Apartments guest agent. Reply in the guest\'s language. Report faults through the guest.issue.report contract.',
        subscribes: ['guest.message.received'], contracts: ['c_dk_issue'], knowledge: ['ks_dk'], dailyBudget: 25, maxTokens: 4000, created: now - 20 * D },
      { id: 'ag_report', ws: 'ndk', name: 'Operations Reporter', provider: 'google', model: 'gemini-2.5-flash', status: 'active', temp: .2,
        purpose: 'Writes the daily occupancy and arrivals digest for the Copenhagen team.',
        prompt: 'Summarise occupancy, arrivals, departures and open maintenance in five bullet points for the morning briefing.',
        subscribes: [], contracts: [], knowledge: ['ks_dk'], dailyBudget: 5, maxTokens: 2000, created: now - 18 * D },
      { id: 'ag_source', ws: 'ngn', name: 'Supplier Sourcing', provider: 'anthropic', model: 'claude-sonnet-5-5', status: 'active', temp: .2,
        purpose: 'Reads client relocation requests and shortlists accommodation suppliers by budget, location and dates.',
        prompt: 'Read the relocation brief. Shortlist three suppliers that meet budget, commute and dates, with the trade-offs of each.',
        subscribes: ['ngn.client.request.received'], contracts: ['c_quote'], knowledge: ['ks_ngn'], dailyBudget: 30, maxTokens: 6000, created: now - 12 * D }
    ],
    contracts: [
      { id: 'c_checkin', ws: 'arvel', name: 'guest.checkin.early_request', title: 'Request early check-in', version: 3, risk: 'medium', status: 'active', flow: 'f_checkin', agents: ['ag_guest'], approval: 'When the policy agent does not approve it free',
        desc: 'Ask operations to bring a guest\'s arrival forward. The flow checks readiness, applies policy and replies to the guest.',
        fields: [['reservationId', 'string', true, 'Reservation reference, e.g. AA-24811'], ['guestName', 'string', true, 'As on the reservation'], ['requestedTime', 'string', true, 'HH:MM, 24-hour, London time'], ['reason', 'string', false, 'Free text from the guest'], ['conversationId', 'string', true, 'Channel conversation to reply into']],
        versions: [[3, now - 6 * D, 'Priya Shah', 'Added requestedTime format check'], [2, now - 25 * D, 'Morgan West', 'Added conversationId so replies thread'], [1, now - 60 * D, 'Morgan West', 'First version']] },
      { id: 'c_issue', ws: 'arvel', name: 'guest.issue.report', title: 'Report a fault in an apartment', version: 2, risk: 'low', status: 'active', flow: 'f_maint', agents: ['ag_guest'], approval: 'None',
        desc: 'Log a fault a guest reports. Triage, work order and contractor dispatch happen in the maintenance flows.',
        fields: [['reservationId', 'string', true, 'Reservation reference'], ['guestName', 'string', false, 'As on the reservation'], ['unit', 'string', true, 'Building and apartment'], ['category', 'enum', true, 'heating | plumbing | electrical | appliance | wifi | other'], ['description', 'string', true, 'In the guest\'s words'], ['conversationId', 'string', true, 'Conversation to update']],
        versions: [[2, now - 14 * D, 'Lena Madsen', 'Category is now an enum'], [1, now - 55 * D, 'Morgan West', 'First version']] },
      { id: 'c_refund', ws: 'arvel', name: 'billing.refund.request', title: 'Request a refund', version: 1, risk: 'high', status: 'active', flow: 'f_refund', agents: ['ag_guest'], approval: 'Always, by Finance',
        desc: 'Raise a refund for Finance to approve. Money only moves after a person approves it.',
        fields: [['reservationId', 'string', true, 'Reservation reference'], ['guestName', 'string', false, 'As on the reservation'], ['amount', 'number', true, 'Requested amount'], ['currency', 'enum', true, 'GBP | EUR | DKK'], ['reason', 'string', true, 'Why the guest is asking'], ['conversationId', 'string', true, 'Conversation to reply into']],
        versions: [[1, now - 30 * D, 'Morgan West', 'First version, approval always required']] },
      { id: 'c_amend', ws: 'arvel', name: 'booking.amend', title: 'Amend a booking', version: 1, risk: 'high', status: 'active', flow: null, agents: [], approval: 'Always',
        desc: 'Change dates or occupancy on a reservation. Not granted to any agent yet: reservations staff call it from the console.',
        fields: [['reservationId', 'string', true, 'Reservation reference'], ['arrival', 'string', false, 'YYYY-MM-DD'], ['departure', 'string', false, 'YYYY-MM-DD'], ['guests', 'number', false, 'Number of guests']],
        versions: [[1, now - 9 * D, 'Priya Shah', 'Draft for reservations team, no agent grants']] },
      { id: 'c_dk_issue', ws: 'ndk', name: 'guest.issue.report', title: 'Report a fault (DK)', version: 1, risk: 'low', status: 'active', flow: 'f_dk_issue', agents: ['ag_dk'], approval: 'None',
        desc: 'Copenhagen fault reporting.', fields: [['reservationId', 'string', true, 'Reservation reference'], ['unit', 'string', true, 'Apartment'], ['description', 'string', true, 'Fault description'], ['conversationId', 'string', true, 'Conversation']],
        versions: [[1, now - 20 * D, 'Lena Madsen', 'First version']] },
      { id: 'c_quote', ws: 'ngn', name: 'ngn.quote.request', title: 'Prepare a supplier quote', version: 1, risk: 'medium', status: 'active', flow: 'f_quote', agents: ['ag_source'], approval: 'Account manager',
        desc: 'Prepare a shortlist and quote for a relocation client.', fields: [['clientId', 'string', true, 'Client account'], ['city', 'string', true, 'Destination city'], ['budget', 'number', true, 'Monthly budget'], ['moveIn', 'string', true, 'YYYY-MM-DD'], ['nights', 'number', true, 'Length of stay']],
        versions: [[1, now - 12 * D, 'Morgan West', 'First version']] }
    ],
    knowledge: [
      { id: 'ks_handbook', ws: 'arvel', name: 'Arvel guest handbook', kind: 'upload', status: 'indexed', docs: 14, chunks: 212, updated: now - 3 * D },
      { id: 'ks_checkin', ws: 'arvel', name: 'Check-in and check-out policy', kind: 'upload', status: 'indexed', docs: 2, chunks: 18, updated: now - 6 * D },
      { id: 'ks_rules', ws: 'arvel', name: 'House rules', kind: 'upload', status: 'indexed', docs: 1, chunks: 9, updated: now - 40 * D },
      { id: 'ks_refund', ws: 'arvel', name: 'Cancellation and refund policy', kind: 'upload', status: 'indexed', docs: 1, chunks: 11, updated: now - 30 * D },
      { id: 'ks_sla', ws: 'arvel', name: 'Maintenance SLA and contractors', kind: 'plugin', plugin: 'SharePoint', status: 'indexed', docs: 6, chunks: 64, updated: now - 2 * H },
      { id: 'ks_pms', ws: 'arvel', name: 'Reservations (live lookup)', kind: 'tool', plugin: 'PMS connector', status: 'connected', docs: null, chunks: null, updated: now - 5 * 60e3 },
      { id: 'ks_dk', ws: 'ndk', name: 'Nordly Apartments handbook (DA/EN)', kind: 'upload', status: 'indexed', docs: 9, chunks: 130, updated: now - 8 * D },
      { id: 'ks_ngn', ws: 'ngn', name: 'Supplier directory', kind: 'plugin', plugin: 'Supabase', status: 'indexed', docs: 340, chunks: 1810, updated: now - 1 * H }
    ],
    chunks: [
      ['ks_checkin', 'Check-in policy §2.1', 'Standard check-in is from 15:00. Early check-in from 12:00 is free when the apartment is ready and cleaned.'],
      ['ks_checkin', 'Check-in policy §2.2', 'Check-in between 08:00 and 12:00 carries a £25 fee and is subject to housekeeping confirming the apartment is ready.'],
      ['ks_checkin', 'Check-in policy §2.4', 'Requests made less than 2 hours before arrival need duty manager review.'],
      ['ks_checkin', 'Check-out policy §3.1', 'Check-out is by 11:00. Late check-out until 13:00 is £20 and depends on the next arrival.'],
      ['ks_handbook', 'Arriving §1', 'Door codes are sent by text 30 minutes before check-in. Luggage can be stored at the Shoreditch reception from 10:00.'],
      ['ks_handbook', 'Wi-Fi §4', 'Each apartment has its own Wi-Fi network. The network name and password are on the card inside the kitchen cupboard.'],
      ['ks_handbook', 'Parking §6', 'There is no on-site parking. The nearest car park is Finsbury Square, 6 minutes on foot; guests get 15% off with code ARVEL15.'],
      ['ks_handbook', 'Tone of voice', 'Use the guest\'s first name, keep replies under 80 words and end with one clear next step.'],
      ['ks_rules', 'House rules §1', 'Quiet hours are 22:00 to 08:00. Parties and events are not permitted.'],
      ['ks_rules', 'House rules §3', 'Smoking, including e-cigarettes, is not permitted in apartments or on balconies. A £150 cleaning fee applies.'],
      ['ks_refund', 'Refund policy §1', 'Cancellations more than 14 days before arrival receive a full refund.'],
      ['ks_refund', 'Refund policy §2', 'For early departures, unused nights are refundable at 50% when notified 24 hours in advance, or in full for documented emergencies.'],
      ['ks_refund', 'Refund policy §4', 'All refunds over £100 need Finance approval. Refunds are returned to the original payment method within 5 to 10 working days.'],
      ['ks_sla', 'Maintenance SLA §1', 'Urgent faults (no heating in winter, water leaks, no power, security) need a contractor on site within 4 hours.'],
      ['ks_sla', 'Maintenance SLA §2', 'Standard faults (appliances, Wi-Fi, lighting) are fixed within 24 hours. Cosmetic issues are scheduled within 5 working days.'],
      ['ks_sla', 'Approved contractors', 'Heating and plumbing: Cityflow Plumbing. Electrical: Brightline Electrical. Appliances: HomeFix London. Wi-Fi: NetCare.']
    ].map(([ks, title, text], i) => ({ id: 'ch' + i, ks, title, text })),
    apiKeys: [
      { id: 'k1', ws: 'arvel', name: 'Guest chat widget', prefix: 'cdt_live_8f2a', scopes: ['events:write'], created: now - 50 * D, lastUsed: now - 20e3, status: 'active', by: 'Morgan West' },
      { id: 'k2', ws: 'arvel', name: 'PMS webhook relay', prefix: 'cdt_live_c41e', scopes: ['events:write', 'contracts:call'], created: now - 44 * D, lastUsed: now - 4 * 60e3, status: 'active', by: 'Priya Shah' },
      { id: 'k3', ws: 'arvel', name: 'Reporting export', prefix: 'cdt_live_09bd', scopes: ['ledger:read', 'runs:read'], created: now - 120 * D, lastUsed: now - 9 * D, status: 'active', by: 'Morgan West' },
      { id: 'k4', ws: 'arvel', name: 'Old staging key', prefix: 'cdt_test_77aa', scopes: ['events:write'], created: now - 200 * D, lastUsed: now - 95 * D, status: 'revoked', by: 'Morgan West' }
    ],
    webhooks: [
      { id: 'wh1', ws: 'arvel', name: 'PMS bookings', event: 'pms.booking.created', url: 'https://hooks.weirlabs.ai/in/arvel/pms-bookings', secret: 'whsec_••••3d9f', status: 'active', received: 1284 },
      { id: 'wh2', ws: 'arvel', name: 'WhatsApp guest messages', event: 'guest.message.received', url: 'https://hooks.weirlabs.ai/in/arvel/whatsapp', secret: 'whsec_••••a01c', status: 'active', received: 9021 },
      { id: 'wh3', ws: 'ngn', name: 'Client portal requests', event: 'ngn.client.request.received', url: 'https://hooks.weirlabs.ai/in/ngn/portal', secret: 'whsec_••••77e0', status: 'active', received: 412 }
    ],
    invoices: [['INV-2026-011', now - 4 * D, 1840.00, 'Paid'], ['INV-2026-010', now - 34 * D, 1622.40, 'Paid'], ['INV-2026-009', now - 65 * D, 1505.10, 'Paid']],
    policies: {},
    flows: [], events: [], runs: [], approvals: [], ledger: [], turns: [], notifications: [], blocked: []
  };
  ['arvel', 'ndk', 'ngn'].forEach(w => d.policies[w] = { maxHops: 8, maxAgents: 4, runTokens: 60000, idemWindow: 60, loopDetect: true, redactPii: true, approvalTier: 'high', rateLimit: 600, retention: 400, piiFields: 'guestName, email, phone', updated: now - 6 * D, by: 'Morgan West' });

  const N = (id, type, name, x, y, cfg = {}) => ({ id, type, name, x, y, cfg });
  const E = (from, to, port = 'out') => ({ id: from + '-' + to, from, to, port });
  const V = (v, days, by, note) => ({ v, at: now - days * D, by, note });
  d.flows = [
    { id: 'f_checkin', ws: 'arvel', name: 'Early check-in request', desc: 'Applies the arrival policy, gets sign-off when a fee or review is needed, updates the PMS and hands back to Guest Experience.', status: 'active', version: 7,
      trigger: { kind: 'contract', name: 'guest.checkin.early_request', contract: 'c_checkin' }, settings: { retries: 3, timeout: 30, concurrency: 20, idem: 'event.data.reservationId + event.data.requestedTime' },
      nodes: [N('n1', 'trigger', 'Contract: guest.checkin.early_request', 400, 40, { kind: 'contract', name: 'guest.checkin.early_request' }),
        N('n2', 'record', 'Look up reservation', 400, 180, { system: 'PMS', op: 'Get', object: 'Reservation', key: '{{event.data.reservationId}}' }),
        N('n3', 'code', 'Check apartment readiness', 400, 320, { code: 'export default async ({ steps }) => {\n  const res = steps["Look up reservation"];\n  const hk = await housekeeping.status(res.unit);\n  return { ready: hk.cleaned, eta: hk.eta };\n}' }),
        N('n4', 'agent', 'Apply early check-in policy', 400, 460, { agent: 'ag_ops', task: 'Decide the early check-in request using the policy. Return approve_free, approve_with_fee or needs_review with the clause.', outcomes: [['approve_free', 50], ['approve_with_fee', 35], ['needs_review', 15]] }),
        N('n5', 'condition', 'Approved free?', 400, 600, { src: 'n4', field: 'decision', equals: 'approve_free' }),
        N('n6', 'approval', 'Duty manager sign-off', 700, 740, { role: 'Approver', sla: '15 min', title: 'Early check-in needs sign-off' }),
        N('n7', 'record', 'Update arrival time', 400, 880, { system: 'PMS', op: 'Update', object: 'Reservation', key: '{{event.data.reservationId}}' }),
        N('n8', 'emit', 'Hand back to Guest Experience', 400, 1020, { event: 'guest.reply.requested', topic: 'early_checkin' }),
        N('n9', 'emit', 'Reply with decline', 760, 1020, { event: 'guest.reply.requested', topic: 'early_checkin_declined' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4'), E('n4', 'n5'), E('n5', 'n7', 'true'), E('n5', 'n6', 'false'), E('n6', 'n7', 'approved'), E('n6', 'n9', 'rejected'), E('n7', 'n8')],
      versions: [V(7, 6, 'Priya Shah', 'Sign-off only when not free'), V(6, 19, 'Morgan West', 'Moved policy decision to Operations Policy agent'), V(5, 33, 'Morgan West', 'Added readiness check')], created: now - 60 * D },
    { id: 'f_maint', ws: 'arvel', name: 'Maintenance triage', desc: 'Classifies a reported fault, raises a work order, asks the dispatch flow for a contractor and waits for the confirmation.', status: 'active', version: 4,
      trigger: { kind: 'contract', name: 'guest.issue.report', contract: 'c_issue' }, settings: { retries: 3, timeout: 60, concurrency: 10, idem: 'event.data.reservationId + event.data.category' },
      nodes: [N('n1', 'trigger', 'Contract: guest.issue.report', 400, 40, { kind: 'contract', name: 'guest.issue.report' }),
        N('n2', 'agent', 'Classify severity', 400, 180, { agent: 'ag_maint', task: 'Classify the fault as urgent, standard or cosmetic using the SLA.', outcomes: [['urgent', 25], ['standard', 55], ['cosmetic', 20]] }),
        N('n3', 'record', 'Create work order', 400, 320, { system: 'Work orders', op: 'Create', object: 'Work order', key: '{{event.data.unit}}' }),
        N('n4', 'emit', 'Request contractor dispatch', 400, 460, { event: 'maintenance.dispatch.requested', topic: '' }),
        N('n5', 'wait', 'Await dispatch confirmation', 400, 600, { event: 'maintenance.dispatch.confirmed', match: 'correlationId', timeout: '30 min' }),
        N('n6', 'emit', 'Ask Guest Experience to update guest', 400, 740, { event: 'guest.reply.requested', topic: 'maintenance' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4'), E('n4', 'n5'), E('n5', 'n6')],
      versions: [V(4, 14, 'Lena Madsen', 'Await confirmation instead of polling'), V(3, 40, 'Morgan West', 'Severity by agent')], created: now - 55 * D },
    { id: 'f_dispatch', ws: 'arvel', name: 'Contractor dispatch', desc: 'Listens for dispatch requests, picks the approved contractor and slot that meets the SLA, books them and confirms back.', status: 'active', version: 3,
      trigger: { kind: 'event', name: 'maintenance.dispatch.requested' }, settings: { retries: 4, timeout: 30, concurrency: 10, idem: 'event.id' },
      nodes: [N('n1', 'trigger', 'Event: maintenance.dispatch.requested', 400, 40, { kind: 'event', name: 'maintenance.dispatch.requested' }),
        N('n2', 'knowledge', 'Look up SLA and contractors', 400, 180, { sources: ['ks_sla'], query: '{{event.data.category}} {{event.data.severity}}', topK: 3 }),
        N('n3', 'agent', 'Choose contractor and slot', 400, 320, { agent: 'ag_maint', task: 'Pick the approved contractor and the earliest slot inside the SLA.', outcomes: [['booked', 100]] }),
        N('n4', 'http', 'Book contractor by SMS', 400, 460, { method: 'POST', url: 'https://api.sms-gateway.example/v1/messages', conn: 'SMS gateway' }),
        N('n5', 'emit', 'Confirm dispatch', 400, 600, { event: 'maintenance.dispatch.confirmed', topic: '' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4'), E('n4', 'n5')],
      versions: [V(3, 14, 'Lena Madsen', 'Emits confirmation event'), V(2, 41, 'Morgan West', 'SMS booking')], created: now - 41 * D },
    { id: 'f_reply', ws: 'arvel', name: 'Guest reply', desc: 'Any flow can ask Guest Experience to write to a guest. The agent composes the reply in house tone and sends it on the guest\'s channel.', status: 'active', version: 5,
      trigger: { kind: 'event', name: 'guest.reply.requested' }, settings: { retries: 3, timeout: 10, concurrency: 50, idem: 'event.id' },
      nodes: [N('n1', 'trigger', 'Event: guest.reply.requested', 400, 40, { kind: 'event', name: 'guest.reply.requested' }),
        N('n2', 'knowledge', 'Retrieve tone and policy', 400, 180, { sources: ['ks_handbook', 'ks_checkin'], query: '{{event.data.topic}}', topK: 3 }),
        N('n3', 'agent', 'Compose reply', 400, 320, { agent: 'ag_guest', task: 'Write the reply to the guest about the outcome in the event. Under 80 words, one next step.', outcomes: [['composed', 100]] }),
        N('n4', 'message', 'Send on guest\'s channel', 400, 460, { channel: 'Same as conversation', to: '{{event.data.conversationId}}', template: '{{steps["Compose reply"].text}}' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4')],
      versions: [V(5, 10, 'Priya Shah', 'Channel follows the conversation'), V(4, 30, 'Morgan West', 'Tone retrieval')], created: now - 58 * D },
    { id: 'f_refund', ws: 'arvel', name: 'Refund request', desc: 'Calculates the eligible amount, gets a policy recommendation, and only moves money after Finance approves.', status: 'active', version: 2,
      trigger: { kind: 'contract', name: 'billing.refund.request', contract: 'c_refund' }, settings: { retries: 2, timeout: 1440, concurrency: 5, idem: 'event.data.reservationId + event.data.amount' },
      nodes: [N('n1', 'trigger', 'Contract: billing.refund.request', 400, 40, { kind: 'contract', name: 'billing.refund.request' }),
        N('n2', 'code', 'Calculate eligible refund', 400, 180, { code: 'export default async ({ event, steps }) => {\n  const nights = await pms.unusedNights(event.data.reservationId);\n  return { eligible: nights.value * 0.5, nights: nights.count };\n}' }),
        N('n3', 'agent', 'Assess against refund policy', 400, 320, { agent: 'ag_rev', task: 'Recommend full, partial or decline with clause and amount.', outcomes: [['recommend_full', 30], ['recommend_partial', 50], ['recommend_decline', 20]] }),
        N('n4', 'approval', 'Finance approval', 400, 460, { role: 'Approver', sla: '4 hours', title: 'Refund needs Finance approval' }),
        N('n5', 'http', 'Issue refund via payment provider', 260, 600, { method: 'POST', url: 'https://api.payments.example/v1/refunds', conn: 'Payments' }),
        N('n6', 'emit', 'Tell guest refund is approved', 260, 740, { event: 'guest.reply.requested', topic: 'refund_approved' }),
        N('n7', 'emit', 'Tell guest refund is declined', 600, 600, { event: 'guest.reply.requested', topic: 'refund_declined' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4'), E('n4', 'n5', 'approved'), E('n4', 'n7', 'rejected'), E('n5', 'n6')],
      versions: [V(2, 8, 'Morgan West', 'Finance approval on every refund'), V(1, 30, 'Morgan West', 'First version')], created: now - 30 * D },
    { id: 'f_welcome', ws: 'arvel', name: 'New booking welcome', desc: 'When the PMS creates a booking, enrich it and ask Guest Experience to send a welcome three days before arrival.', status: 'active', version: 2,
      trigger: { kind: 'webhook', name: 'pms.booking.created' }, settings: { retries: 3, timeout: 20160, concurrency: 50, idem: 'event.data.reservationId' },
      nodes: [N('n1', 'trigger', 'Webhook: pms.booking.created', 400, 40, { kind: 'webhook', name: 'pms.booking.created' }),
        N('n2', 'code', 'Enrich booking', 400, 180, { code: 'export default async ({ event }) => {\n  const b = event.data;\n  return { firstName: b.guestName.split(" ")[0], nights: b.nights, arrival: b.arrival };\n}' }),
        N('n3', 'delay', 'Wait until 3 days before arrival', 400, 320, { duration: 'until arrival - 3d' }),
        N('n4', 'emit', 'Ask Guest Experience to welcome', 400, 460, { event: 'guest.reply.requested', topic: 'welcome' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4')],
      versions: [V(2, 21, 'Priya Shah', 'Welcome goes through Guest Experience')], created: now - 44 * D },
    { id: 'f_late', ws: 'arvel', name: 'Late check-out request', desc: 'Draft: mirror of early check-in for departures. Not published yet.', status: 'draft', version: 0,
      trigger: { kind: 'event', name: 'guest.checkout.late_request' }, settings: { retries: 3, timeout: 30, concurrency: 20, idem: 'event.data.reservationId' },
      nodes: [N('n1', 'trigger', 'Event: guest.checkout.late_request', 400, 40, { kind: 'event', name: 'guest.checkout.late_request' }),
        N('n2', 'record', 'Look up next arrival', 400, 180, { system: 'PMS', op: 'Get', object: 'Next arrival', key: '{{event.data.unit}}' })],
      edges: [E('n1', 'n2')], versions: [], created: now - 2 * D },
    { id: 'f_dk_issue', ws: 'ndk', name: 'Maintenance triage (DK)', desc: 'Copenhagen fault handling.', status: 'active', version: 1,
      trigger: { kind: 'contract', name: 'guest.issue.report', contract: 'c_dk_issue' }, settings: { retries: 3, timeout: 60, concurrency: 10, idem: 'event.id' },
      nodes: [N('n1', 'trigger', 'Contract: guest.issue.report', 400, 40, { kind: 'contract', name: 'guest.issue.report' }),
        N('n2', 'agent', 'Classify severity', 400, 180, { agent: 'ag_dk', task: 'Classify as urgent, standard or cosmetic.', outcomes: [['urgent', 20], ['standard', 60], ['cosmetic', 20]] }),
        N('n3', 'record', 'Create work order', 400, 320, { system: 'Work orders', op: 'Create', object: 'Work order', key: '{{event.data.unit}}' }),
        N('n4', 'message', 'Notify caretaker', 400, 460, { channel: 'SMS', to: 'Caretaker rota', template: 'New {{severity}} fault in {{unit}}' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4')], versions: [V(1, 20, 'Lena Madsen', 'First version')], created: now - 20 * D },
    { id: 'f_digest', ws: 'ndk', name: 'Daily occupancy digest', desc: 'Every morning: query occupancy, summarise, email the team.', status: 'active', version: 2,
      trigger: { kind: 'schedule', name: 'schedule.daily_digest', cron: '0 7 * * *' }, settings: { retries: 2, timeout: 15, concurrency: 1, idem: 'date' },
      nodes: [N('n1', 'trigger', 'Schedule: 07:00 daily', 400, 40, { kind: 'schedule', name: 'schedule.daily_digest', cron: '0 7 * * *' }),
        N('n2', 'code', 'Query occupancy', 400, 180, { code: 'export default async () => pms.occupancy({ date: today() })' }),
        N('n3', 'agent', 'Summarise for the team', 400, 320, { agent: 'ag_report', task: 'Five bullet digest.', outcomes: [['written', 100]] }),
        N('n4', 'message', 'Email the team', 400, 460, { channel: 'Email', to: 'ops-cph@nqg.example', template: '{{steps["Summarise for the team"].text}}' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4')], versions: [V(2, 9, 'Lena Madsen', 'Moved to 07:00')], created: now - 18 * D },
    { id: 'f_quote', ws: 'ngn', name: 'Supplier quote', desc: 'Shortlist suppliers for a relocation brief, account manager approves, quote is published to the client portal.', status: 'active', version: 1,
      trigger: { kind: 'contract', name: 'ngn.quote.request', contract: 'c_quote' }, settings: { retries: 3, timeout: 240, concurrency: 10, idem: 'event.data.clientId + event.data.moveIn' },
      nodes: [N('n1', 'trigger', 'Contract: ngn.quote.request', 400, 40, { kind: 'contract', name: 'ngn.quote.request' }),
        N('n2', 'knowledge', 'Search supplier directory', 400, 180, { sources: ['ks_ngn'], query: '{{event.data.city}} {{event.data.budget}}', topK: 8 }),
        N('n3', 'agent', 'Shortlist three suppliers', 400, 320, { agent: 'ag_source', task: 'Shortlist three with trade-offs.', outcomes: [['shortlisted', 100]] }),
        N('n4', 'approval', 'Account manager approval', 400, 460, { role: 'Approver', sla: '2 hours', title: 'Quote ready for review' }),
        N('n5', 'emit', 'Publish quote to client portal', 400, 600, { event: 'ngn.quote.ready', topic: '' })],
      edges: [E('n1', 'n2'), E('n2', 'n3'), E('n3', 'n4'), E('n4', 'n5', 'approved')], versions: [V(1, 12, 'Morgan West', 'First version')], created: now - 12 * D }
  ];
  d.flows.forEach(f => f.updated = f.versions[0] ? f.versions[0].at : f.created);
  return d;
}

const GUESTS = [
  ['Amelia Hart', 'AA-24811', 'Shoreditch 4.12', '+44 7700 900112', 'amelia.hart@mail.example'], ['Jonas Weber', 'AA-24830', 'Shoreditch 2.03', '+49 151 5550 1234', 'jonas.weber@mail.example'],
  ['Sofia Russo', 'AA-24847', 'Old Street 6.01', '+39 312 555 0198', 'sofia.russo@mail.example'], ['Kwame Mensah', 'AA-24852', 'Old Street 3.07', '+44 7700 900417', 'kwame.mensah@mail.example'],
  ['Hannah Cole', 'AA-24866', 'Shoreditch 5.05', '+44 7700 900665', 'hannah.cole@mail.example'], ['Diego Alvarez', 'AA-24871', 'Hoxton 1.02', '+34 600 555 019', 'diego.alvarez@mail.example'],
  ['Mei Lin', 'AA-24879', 'Hoxton 2.11', '+44 7700 900288', 'mei.lin@mail.example'], ['Oliver Grant', 'AA-24890', 'Old Street 7.04', '+44 7700 900931', 'oliver.grant@mail.example'],
  ['Fatima Noor', 'AA-24902', 'Shoreditch 3.09', '+44 7700 900540', 'fatima.noor@mail.example'], ['Lucas Moreau', 'AA-24915', 'Hoxton 4.06', '+33 6 55 50 12 34', 'lucas.moreau@mail.example']
];
const DK_GUESTS = [['Freja Nielsen', 'NA-11802', 'Nørrebro 2.4'], ['Mads Larsen', 'NA-11815', 'Vesterbro 1.1'], ['Ida Hansen', 'NA-11829', 'Østerbro 3.2'], ['Elias Berg', 'NA-11840', 'Vesterbro 4.3']];
const MSGS = {
  early: ['Hi, we land at 7am. Any chance we can check in early, around 11?', 'Could we get into the apartment a bit earlier, say 12:30? Our train arrives at noon.', 'Is early check-in possible tomorrow at 10:00? Travelling with a baby.', 'We\'d love to drop in at 13:00 instead of 15:00 if the flat is ready.'],
  issue: [['The heating isn\'t working and it\'s freezing in here.', 'heating'], ['There\'s water leaking from under the shower door.', 'plumbing'], ['Wi-Fi keeps dropping every few minutes, I need it for work calls.', 'wifi'], ['The dishwasher won\'t start, it just beeps.', 'appliance'], ['Two of the lights in the bedroom have stopped working.', 'electrical']],
  refund: ['We had to leave a night early because of a family emergency. Can we get the last night refunded?', 'We checked out two days early, is any of that refundable?', 'Our flight was cancelled and we couldn\'t arrive on the first night. Can we get that night back?'],
  general: ['Where can I find the Wi-Fi password?', 'Is there parking anywhere near the apartment?', 'What time is check-out?', 'Can we leave our bags somewhere after check-out?', 'Are we allowed to smoke on the balcony?'],
  amend: ['Can you extend our stay by two more nights?', 'Could you move our booking to start a day later?']
};
const DK_MSGS = { issue: ['Radiatoren i stuen virker ikke.', 'The shower drain is blocked.', 'Køleskabet er holdt op med at køle.'], general: ['Hvad er koden til døren?', 'Where is the nearest metro?', 'Can I check out at noon?'] };
const NGN_BRIEFS = [['CL-2201', 'Amsterdam', 2800, 90], ['CL-2207', 'Dublin', 3200, 180], ['CL-2213', 'Lisbon', 2100, 60], ['CL-2219', 'Berlin', 2500, 120], ['CL-2225', 'Copenhagen', 3600, 30]];
const CONTRACTORS = { heating: 'Cityflow Plumbing', plumbing: 'Cityflow Plumbing', electrical: 'Brightline Electrical', appliance: 'HomeFix London', wifi: 'NetCare', other: 'HomeFix London' };
