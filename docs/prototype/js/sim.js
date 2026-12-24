/* Weir simulation engine: gateway, event bus, durable runs, agents, approvals, guardrails, hash-chained ledger */
'use strict';
const SIM = { ff: false, ffT: 0, seq: 0, last: {}, turnQ: [], gAcc: 0, lastTick: 0, nextDigest: 0, dirty: true, convByCorr: {}, chatHook: null };
const T = () => (SIM.ff ? SIM.ffT : Date.now());
const PRICE = { 'claude-sonnet-5-5': [.0024, .012], 'claude-haiku-5-5': [.0008, .004], 'claude-opus-5-5': [.012, .06], 'gpt-5': [.001, .008], 'gpt-5-mini': [.0002, .0016], 'gemini-2.5-pro': [.001, .008], 'gemini-2.5-flash': [.00024, .002] };
const first = n => String(n || 'there').split(' ')[0];
const clone = o => JSON.parse(JSON.stringify(o));

/* ---------- Ledger (append-only, hash chained per workspace) ---------- */
function ledger(ws, type, actor, subject, summary, payload, correlationId) {
  const ts = T(); const seq = ++SIM.seq; const prevHash = SIM.last[ws] || '0000000000000000';
  const payloadHash = hash(JSON.stringify(payload || {}));
  const h = hash(`${prevHash}|${seq}|${ts}|${type}|${subject.id}|${payloadHash}`);
  S.d.ledger.push({ seq, ts, ws, type, actor, subject, summary, payload: payload || {}, payloadHash, prevHash, hash: h, correlationId: correlationId || null });
  SIM.last[ws] = h;
  if (S.d.ledger.length > 9000) S.d.ledger.splice(0, S.d.ledger.length - 9000);
}
function verifyChain(ws) {
  const L = S.d.ledger.filter(e => e.ws === ws); let prev = L.length ? L[0].prevHash : null; const bad = [];
  for (const e of L) {
    const ph = e.redacted ? e.payloadHash : hash(JSON.stringify(e.payload || {}));
    const h = hash(`${e.prevHash}|${e.seq}|${e.ts}|${e.type}|${e.subject.id}|${ph}`);
    if (e.prevHash !== prev || h !== e.hash || ph !== e.payloadHash) bad.push(e.seq);
    prev = e.hash;
  }
  return { count: L.length, bad, anchor: L.length ? L[0].prevHash : null, head: L.length ? L[L.length - 1].hash : null };
}
const actorOf = src => src ? { kind: src.kind, id: src.id || src.kind, label: src.kind === 'agent' ? agentName(src.id) : (src.label || src.kind) } : { kind: 'system', id: 'system', label: 'Weir' };

function notify(ws, title, desc, href, icon) {
  if (SIM.ff) return;
  S.d.notifications.unshift({ id: uid('ntf'), ws, ts: T(), title, desc, href, icon, read: false });
  if (S.d.notifications.length > 60) S.d.notifications.length = 60;
}

/* ---------- Gateway ---------- */
function validate(c, data) {
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, errors: ['Payload must be a JSON object'] };
  for (const [k, type, req, desc] of c.fields) {
    const v = data[k];
    if (v === undefined || v === null || v === '') { if (req) errors.push(`${k} is required`); continue; }
    if (type === 'number' && typeof v !== 'number') errors.push(`${k} must be a number`);
    if (type === 'string' && typeof v !== 'string') errors.push(`${k} must be a string`);
    if (type === 'enum') { const opts = desc.split('|').map(s => s.trim()); if (!opts.includes(v)) errors.push(`${k} must be one of ${opts.join(', ')}`); }
    if (k === 'requestedTime' && typeof v === 'string' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) errors.push('requestedTime must be HH:MM');
  }
  return { ok: !errors.length, errors };
}
function agentSpend(id, since) {
  since = since ?? (T() - 24 * 3600e3); let c = 0;
  for (const t of S.d.turns) if (t.agentId === id && t.ts >= since) c += t.cost;
  for (const r of S.d.runs) if (r.startedAt >= since) for (const s of r.steps) if (s.agent && s.agent.agentId === id) c += s.agent.cost;
  return c;
}
function publish(spec) {
  const t = T(), ws = spec.ws, pol = S.d.policies[ws], src = spec.source, hop = spec.hop || 0;
  const contract = S.d.contracts.find(c => c.ws === ws && c.name === spec.name && c.status === 'active');
  const checks = []; let blocked = null; const block = m => { blocked = blocked || m; };
  if (contract) { const v = validate(contract, spec.data); checks.push({ k: 'Schema', ok: v.ok, d: v.ok ? `Valid against ${contract.name} v${contract.version}` : v.errors.join('; ') }); if (!v.ok) block('Schema validation failed: ' + v.errors[0]); }
  else checks.push({ k: 'Schema', ok: true, d: src.kind === 'flow' ? 'Internal event from a published flow' : 'Typed event, no contract attached' });
  if (src.kind === 'agent') {
    const an = agentName(src.id);
    if (!contract) { checks.push({ k: 'Permission', ok: false, d: 'Agents can only publish through contracts' }); block('Agent tried to publish an event that is not a contract'); }
    else if (!contract.agents.includes(src.id)) { checks.push({ k: 'Permission', ok: false, d: `${an} is not granted ${contract.name}` }); block(`Permission denied: ${an} is not granted ${contract.name}`); }
    else checks.push({ k: 'Permission', ok: true, d: `${an} is granted ${contract.name}` });
    const ag = S.d.agents.find(a => a.id === src.id); const spent = ag ? agentSpend(ag.id) : 0;
    const okB = !ag || spent < ag.dailyBudget; checks.push({ k: 'Budget', ok: okB, d: ag ? `${gbp(spent)} of ${gbp(ag.dailyBudget)} daily budget used` : 'n/a' }); if (!okB) block(`Daily budget reached for ${an}`);
  } else checks.push({ k: 'Permission', ok: true, d: { flow: 'Published flow, workspace scope', webhook: 'Signed webhook, HMAC verified', api: 'API key with events:write', schedule: 'Platform scheduler', human: 'Console user with contracts:call', channel: 'Signed channel webhook', mcp: 'MCP client token' }[src.kind] || 'Trusted source' });
  checks.push({ k: 'Risk tier', ok: true, d: contract ? `${contract.risk[0].toUpperCase() + contract.risk.slice(1)} · approval: ${contract.approval}` : 'Not a contract' });
  const hopOk = !pol.loopDetect || hop <= pol.maxHops; checks.push({ k: 'Hop limit', ok: hopOk, d: `${hop} of ${pol.maxHops}${pol.loopDetect ? '' : ' (loop detection off)'}` }); if (!hopOk) block(`Hop limit exceeded (${hop} of ${pol.maxHops}): possible loop between flows or agents`);
  if (spec.idem) {
    const dup = S.d.events.find(e => e.ws === ws && e.idem === spec.idem && e.status === 'accepted' && t - e.ts < pol.idemWindow * 60e3);
    checks.push({ k: 'Idempotency', ok: !dup, d: dup ? `Duplicate of ${dup.id}` : `New key within ${pol.idemWindow} min window` }); if (dup) block(`Duplicate: same idempotency key as ${dup.id} within ${pol.idemWindow} minutes`);
  } else checks.push({ k: 'Idempotency', ok: true, d: 'Keyed by event id' });
  const evt = { id: uid('evt'), ws, ts: t, name: spec.name, data: spec.data, source: src, correlationId: spec.correlationId || uid('cor'), causationId: spec.causationId || null, hop, status: blocked ? 'blocked' : 'accepted', reason: blocked, checks, runs: [], contract: contract ? contract.id : null, idem: spec.idem || null, test: !!spec.test, meta: spec.meta || {} };
  S.d.events.push(evt); if (S.d.events.length > 2500) S.d.events.splice(0, S.d.events.length - 2500);
  ledger(ws, blocked ? 'event.blocked' : 'event.received', actorOf(src), { kind: 'event', id: evt.id }, blocked ? `${evt.name} blocked: ${blocked}` : `${evt.name} accepted from ${actorOf(src).label}`, { name: evt.name, data: evt.data, hop, checks: checks.map(c => `${c.k}: ${c.ok ? 'pass' : 'fail'}`) }, evt.correlationId);
  SIM.dirty = true;
  if (blocked) { notify(ws, 'Guardrail blocked an event', `${evt.name}: ${blocked}`, 'events', 'shield-alert'); return evt; }
  for (const f of S.d.flows) if (f.ws === ws && f.status === 'active' && ((f.trigger.kind === 'contract' && contract && f.trigger.contract === contract.id) || (f.trigger.kind !== 'contract' && f.trigger.name === evt.name))) startRun(f, evt);
  for (const a of S.d.agents) if (a.ws === ws && a.status === 'active' && a.subscribes.includes(evt.name)) SIM.turnQ.push({ at: t + rint(1100, 2400), agentId: a.id, eventId: evt.id });
  for (const r of S.d.runs) if (r.status === 'waiting' && r.waitFor && r.waitFor.event === evt.name && r.waitFor.corr === evt.correlationId) resumeWait(r, evt);
  return evt;
}

/* ---------- Runs ---------- */
function startRun(f, evt, opts = {}) {
  const snap = opts.snapshot || { nodes: f.nodes, edges: f.edges, settings: f.settings };
  const trig = snap.nodes.find(n => n.type === 'trigger');
  const e0 = trig && snap.edges.find(e => e.from === trig.id);
  const run = { id: uid('run'), ws: f.ws, flowId: f.id, flowName: f.name, flowVersion: opts.test ? 'draft' : f.version, eventId: evt.id, eventName: evt.name, trigger: evt.data || {}, correlationId: evt.correlationId, hop: evt.hop, status: 'running', startedAt: T(), endedAt: null, steps: [], cursor: e0 ? e0.to : null, nextAt: T() + rint(80, 300), cost: 0, tokens: 0, test: !!(opts.test || evt.test), snapshot: clone(snap), replayOf: opts.replayOf || null, resumes: 0, mustFail: SIM.failNext === f.id };
  if (run.mustFail) SIM.failNext = null;
  S.d.runs.push(run); evt.runs.push(run.id);
  if (S.d.runs.length > 1200) { const drop = S.d.runs.findIndex(r => !['running', 'waiting'].includes(r.status)); if (drop >= 0) S.d.runs.splice(drop, 1); }
  ledger(f.ws, 'run.started', { kind: 'flow', id: f.id, label: f.name }, { kind: 'run', id: run.id }, `${f.name} v${run.flowVersion} started by ${evt.name}`, { flow: f.id, version: run.flowVersion, event: evt.id, test: run.test }, run.correlationId);
  SIM.dirty = true; return run;
}
const nodeOf = (run, id) => run.snapshot.nodes.find(n => n.id === id);
const stepByNode = (run, id) => [...run.steps].reverse().find(s => s.nodeId === id);
function advance(run, t) {
  const node = nodeOf(run, run.cursor);
  if (!node) return finish(run, 'completed');
  const meta = NT[node.type]; let st = run.steps[run.steps.length - 1];
  if (!st || st.nodeId !== node.id || st.status === 'completed') {
    st = { id: uid('stp'), nodeId: node.id, name: node.name, type: node.type, status: 'running', startedAt: t, endedAt: null, attempts: 1, input: stepInput(run, node), output: null, logs: [{ t, m: 'Step started' }] };
    run.steps.push(st); SIM.dirty = true;
    if (node.type === 'approval') return createApproval(run, st, node);
    if (node.type === 'wait') {
      st.status = 'waiting'; run.status = 'waiting'; run.waitFor = { event: node.cfg.event, corr: run.correlationId, until: t + 120e3, stepId: st.id };
      st.logs.push({ t, m: `Waiting for ${node.cfg.event} with correlation ${run.correlationId}` });
      const already = S.d.events.find(e => e.name === node.cfg.event && e.correlationId === run.correlationId && e.status === 'accepted' && e.ts >= run.startedAt);
      if (already) resumeWait(run, already);
      return;
    }
    if (node.type === 'delay') { st.logs.push({ t, m: 'Durable sleep scheduled (compressed to 8s in this demo)' }); run.nextAt = t + 8000; return; }
    const [a, b] = meta.dur || [100, 300]; run.nextAt = t + rint(a, b); return;
  }
  if (st.status === 'retrying') { st.status = 'running'; st.attempts++; st.logs.push({ t, m: `Attempt ${st.attempts} started` }); const [a, b] = meta.dur || [100, 300]; run.nextAt = t + rint(a, b); SIM.dirty = true; return; }
  if (meta.fail && !st.forceOk && !run.test && (Math.random() < meta.fail || (run.mustFail && node.type === 'http'))) {
    const err = pick(node.type === 'http' ? ['HTTP 503 Service Unavailable', 'Timed out after 10s', 'HTTP 429 Too Many Requests'] : node.type === 'agent' ? ['Provider returned 529 overloaded', 'Output failed schema validation'] : ['Connection reset by PMS', 'HTTP 502 from connector', 'Lock timeout on record']);
    const max = (run.snapshot.settings.retries ?? 3) + 1;
    st.logs.push({ t, m: `Attempt ${st.attempts} failed: ${err}`, lvl: 'error' }); st.error = err;
    if (st.attempts >= max) { st.status = 'failed'; st.endedAt = t; ledger(run.ws, 'step.failed', { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'step', id: st.id }, `${node.name} failed after ${st.attempts} attempts: ${err}`, { run: run.id, error: err }, run.correlationId); return finish(run, 'failed', `${node.name}: ${err}`); }
    st.status = 'retrying'; const back = 1000 * 2 ** (st.attempts - 1); st.logs.push({ t, m: `Retrying in ${back / 1000}s (backoff)` }); run.nextAt = t + back; SIM.dirty = true;
    ledger(run.ws, 'step.retry', { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'step', id: st.id }, `${node.name} attempt ${st.attempts} failed, retrying`, { run: run.id, error: err }, run.correlationId);
    return;
  }
  st.output = outputFor(run, node, st, t);
  st.status = 'completed'; st.endedAt = t; st.logs.push({ t, m: 'Completed, checkpoint saved' });
  if (node.type === 'emit') {
    if (run.test) { st.output.dryRun = true; st.logs.push({ t, m: 'Test run: event not published (dry run)' }); }
    else { const e = publish({ ws: run.ws, name: node.cfg.event, data: st.output.data, source: { kind: 'flow', id: run.flowId, label: run.flowName }, correlationId: run.correlationId, causationId: run.eventId, hop: run.hop + 1, meta: { fromRun: run.id } }); st.output.eventId = e.id; st.output.status = e.status; if (e.status === 'blocked') st.logs.push({ t, m: `Gateway blocked the event: ${e.reason}`, lvl: 'error' }); }
  }
  const isAgent = node.type === 'agent';
  ledger(run.ws, isAgent ? 'agent.decision' : 'step.completed', isAgent ? { kind: 'agent', id: st.agent.agentId, label: agentName(st.agent.agentId) } : { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'step', id: st.id },
    isAgent ? `${agentName(st.agent.agentId)} decided ${st.output.decision} in ${node.name}` : `${node.name} completed`, isAgent ? { run: run.id, model: st.agent.model, decision: st.output.decision, reason: st.output.reason, retrieved: st.agent.retrieved.map(c => c.id), tokens: st.agent.tokensIn + st.agent.tokensOut } : { run: run.id, output: st.output }, run.correlationId);
  next(run, node, st);
}
function next(run, node, st) {
  let port = 'out';
  if (node.type === 'condition') port = st.output.result ? 'true' : 'false';
  if (node.type === 'approval') port = st.output.decision;
  const e = run.snapshot.edges.find(x => x.from === node.id && x.port === port);
  if (!e) return finish(run, node.type === 'approval' && port === 'rejected' ? 'rejected' : 'completed');
  run.cursor = e.to; run.status = 'running'; run.nextAt = T() + rint(60, 220); SIM.dirty = true;
}
function finish(run, status, err) {
  run.status = status; run.endedAt = T(); run.error = err || null; run.nextAt = null; SIM.dirty = true;
  ledger(run.ws, 'run.' + status, { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'run', id: run.id }, `${run.flowName} ${status}${err ? ': ' + err : ''} in ${fmtDur(run.endedAt - run.startedAt)}`, { steps: run.steps.length, cost: +run.cost.toFixed(4), tokens: run.tokens }, run.correlationId);
  if (status === 'failed') notify(run.ws, `Run failed: ${run.flowName}`, err || '', 'run-' + run.id, 'circle-x');
  const conv = SIM.convByCorr[run.correlationId];
  if (conv && run.flowId === 'f_reply' && status === 'completed') { const comp = run.steps.find(s => s.type === 'agent'); chatPush(conv, { role: 'bot', text: comp ? comp.output.text : 'Reply sent.', meta: `Composed by run ${run.id} (Guest reply flow) after the chain completed` }); }
  if (conv && status === 'failed') chatPush(conv, { role: 'tool', icon: 'circle-x', text: `${run.flowName} failed: ${err}. You can retry it from the run page.`, link: 'run-' + run.id });
}
function stepInput(run, node) {
  const c = node.cfg || {};
  if (node.type === 'agent') return { agent: c.agent, task: c.task, context: run.trigger };
  if (node.type === 'record') return { system: c.system, op: c.op, object: c.object, key: tmpl(c.key, run) };
  if (node.type === 'http') return { method: c.method, url: c.url, connection: c.conn };
  if (node.type === 'message') return { channel: c.channel, to: tmpl(c.to, run) };
  if (node.type === 'knowledge') return { sources: c.sources, query: tmpl(c.query, run), topK: c.topK };
  if (node.type === 'condition') return { expression: `steps["${(nodeOf(run, c.src) || {}).name}"].${c.field} == "${c.equals}"` };
  if (node.type === 'emit') return { event: c.event };
  if (node.type === 'wait') return { event: c.event, match: c.match, timeout: c.timeout };
  if (node.type === 'delay') return { duration: c.duration };
  return { event: run.trigger };
}
function tmpl(s, run) { return String(s || '').replace(/\{\{\s*event\.data\.(\w+)\s*\}\}/g, (m, k) => run.trigger[k] ?? m); }
function ctx(run) { const o = { ...run.trigger }; for (const s of run.steps) if (s.output) Object.assign(o, s.output.ctx || {}); return o; }
function outputFor(run, node, st, t) {
  const tr = run.trigger, c = node.cfg || {}, n = node.name.toLowerCase();
  switch (node.type) {
    case 'record':
      if (c.op === 'Get') return { found: true, reservationId: tr.reservationId || 'AA-24811', guest: tr.guestName || '', unit: tr.unit || pick(GUESTS)[2], arrival: 'Today', nights: rint(2, 9), channel: 'WhatsApp', ctx: { unit: tr.unit || pick(GUESTS)[2] } };
      if (c.op === 'Create') { const wo = 'WO-' + rint(5100, 5999); return { created: true, workOrderId: wo, status: 'open', ctx: { workOrderId: wo } }; }
      return { updated: true, reservationId: tr.reservationId, field: 'arrivalTime', value: tr.requestedTime || '15:00' };
    case 'http': return { status: n.includes('refund') ? 201 : 200, requestId: uid('req'), latencyMs: rint(120, 900) };
    case 'message': return { delivered: true, channel: c.channel === 'Same as conversation' ? 'WhatsApp' : c.channel, messageId: uid('msg') };
    case 'code':
      if (n.includes('readiness')) { const ready = Math.random() < .7; return { ready, eta: ready ? 'now' : `${rint(12, 14)}:${pick(['00', '15', '30', '45'])}`, ctx: { ready } }; }
      if (n.includes('refund')) { const amt = Number(tr.amount) || 180; return { eligible: Math.round(amt * .5 * 100) / 100, requested: amt, nights: rint(1, 3), ctx: { eligible: Math.round(amt * .5 * 100) / 100 } }; }
      if (n.includes('occupancy')) return { occupancy: rint(78, 96) + '%', arrivals: rint(8, 19), departures: rint(6, 16), openFaults: rint(0, 5) };
      return { firstName: first(tr.guestName), nights: tr.nights || rint(2, 7), arrival: tr.arrival || 'in 3 days' };
    case 'knowledge': { const ks = S.d.knowledge.filter(k => (c.sources || []).includes(k.id)).map(k => k.id); const r = retrieve(tmpl(c.query, run) + ' ' + JSON.stringify(tr), ks, c.topK || 3); return { chunks: r.map(x => ({ id: x.id, title: x.title, score: x.score })) }; }
    case 'condition': { const src = stepByNode(run, c.src); const v = src && src.output ? src.output[c.field] : undefined; return { value: v ?? null, equals: c.equals, result: v === c.equals }; }
    case 'delay': return { sleptUntil: t };
    case 'emit': return { event: c.event, data: emitData(run, node) };
    case 'agent': return agentStep(run, node, st, t);
  }
  return {};
}
function emitData(run, node) {
  const tr = run.trigger, x = ctx(run), c = node.cfg;
  const base = { conversationId: tr.conversationId || null, reservationId: tr.reservationId || null, guestName: tr.guestName || null };
  if (c.event === 'maintenance.dispatch.requested') { const sev = (run.steps.find(s => s.type === 'agent') || {}).output; return { workOrderId: x.workOrderId, unit: tr.unit, category: tr.category, severity: sev ? sev.decision : 'standard', conversationId: tr.conversationId }; }
  if (c.event === 'maintenance.dispatch.confirmed') { const pickStep = run.steps.find(s => s.type === 'agent'); return { workOrderId: tr.workOrderId, contractor: pickStep ? pickStep.output.contractor : 'HomeFix London', eta: pickStep ? pickStep.output.eta : 'tomorrow 09:00 to 11:00', conversationId: tr.conversationId }; }
  if (c.event === 'ngn.quote.ready') return { clientId: tr.clientId, city: tr.city, options: 3 };
  const out = { ...base, topic: c.topic, unit: x.unit || tr.unit || null };
  if (c.topic === 'early_checkin') { const dec = run.steps.find(s => s.type === 'agent'); const ap = run.steps.find(s => s.type === 'approval'); out.requestedTime = tr.requestedTime; out.decision = dec ? dec.output.decision : 'approve_free'; out.signedOffBy = ap && ap.output ? ap.output.by : null; }
  if (c.topic === 'maintenance') { const w = run.steps.find(s => s.type === 'wait'); const d = w && w.output ? w.output.data : {}; out.contractor = d.contractor; out.eta = d.eta; out.workOrderId = d.workOrderId; }
  if (c.topic && c.topic.startsWith('refund')) { out.amount = x.eligible || tr.amount; out.currency = tr.currency || 'GBP'; }
  if (c.topic === 'welcome') { out.arrival = tr.arrival; out.unit = tr.unit; }
  return out;
}
function agentStep(run, node, st, t) {
  const ag = S.d.agents.find(a => a.id === node.cfg.agent) || S.d.agents[0];
  const tr = run.trigger, outs = (node.cfg.outcomes || [['done', 1]]).map(x => x[0]); let oc = wpick((node.cfg.outcomes || [['done', 1]]).map(([v, w]) => ({ v, w }))).v;
  if (outs.includes('approve_free') && outs.includes('approve_with_fee')) { const h = parseInt(String(tr.requestedTime || '12:00').slice(0, 2)), ready = ctx(run).ready !== false; oc = Math.random() < .15 ? 'needs_review' : h < 12 ? 'approve_with_fee' : ready ? 'approve_free' : 'needs_review'; }
  if (outs.includes('urgent') && tr.category) oc = ['heating', 'plumbing'].includes(tr.category) ? 'urgent' : tr.category === 'other' ? 'cosmetic' : 'standard';
  const retrieved = retrieve(node.name + ' ' + JSON.stringify(tr), ag.knowledge, 3);
  const tin = rint(900, 2600), tout = rint(120, 420), pr = PRICE[ag.model] || [.002, .01], cost = tin / 1000 * pr[0] + tout / 1000 * pr[1];
  const top = retrieved[0] ? retrieved[0].title : 'policy';
  let reason = '', extra = {};
  const R = {
    approve_free: `Requested ${tr.requestedTime || '12:00'}. Housekeeping reports the apartment ready. ${top} allows free early check-in from 12:00 when ready.`,
    approve_with_fee: `Requested ${tr.requestedTime || '11:00'}, before 12:00. ${top} sets a £25 fee for 08:00 to 12:00 arrivals, subject to readiness.`,
    needs_review: `Requested ${tr.requestedTime || '12:00'}. Housekeeping cannot yet confirm the apartment will be ready. Check-in policy §2.4 requires duty manager review.`,
    urgent: `“${String(tr.description || '').slice(0, 60)}” affects heat, water or power. Maintenance SLA §1: contractor on site within 4 hours.`,
    standard: `Category ${tr.category || 'appliance'} with no safety impact. SLA §2: fix within 24 hours.`,
    cosmetic: 'No loss of function reported. SLA §2: schedule within 5 working days.',
    recommend_full: `Guest reports a documented emergency. Refund policy §2 allows a full refund of unused nights.`,
    recommend_partial: `Early departure notified with more than 24 hours notice. Policy §2: 50% of unused nights.`,
    recommend_decline: `Departure notified on the day with no emergency documented. Policy §2 gives no refund.`
  };
  reason = R[oc] || '';
  if (node.name.toLowerCase().includes('contractor')) { const ctr = CONTRACTORS[tr.category] || 'HomeFix London'; const eta = tr.severity === 'urgent' ? `today by ${pad(new Date(t + 3 * 3600e3).getHours())}:00` : pick(['tomorrow 09:00 to 11:00', 'tomorrow 13:00 to 15:00', 'Thursday 10:00 to 12:00']); extra = { contractor: ctr, eta }; reason = `${ctr} is the approved contractor for ${tr.category || 'this fault'}. Earliest slot inside the ${tr.severity || 'standard'} SLA is ${eta}.`; }
  if (node.name.toLowerCase().includes('compose')) { extra = { text: replyText(tr) }; reason = `Tone guide retrieved. Outcome topic ${tr.topic}. Reply kept under 80 words with one next step.`; }
  if (node.name.toLowerCase().includes('shortlist')) { extra = { shortlist: ['Canal House Residences', 'Urbanstay Central', 'Northgate Serviced Flats'] }; reason = `Three suppliers within ${tr.budget ? '£' + tr.budget : 'budget'} per month and 30 minutes of the client office in ${tr.city || 'the city'}.`; }
  if (node.name.toLowerCase().includes('summarise')) { extra = { text: '87% occupied, 14 arrivals, 11 departures, 2 open faults, no complaints overnight.' }; reason = 'Summarised the occupancy query result into five bullets.'; }
  st.agent = { agentId: ag.id, model: ag.model, provider: ag.provider, retrieved, tokensIn: tin, tokensOut: tout, cost, prompt: node.cfg.task, temperature: ag.temp };
  run.cost += cost; run.tokens += tin + tout;
  return { decision: oc, reason, ...extra };
}
function replyText(d) {
  const f = first(d.guestName), u = d.unit || 'your apartment';
  switch (d.topic) {
    case 'early_checkin':
      if (d.decision === 'approve_with_fee') return `Hi ${f}, we can welcome you early at ${d.requestedTime}. Arrivals before 12:00 carry a £25 fee, which we've added to your booking. Your door code will arrive by text 30 minutes before.`;
      if (d.decision === 'needs_review') return `Hi ${f}, our duty manager has confirmed early check-in at ${d.requestedTime}. Your door code will arrive by text 30 minutes before. See you soon!`;
      return `Hi ${f}, good news: ${u} will be ready for you at ${d.requestedTime} at no extra charge. Your door code will arrive by text 30 minutes before.`;
    case 'early_checkin_declined': return `Hi ${f}, I'm sorry, we can't offer early check-in this time because the apartment is still being prepared. You're welcome to leave bags at our Shoreditch reception from 10:00, and we'll text you the moment it's ready.`;
    case 'maintenance': return `Hi ${f}, thanks for flagging this. ${d.contractor || 'Our contractor'} is booked and will be with you ${d.eta || 'shortly'}. Your reference is ${d.workOrderId || 'on its way'}. Reply here if anything changes.`;
    case 'refund_approved': return `Hi ${f}, Finance has approved a refund of £${Number(d.amount || 0).toFixed(2)}. It will go back to your original payment method within 5 to 10 working days.`;
    case 'refund_declined': return `Hi ${f}, I'm sorry, we're not able to refund this under our cancellation policy (§2). If your circumstances change, reply here and we'll take another look.`;
    case 'welcome': return `Hi ${f}, we're looking forward to welcoming you to ${u}. Check-in is from 15:00 and your door code arrives by text 30 minutes before.`;
  }
  return `Hi ${f}, thanks for your patience. We've updated your request.`;
}

/* ---------- Approvals ---------- */
function createApproval(run, st, node) {
  const t = T(); const evt = S.d.events.find(e => e.id === run.eventId); const contract = evt && evt.contract ? S.d.contracts.find(c => c.id === evt.contract) : null;
  const rec = [...run.steps].reverse().find(s => s.type === 'agent' && s.output);
  const origin = originAgent(run.correlationId);
  const ap = { id: uid('apr'), ws: run.ws, runId: run.id, stepId: st.id, flowId: run.flowId, flowName: run.flowName, title: node.cfg.title || node.name, step: node.name, role: node.cfg.role, sla: node.cfg.sla, createdAt: t, status: 'pending',
    risk: contract ? contract.risk : 'medium', requestedBy: origin, recommendation: rec ? { agentId: rec.agent.agentId, decision: rec.output.decision, reason: rec.output.reason } : null, context: run.trigger, correlationId: run.correlationId,
    autoAt: SIM.convByCorr[run.correlationId] || (SIM.ff && t > SIM.ffEnd - 3 * 60e3) ? null : t + (SIM.ff ? rnd(30e3, 280e3) : rnd(45e3, 110e3)) };
  S.d.approvals.push(ap); if (S.d.approvals.length > 600) { const i = S.d.approvals.findIndex(a => a.status !== 'pending'); if (i >= 0) S.d.approvals.splice(i, 1); }
  st.status = 'waiting'; st.approvalId = ap.id; st.logs.push({ t, m: `Waiting for ${node.cfg.role || 'approver'} in the approvals inbox` });
  run.status = 'waiting'; run.nextAt = null; SIM.dirty = true;
  ledger(run.ws, 'approval.requested', { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'approval', id: ap.id }, `${ap.title} requested (${run.flowName})`, { run: run.id, recommendation: ap.recommendation }, run.correlationId);
  notify(run.ws, 'Approval needed', `${ap.title} · ${run.flowName}`, 'approvals', 'user-check');
  const conv = SIM.convByCorr[run.correlationId];
  if (conv) chatPush(conv, { role: 'tool', icon: 'user-check', text: `${run.flowName} is waiting for ${node.name}. Approve or reject it in the approvals inbox to let the run continue.`, link: 'approvals', linkLabel: 'Open approvals' });
}
function decide(apId, decision, comment, by) {
  const ap = S.d.approvals.find(a => a.id === apId); if (!ap || ap.status !== 'pending') return false;
  const t = T(); ap.status = decision; ap.decidedAt = t; ap.by = by; ap.comment = comment || '';
  const run = S.d.runs.find(r => r.id === ap.runId);
  ledger(ap.ws, decision === 'approved' ? 'approval.granted' : 'approval.rejected', { kind: 'human', id: by, label: by }, { kind: 'approval', id: ap.id }, `${ap.title} ${decision} by ${by}${comment ? ': “' + comment + '”' : ''}`, { run: ap.runId, comment: comment || '' }, ap.correlationId);
  if (run && run.status === 'waiting') {
    const st = run.steps.find(s => s.id === ap.stepId);
    st.status = 'completed'; st.endedAt = t; st.output = { decision, by, comment: comment || '' }; st.logs.push({ t, m: `${decision === 'approved' ? 'Approved' : 'Rejected'} by ${by}` });
    next(run, nodeOf(run, st.nodeId), st);
  }
  SIM.dirty = true; return true;
}
function resumeWait(run, evt) {
  const st = run.steps.find(s => s.id === run.waitFor.stepId); if (!st) return;
  const t = T(); st.status = 'completed'; st.endedAt = t; st.output = { eventId: evt.id, data: evt.data }; st.logs.push({ t, m: `Matched ${evt.name} (${evt.id}) on correlation` });
  run.waitFor = null;
  ledger(run.ws, 'step.completed', { kind: 'flow', id: run.flowId, label: run.flowName }, { kind: 'step', id: st.id }, `${st.name} received ${evt.name}`, { run: run.id, event: evt.id }, run.correlationId);
  next(run, nodeOf(run, st.nodeId), st);
}
function originAgent(corr) { const e = S.d.events.find(x => x.correlationId === corr && x.source.kind === 'agent'); return e ? e.source.id : null; }

/* ---------- Retrieval ---------- */
function retrieve(q, sources, k = 3) {
  const words = String(q).toLowerCase().match(/[a-zÀ-ſ]{3,}/g) || [];
  const pool = S.d.chunks.filter(c => !sources || sources.includes(c.ks));
  const scored = pool.map(c => { const tx = (c.title + ' ' + c.text).toLowerCase(); let s = 0; for (const w of new Set(words)) if (tx.includes(w)) s += w.length > 5 ? 2 : 1; return { c, s }; }).sort((a, b) => b.s - a.s);
  const top = scored[0] ? scored[0].s || 1 : 1;
  return scored.slice(0, k).map((x, i) => ({ id: x.c.id, title: x.c.title, ks: x.c.ks, text: x.c.text, score: +(x.s ? .58 + .37 * (x.s / top) - i * .03 : .31 + Math.random() * .12).toFixed(2) }));
}

/* ---------- Agent turns (agents triggering processes) ---------- */
function classify(m) {
  const s = m.toLowerCase();
  if (/refund|money back|reimburs|refunded/.test(s)) return 'refund';
  if (/extend|change my booking|move our booking|more nights|add .* nights|move .*booking/.test(s)) return 'amend';
  if (/early|check in at|check-in at|earlier|drop in at/.test(s)) return 'early';
  if (/leak|broken|not working|isn't working|isn’t working|doesn't work|won't|stopped|no hot water|blocked|virker ikke|dropping|freezing|holdt op/.test(s)) return 'issue';
  return 'general';
}
function category(m) { const s = m.toLowerCase(); if (/heat|radiator|cold|freezing|radiatoren/.test(s)) return 'heating'; if (/leak|water|shower|drain|toilet|tap/.test(s)) return 'plumbing'; if (/wi-?fi|internet/.test(s)) return 'wifi'; if (/light|power|socket|electric/.test(s)) return 'electrical'; if (/dishwasher|oven|fridge|washing|køleskab|kettle/.test(s)) return 'appliance'; return 'other'; }
function parseTime(m) { const all = [...m.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)].filter(x => +x[1] <= 23); const x = all[all.length - 1]; if (!x) return '12:00'; let h = +x[1]; if (x[3] && x[3].toLowerCase() === 'pm' && h < 12) h += 12; if (!x[3] && h < 7) h += 12; return `${pad(h)}:${x[2] || '00'}`; }
function runTurn(q) {
  const evt = S.d.events.find(e => e.id === q.eventId), ag = S.d.agents.find(a => a.id === q.agentId); if (!evt || !ag || ag.status !== 'active') return;
  const t = T(), d = evt.data || {}, msg = d.message || '', intent = evt.meta.intent || classify(msg);
  const retrieved = retrieve(msg, ag.knowledge, 3);
  const tin = rint(1400, 3200), tout = rint(90, 260), pr = PRICE[ag.model] || [.002, .01], cost = tin / 1000 * pr[0] + tout / 1000 * pr[1];
  const turn = { id: uid('turn'), ws: ag.ws, agentId: ag.id, ts: t, eventId: evt.id, correlationId: evt.correlationId, message: msg, intent, retrieved, tokensIn: tin, tokensOut: tout, cost, model: ag.model, action: 'answered', contract: null, callEvent: null, reply: '' };
  const conv = evt.meta.playground ? evt.meta.conv : null;
  const call = (name, data) => { const e = publish({ ws: ag.ws, name, data, source: { kind: 'agent', id: ag.id }, correlationId: evt.correlationId, causationId: evt.id, hop: evt.hop + 1, idem: conv ? null : `${name}:${d.conversationId || (data.clientId + ":" + data.moveIn)}`, meta: { viaTurn: turn.id } }); turn.contract = name; turn.callEvent = e.id; turn.action = e.status === 'accepted' ? 'called_contract' : 'contract_blocked'; return e; };
  const f = first(d.guestName);
  if (evt.name === 'ngn.client.request.received') {
    const e = call('ngn.quote.request', { clientId: d.clientId, city: d.city, budget: d.budget, moveIn: d.moveIn, nights: d.nights });
    turn.reply = e.status === 'accepted' ? `Brief for ${d.city} accepted. Quote preparation started.` : `Could not start a quote: ${e.reason}`;
  } else if (intent === 'early') {
    const time = parseTime(msg); const e = call('guest.checkin.early_request', { reservationId: d.reservationId, guestName: d.guestName, requestedTime: time, reason: msg, conversationId: d.conversationId });
    turn.reply = e.status === 'accepted' ? `Thanks ${f}! I've asked our operations team about checking in at ${time}. I'll message you here as soon as it's confirmed.` : `Thanks ${f}, I've noted your request and a member of the team will confirm shortly.`;
  } else if (intent === 'issue') {
    const name = 'guest.issue.report'; const data = ag.ws === 'ndk' ? { reservationId: d.reservationId, unit: d.unit, description: msg, conversationId: d.conversationId } : { reservationId: d.reservationId, guestName: d.guestName, unit: d.unit, category: category(msg), description: msg, conversationId: d.conversationId };
    const e = call(name, data);
    turn.reply = e.status === 'accepted' ? `I'm sorry about that, ${f}. I've reported it to maintenance and will update you with a time shortly.` : `I'm sorry about that, ${f}. I've flagged it to the team directly.`;
  } else if (intent === 'refund' && ag.contracts.includes('c_refund')) {
    const amt = rint(1, 3) * rint(120, 210); const e = call('billing.refund.request', { reservationId: d.reservationId, guestName: d.guestName, amount: amt, currency: 'GBP', reason: msg, conversationId: d.conversationId });
    turn.reply = e.status === 'accepted' ? `I'm sorry to hear that, ${f}. I've passed your refund request to our Finance team, who review every refund. I'll let you know their decision here.` : `I've passed this to the team, ${f}.`;
  } else if (intent === 'amend') {
    const e = call('booking.amend', { reservationId: d.reservationId, departure: '2026-12-12' });
    turn.reply = e.status === 'accepted' ? 'Done.' : `I can't change bookings myself, ${f}, so I've flagged this for our reservations team. They'll reply here within the hour.`;
  } else {
    const top = retrieved[0]; turn.reply = `Hi ${f}! ${top ? top.text : 'Let me check that with the team.'}`;
  }
  S.d.turns.push(turn); if (S.d.turns.length > 600) S.d.turns.splice(0, S.d.turns.length - 600);
  ledger(ag.ws, 'agent.turn', { kind: 'agent', id: ag.id, label: ag.name }, { kind: 'turn', id: turn.id }, turn.action === 'answered' ? `${ag.name} answered from knowledge (${retrieved.map(r => r.title).join(', ')})` : `${ag.name} ${turn.action === 'called_contract' ? 'called' : 'was blocked calling'} ${turn.contract}`, { message: msg, intent, retrieved: retrieved.map(r => r.id), action: turn.action, contract: turn.contract, reply: turn.reply, model: ag.model, tokens: tin + tout }, evt.correlationId);
  SIM.dirty = true;
  if (conv) {
    chatPush(conv, { role: 'tool', icon: 'book-open', text: `Retrieved ${retrieved.length} chunks: ${retrieved.map(r => `${r.title} (${r.score})`).join(', ')}` });
    if (turn.contract) { const ce = S.d.events.find(e => e.id === turn.callEvent); chatPush(conv, { role: 'tool', icon: ce.status === 'accepted' ? 'zap' : 'shield-alert', text: ce.status === 'accepted' ? `Called contract ${turn.contract}. Gateway accepted event ${ce.id} and started ${ce.runs.length ? ce.runs.map(id => { const r = S.d.runs.find(x => x.id === id); return r ? r.flowName : id; }).join(', ') : 'no flows'}.` : `Gateway blocked ${turn.contract}: ${ce.reason}`, link: ce.runs.length ? 'run-' + ce.runs[0] : null, linkLabel: 'Watch the run' }); }
    chatPush(conv, { role: 'bot', text: turn.reply, meta: `${ag.model} · ${fmtNum(tin + tout)} tokens · ${gbp4(cost)}` });
  }
}
function chatPush(conv, m) { const c = S.ui.chats && S.ui.chats[conv]; if (!c) return; c.typing = false; c.msgs.push({ ...m, ts: T() }); SIM.chatHook && SIM.chatHook(conv); }

/* ---------- External traffic generator ---------- */
function genExternal() {
  const sc = wpick([{ k: 'arvel_msg', w: 50 }, { k: 'booking', w: 13 }, { k: 'dup', w: 3 }, { k: 'dk_msg', w: 14 }, { k: 'ngn', w: 7 }]).k;
  if (sc === 'arvel_msg' || sc === 'dk_msg') {
    const dk = sc === 'dk_msg'; const g = pick(dk ? DK_GUESTS : GUESTS);
    const intent = dk ? wpick([{ v: 'issue', w: 50 }, { v: 'general', w: 50 }]).v : wpick([{ v: 'early', w: 26 }, { v: 'issue', w: 27 }, { v: 'refund', w: 9 }, { v: 'general', w: 31 }, { v: 'amend', w: 7 }]).v;
    let msg = pick((dk ? DK_MSGS : MSGS)[intent]); if (Array.isArray(msg)) msg = msg[0];
    return publish({ ws: dk ? 'ndk' : 'arvel', name: 'guest.message.received', data: { conversationId: 'conv_' + rint(10000, 99999), channel: pick(['WhatsApp', 'Web chat', 'WhatsApp', 'Email']), guestName: g[0], reservationId: g[1], unit: g[2], message: msg }, source: { kind: 'channel', label: 'Guest channels' }, meta: { intent } });
  }
  if (sc === 'booking' || sc === 'dup') {
    const g = pick(GUESTS); const rid = sc === 'dup' && SIM.lastBooking ? SIM.lastBooking : 'AA-' + rint(25000, 25999);
    const data = sc === 'dup' && SIM.lastBookingData ? SIM.lastBookingData : { reservationId: rid, guestName: g[0], unit: g[2], arrival: fmtDate(T() + rint(4, 30) * 864e5), nights: rint(2, 14), channel: pick(['Direct', 'Booking.com', 'Expedia', 'Corporate']) };
    SIM.lastBooking = rid; SIM.lastBookingData = data;
    return publish({ ws: 'arvel', name: 'pms.booking.created', data, source: { kind: 'webhook', label: 'PMS bookings webhook' }, idem: 'pms:' + rid });
  }
  const b = pick(NGN_BRIEFS);
  return publish({ ws: 'ngn', name: 'ngn.client.request.received', data: { clientId: b[0], city: b[1], budget: b[2], nights: b[3], moveIn: fmtISO(T() + rint(10, 40) * 864e5) }, source: { kind: 'webhook', label: 'Client portal' } });
}
const fmtISO = t => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/* ---------- Tick ---------- */
function tick(t) {
  const act = S.d.runs.filter(r => r.status === 'running' || r.status === 'waiting');
  for (const r of act) {
    if (r.status === 'running' && r.nextAt != null && r.nextAt <= t) advance(r, t);
    else if (r.status === 'waiting' && r.waitFor && r.waitFor.until <= t) { const st = r.steps.find(s => s.id === r.waitFor.stepId); st.status = 'failed'; st.endedAt = t; st.error = 'Timed out waiting for ' + r.waitFor.event; r.waitFor = null; finish(r, 'failed', st.name + ': timed out'); }
  }
  if (SIM.turnQ.length) { const due = SIM.turnQ.filter(q => q.at <= t); SIM.turnQ = SIM.turnQ.filter(q => q.at > t); due.forEach(runTurn); }
  for (const ap of S.d.approvals) if (ap.status === 'pending' && ap.autoAt && ap.autoAt <= t) {
    const by = ap.flowId === 'f_refund' ? 'Sam Okafor' : ap.ws === 'ngn' ? 'Priya Shah' : 'Tom Hughes';
    const ok = Math.random() < (ap.flowId === 'f_refund' && ap.recommendation && ap.recommendation.decision === 'recommend_decline' ? .3 : .85);
    decide(ap.id, ok ? 'approved' : 'rejected', ok ? pick(['Fine, go ahead.', 'Approved.', '', 'OK per policy.']) : pick(['Not this time, apartment not ready.', 'Outside policy, decline politely.', 'Declined.']), by);
  }
}
function loop() {
  const t = Date.now(); const dt = SIM.lastTick ? t - SIM.lastTick : 0; SIM.lastTick = t;
  if (S.live && S.session) {
    if (Math.random() < Math.min(1, dt / 3400)) genExternal();
    if (t >= SIM.nextDigest) { SIM.nextDigest = t + 150e3; publish({ ws: 'ndk', name: 'schedule.daily_digest', data: { cron: '0 7 * * *', firedAt: fmtTime(t) }, source: { kind: 'schedule', label: 'Cron 0 7 * * * (every 2.5 min in demo)' } }); }
    tick(t);
  } else if (!S.live) { // freeze: shift timers so paused time does not count
    for (const r of S.d.runs) { if (r.nextAt) r.nextAt += dt; if (r.waitFor) r.waitFor.until += dt; }
    for (const q of SIM.turnQ) q.at += dt; for (const a of S.d.approvals) if (a.autoAt) a.autoAt += dt;
  }
}
function seedHistory() {
  SIM.ff = true; const end = Date.now(); SIM.ffEnd = end; let t = end - 65 * 60e3; let nextGen = t; SIM.ffT = t;
  publish({ ws: 'ndk', name: 'schedule.daily_digest', data: { cron: '0 7 * * *', firedAt: fmtTime(t) }, source: { kind: 'schedule', label: 'Cron 0 7 * * *' } });
  let loopDemo = false;
  while (t < end) {
    SIM.ffT = t;
    if (t >= nextGen) { genExternal(); nextGen = t + rnd(3000, 15000); }
    if (!SIM.failSet && t > end - 30 * 60e3) { SIM.failSet = true; SIM.failNext = 'f_dispatch'; }
    if (!loopDemo && t > end - 22 * 60e3) { loopDemo = true; publish({ ws: 'arvel', name: 'guest.reply.requested', data: { topic: 'early_checkin', conversationId: 'conv_31877', guestName: 'Oliver Grant' }, source: { kind: 'flow', id: 'f_reply', label: 'Guest reply (staging copy)' }, correlationId: uid('cor'), hop: 9 }); }
    tick(t); t += 400;
  }
  SIM.ff = false; SIM.nextDigest = Date.now() + 60e3;
}
