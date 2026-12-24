/* Overview, events, runs, run detail, approvals */
'use strict';
const isActive = r => r.status === 'running' || r.status === 'waiting';
const wsEvents = () => inWs(S.d.events);
const wsRuns = () => inWs(S.d.runs);

/* ---------- Overview ---------- */
P.overview = {
  title: 'Overview',
  render() {
    const flows = inWs(S.d.flows), agents = inWs(S.d.agents);
    if (!flows.length && !agents.length) return onboarding();
    const ws = S.d.workspaces.find(w => w.id === S.ws);
    return `${pageHead('Overview', `Live view of ${esc(ws.name)}: what is coming in, what is running and what needs a person.`, `<button class="btn outline" data-a="sendEvent">${ic('send')} Send test event</button><a class="btn" href="#flows">${ic('workflow')} Open flows</a>`)}
    ${R('kpis')}
    <div class="grid g-main mt16">
      <div class="card"><div class="card-h"><div><div class="card-t">Event throughput</div><div class="card-d">Events per minute entering the gateway, last 60 minutes</div></div><div class="row xs muted gap12"><span class="row gap4"><span class="dot" style="color:var(--agent)"></span>Accepted</span><span class="row gap4"><span class="dot" style="color:var(--destructive)"></span>Blocked</span></div></div>
        <div class="card-c"><div class="fig" id="ov-fig"><svg id="ov-svg" role="img" aria-label="Events per minute over the last hour"></svg></div></div></div>
      <div class="card"><div class="card-h"><div><div class="card-t">Needs a person</div><div class="card-d">Runs paused at a human approval step</div></div><a class="btn ghost sm" href="#approvals">View all</a></div><div class="card-c">${R('needs')}</div></div>
    </div>
    <div class="grid g-main mt16">
      <div class="card"><div class="card-h"><div><div class="card-t">Recent runs</div><div class="card-d">Durable executions across all flows</div></div><a class="btn ghost sm" href="#runs">View all</a></div><div class="card-c">${R('recent')}</div></div>
      <div class="col gap16">
        <div class="card"><div class="card-h"><div><div class="card-t">Agent activity</div><div class="card-d">Turns and steps in the last hour, with spend today</div></div></div><div class="card-c">${R('agents')}</div></div>
        <div class="card"><div class="card-h"><div><div class="card-t">Guardrail interventions</div><div class="card-d">Events the gateway refused</div></div><a class="btn ghost sm" href="#guardrails">Policies</a></div><div class="card-c">${R('blocked')}</div></div>
      </div></div>`;
  },
  regions: {
    kpis() {
      const t = Date.now(), ev = wsEvents(), runs = wsRuns();
      const e15 = ev.filter(e => e.ts > t - 15 * 60e3), ePrev = ev.filter(e => e.ts > t - 30 * 60e3 && e.ts <= t - 15 * 60e3);
      const act = runs.filter(isActive), wait = act.filter(r => r.status === 'waiting');
      const fin = runs.filter(r => r.endedAt && r.endedAt > t - 3600e3 && !r.test), ok = fin.filter(r => r.status === 'completed' || r.status === 'rejected').length;
      const pend = inWs(S.d.approvals).filter(a => a.status === 'pending'); const oldest = pend.length ? Math.min(...pend.map(a => a.createdAt)) : null;
      const agents = inWs(S.d.agents); const spend = agents.reduce((s, a) => s + agentSpend(a.id), 0), budget = agents.reduce((s, a) => s + a.dailyBudget, 0);
      const delta = ePrev.length ? Math.round((e15.length - ePrev.length) / ePrev.length * 100) : 0;
      const k = (l, i, v, d, href) => `<a class="card kpi" href="#${href}" style="text-decoration:none;display:block"><div class="card-c"><div class="lbl">${l}${ic(i)}</div><div class="v">${v}</div><div class="d">${d}</div></div></a>`;
      return `<div class="grid g4">${k('Events, last 15 min', 'zap', fmtNum(e15.length), `<span class="${delta >= 0 ? 'up' : 'down'}">${delta >= 0 ? '+' : ''}${delta}%</span> vs previous 15 min · ${(e15.length / 15).toFixed(1)}/min`, 'events')}
        ${k('Active runs', 'play', fmtNum(act.length), `${wait.length} waiting on a person or event`, 'runs')}
        ${k('Success rate, 1 hour', 'circle-check', fin.length ? (ok / fin.length * 100).toFixed(1) + '%' : '–', `${fmtNum(fin.length - ok)} failed of ${fmtNum(fin.length)} finished`, 'runs')}
        ${k('Agent spend today', 'pound-sterling', gbp(spend), `${Math.round(spend / budget * 100) || 0}% of ${gbp(budget)} combined budget · ${pend.length} approvals pending${oldest ? ', oldest ' + fmtAgo(oldest) : ''}`, 'agents')}</div>`;
    },
    needs() {
      const pend = inWs(S.d.approvals).filter(a => a.status === 'pending').sort((a, b) => a.createdAt - b.createdAt).slice(0, 4);
      if (!pend.length) return `<div class="muted small" style="padding:18px 0;text-align:center">${ic('circle-check')} Nothing waiting. Approvals appear here when a flow needs sign-off.</div>`;
      return pend.map(a => `<div class="list-item"><span class="avatar sm" style="background:var(--warning-bg);color:var(--warning)">${ic('user-check', 'sm')}</span><div class="grow" style="overflow:hidden"><div class="trunc" style="font-weight:500">${esc(a.title)}</div><div class="xs muted trunc">${[a.context.guestName || a.context.clientId, a.flowName, fmtAgo(a.createdAt)].filter(Boolean).map(esc).join(' · ')}</div></div><button class="btn outline xs" data-a="reviewApproval" data-id="${a.id}">Review</button></div>`).join('');
    },
    recent() {
      const runs = wsRuns().slice(-8).reverse();
      if (!runs.length) return empty('play', 'No runs yet', 'Runs appear when an event triggers a published flow.');
      return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Flow</th><th>Status</th><th class="hide-sm">Triggered by</th><th class="num">Duration</th><th class="num hide-sm">Started</th></tr></thead><tbody>${runs.map(r => `<tr class="clickable" data-a="go" data-h="run-${r.id}"><td><div style="font-weight:500" class="trunc">${esc(r.flowName)}</div><div class="xs muted mono">${r.id}</div></td><td>${badge(r.status)}</td><td class="hide-sm"><code>${esc(r.eventName)}</code></td><td class="num">${fmtDur((r.endedAt || Date.now()) - r.startedAt)}</td><td class="num hide-sm muted">${fmtAgo(r.startedAt)}</td></tr>`).join('')}</tbody></table></div>`;
    },
    agents() {
      const t = Date.now(); const ags = inWs(S.d.agents);
      if (!ags.length) return '<p class="muted small">No agents in this workspace.</p>';
      const rows = ags.map(a => { const turns = S.d.turns.filter(x => x.agentId === a.id && x.ts > t - 3600e3).length; let steps = 0; for (const r of S.d.runs) if (r.ws === a.ws && r.startedAt > t - 3600e3) for (const s of r.steps) if (s.agent && s.agent.agentId === a.id) steps++; return { a, n: turns + steps, turns, steps, spend: agentSpend(a.id) }; });
      const max = Math.max(1, ...rows.map(r => r.n));
      return `<div class="bars">${rows.map(r => `<div class="bar-row"><a href="#agent-${r.a.id}" class="trunc" style="text-decoration:none">${esc(r.a.name)}</a><div class="bar" title="${r.turns} conversation turns, ${r.steps} flow steps"><i style="width:${r.n / max * 100}%"></i></div><span class="num xs muted" style="text-align:right">${r.n} · ${gbp(r.spend)}</span></div>`).join('')}</div>`;
    },
    blocked() {
      const b = wsEvents().filter(e => e.status === 'blocked').slice(-4).reverse();
      if (!b.length) return '<p class="muted small">No interventions in this workspace.</p>';
      return b.map(e => `<button class="list-item" style="width:100%;border-left:0;border-right:0;border-top:0;background:none;text-align:left;cursor:pointer" data-a="openEvent" data-id="${e.id}"><span class="avatar sm" style="background:var(--danger-bg);color:var(--danger)">${ic('shield-alert', 'sm')}</span><span class="grow" style="overflow:hidden"><span class="trunc" style="display:block;font-weight:500"><code>${esc(e.name)}</code></span><span class="xs muted" style="display:block">${esc(e.reason)}</span></span><span class="xs muted nowrap">${fmtAgo(e.ts)}</span></button>`).join('');
    }
  },
  mount() { const s = $('#ov-svg'); if (!s) return; drawThroughput(); const ro = new ResizeObserver(drawThroughput); ro.observe($('#ov-fig')); P.overview._ro = ro; },
  live() { ['kpis', 'needs', 'recent', 'agents', 'blocked'].forEach(region); drawThroughput(); }
};
function drawThroughput() {
  const s = $('#ov-svg'); if (!s) return; const W = s.clientWidth, H = s.clientHeight; if (!W) return;
  const t = Date.now(), N = 60, b = Array.from({ length: N }, () => [0, 0]);
  for (const e of wsEvents()) { const i = N - 1 - Math.floor((t - e.ts) / 60e3); if (i >= 0 && i < N) b[i][e.status === 'blocked' ? 1 : 0]++; }
  const max = Math.max(4, ...b.map(x => x[0] + x[1])); const top = Math.ceil(max / 4) * 4;
  const L = 30, Rm = 8, Tp = 10, Bm = 24, iw = W - L - Rm, ih = H - Tp - Bm;
  const x = i => L + i / (N - 1) * iw, y = v => Tp + ih - v / top * ih;
  const line = b.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v[0]).toFixed(1)}`).join('');
  const grid = [0, .5, 1].map(f => `<line x1="${L}" x2="${W - Rm}" y1="${y(top * f)}" y2="${y(top * f)}" stroke="var(--border)"/><text x="${L - 6}" y="${y(top * f) + 4}" text-anchor="end">${top * f}</text>`).join('');
  const ticks = [0, 15, 30, 45, 59].filter((_, i) => W > 520 || i % 2 === 0).map(i => `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === 59 ? 'end' : 'middle'}">${i === 59 ? 'now' : `-${60 - i}m`}</text>`).join('');
  const bl = b.map((v, i) => v[1] ? `<rect x="${x(i) - 2}" y="${y(v[1])}" width="4" height="${y(0) - y(v[1])}" rx="1" fill="var(--destructive)"/>` : '').join('');
  s.innerHTML = `${grid}<path d="${line}L${x(N - 1)},${y(0)}L${x(0)},${y(0)}Z" fill="var(--agent)" opacity=".12"/><path d="${line}" fill="none" stroke="var(--agent)" stroke-width="2" stroke-linejoin="round"/>${bl}<circle cx="${x(N - 1)}" cy="${y(b[N - 1][0])}" r="3.5" fill="var(--agent)"/>${ticks}`;
}
function onboarding() {
  const ws = S.d.workspaces.find(w => w.id === S.ws);
  const steps = [
    ['Connect a model provider', 'Bring your own key for Anthropic, OpenAI, Google or Mistral.', provs().some(p => p.status === 'connected'), 'settings', 'providers'],
    ['Create your first agent', 'Give it a purpose, a model, knowledge and the contracts it may call.', inWs(S.d.agents).length > 0, 'agents', null, 'newAgent'],
    ['Publish a contract', 'A typed, versioned process that agents and systems are allowed to trigger.', inWs(S.d.contracts).length > 0, 'contracts', null, 'newContract'],
    ['Build and publish a flow', 'Drag steps onto the canvas, or write it with the TypeScript SDK.', inWs(S.d.flows).some(f => f.status === 'active'), 'flows', null, 'newFlow'],
    ['Send your first event', 'Use the console, the HTTP API or MCP to send an event.', inWs(S.d.events).length > 0, 'events', null, 'sendEvent'],
    ['Invite your team', 'Builders, approvers and viewers each get the right access.', mems().length > 1, 'settings', 'members']
  ];
  const done = steps.filter(s => s[2]).length;
  return `${pageHead(`Welcome to ${ws.name}`, 'This workspace is empty. Work through the checklist to get your first agent triggering an auditable process.', `<button class="btn outline" data-a="switchWs" data-id="arvel">${ic('layers')} Explore the sample workspace</button>`)}
  <div class="card"><div class="card-h"><div><div class="card-t">Get started</div><div class="card-d">${done} of ${steps.length} complete</div></div><div style="width:200px" class="progress"><i style="width:${done / steps.length * 100}%"></i></div></div>
  <div class="card-c">${steps.map(([t, d, ok, href, tab, act]) => `<div class="list-item"><span class="tl-dot ${ok ? 'ok' : ''}" style="width:28px;height:28px">${ic(ok ? 'check' : 'circle', 'sm')}</span><div class="grow"><div style="font-weight:500;${ok ? 'text-decoration:line-through;color:var(--muted-foreground)' : ''}">${t}</div><div class="small muted">${d}</div></div>${ok ? '' : `<button class="btn outline sm" data-a="${act || 'goTab'}" data-h="${href}" data-tab="${tab || ''}">Start</button>`}</div>`).join('')}</div></div>`;
}
A.goTab = el => { if (el.dataset.tab) S.ui.settingsTab = el.dataset.tab; go(el.dataset.h); };
A.reviewApproval = el => { S.ui.apSel = el.dataset.id; S.ui.apTab = 'pending'; go('approvals'); };

/* ---------- Send event ---------- */
A.sendEvent = (el) => {
  const contracts = inWs(S.d.contracts).filter(c => c.status === 'active');
  const known = [...new Set([...contracts.map(c => c.name), ...inWs(S.d.flows).filter(f => f.trigger.kind !== 'contract').map(f => f.trigger.name), 'guest.message.received'])];
  const sample = name => { const g = GUESTS[0]; const m = { 'guest.checkin.early_request': { reservationId: g[1], guestName: g[0], requestedTime: '12:30', reason: 'Arriving on an early train', conversationId: 'conv_console_1' }, 'guest.issue.report': { reservationId: g[1], unit: g[2], category: 'heating', description: 'Radiator in the lounge is cold', conversationId: 'conv_console_1' }, 'billing.refund.request': { reservationId: g[1], amount: 160, currency: 'GBP', reason: 'Left one night early', conversationId: 'conv_console_1' }, 'guest.message.received': { conversationId: 'conv_console_1', channel: 'Web chat', guestName: g[0], reservationId: g[1], unit: g[2], message: 'Hi, can we check in early at 12:30?' }, 'pms.booking.created': { reservationId: 'AA-25901', guestName: g[0], unit: g[2], arrival: fmtDate(Date.now() + 7 * 864e5), nights: 4, channel: 'Direct' } }; return m[name] || { example: true }; };
  const first0 = el && el.dataset && el.dataset.name || known[0] || 'custom.event';
  openDialog({ title: 'Send an event', desc: 'Publish an event through the gateway as you. It is validated, permission-checked and recorded on the ledger like any other.', wide: true,
    body: `<form id="se-f" data-submit="sendEventGo"><div class="grid g2"><div class="field"><label class="label" for="se-n">Event name</label><input class="input mono" id="se-n" list="se-list" value="${esc(first0)}" autocomplete="off"><datalist id="se-list">${known.map(n => `<option value="${esc(n)}">`).join('')}</datalist><div class="hint" id="se-hint"></div></div>
      <div class="field"><label class="label" for="se-src">Send as</label><select class="select" id="se-src"><option value="human">${esc(S.session.name)} (console)</option><option value="api">HTTP API key: Guest chat widget</option>${inWs(S.d.agents).map(a => `<option value="agent:${a.id}">Agent: ${esc(a.name)}</option>`).join('')}</select><div class="hint">Sending as an agent tests its contract permissions.</div></div></div>
      <div class="field"><div class="row between"><label class="label" for="se-p">Payload (JSON)</label><button type="button" class="btn ghost xs" id="se-sample">${ic('wand-sparkles', 'sm')} Insert sample</button></div><textarea class="textarea code" id="se-p" rows="10" spellcheck="false">${esc(JSON.stringify(sample(first0), null, 2))}</textarea><div class="err hidden" id="se-err"></div></div>
      <div class="field"><label class="label" for="se-idem">Idempotency key <span class="muted">(optional)</span></label><input class="input mono" id="se-idem" placeholder="e.g. AA-24811:early"></div></form>`,
    footer: `<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="se-f">${ic('send')} Send event</button>`,
    onMount: d => {
      const hint = () => { const n = $('#se-n').value.trim(); const c = contracts.find(x => x.name === n); const fl = inWs(S.d.flows).filter(f => f.status === 'active' && ((c && f.trigger.contract === c.id) || f.trigger.name === n)); $('#se-hint').innerHTML = c ? `Contract v${c.version}, ${c.risk} risk. Triggers ${fl.length ? fl.map(f => esc(f.name)).join(', ') : 'no flows'}.` : fl.length ? `Triggers ${fl.map(f => esc(f.name)).join(', ')}.` : 'No contract or flow listens to this event yet.'; };
      $('#se-n').addEventListener('input', hint); hint();
      $('#se-sample').onclick = () => { $('#se-p').value = JSON.stringify(sample($('#se-n').value.trim()), null, 2); };
    } });
};
A.sendEventGo = () => {
  const name = $('#se-n').value.trim(), raw = $('#se-p').value, src = $('#se-src').value, idem = $('#se-idem').value.trim(); const err = $('#se-err');
  if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(name)) { err.textContent = 'Event names are lower case, dot separated, e.g. guest.issue.report'; err.classList.remove('hidden'); return; }
  const j = tryJSON(raw); if (!j.ok) { err.textContent = 'Payload is not valid JSON: ' + j.err; err.classList.remove('hidden'); $('#se-p').setAttribute('aria-invalid', 'true'); return; }
  const source = src === 'human' ? { kind: 'human', id: 'u1', label: S.session.name } : src === 'api' ? { kind: 'api', label: 'API key cdt_live_8f2a' } : { kind: 'agent', id: src.split(':')[1] };
  const e = publish({ ws: S.ws, name, data: j.v, source, idem: idem || null, meta: { manual: true } });
  closeDialog();
  if (e.status === 'accepted') toast('Event accepted', `${e.id} triggered ${plural(e.runs.length, 'run')}.`, 'ok', { label: 'View', fn: () => { go('events'); setTimeout(() => A.openEvent({ dataset: { id: e.id } }), 120); } });
  else toast('Gateway blocked the event', e.reason, 'bad', { label: 'Details', fn: () => { go('events'); setTimeout(() => A.openEvent({ dataset: { id: e.id } }), 120); } });
};

/* ---------- Events ---------- */
const SRC_GROUPS = { all: 'All sources', agent: 'Agents', flow: 'Flows', inbound: 'Webhooks and channels', schedule: 'Schedules', people: 'People and API' };
function filteredEvents() {
  const q = (S.ui.evQ || '').toLowerCase(), src = S.ui.evSrc || 'all', st = S.ui.evSt || 'all', nm = S.ui.evName || '';
  let ev = wsEvents();
  if (S.ui.evFrozen) ev = ev.filter(e => e.ts <= S.ui.evFrozen);
  return ev.filter(e => (st === 'all' || e.status === st) && (!nm || e.name === nm) && (src === 'all' || (src === 'inbound' ? ['webhook', 'channel'].includes(e.source.kind) : src === 'people' ? ['human', 'api', 'mcp'].includes(e.source.kind) : e.source.kind === src)) && (!q || (e.id + ' ' + e.name + ' ' + e.correlationId + ' ' + JSON.stringify(e.data) + ' ' + (e.reason || '')).toLowerCase().includes(q))).reverse();
}
P.events = {
  title: 'Events',
  render() {
    const names = [...new Set(wsEvents().map(e => e.name))].sort();
    return `${pageHead('Events', 'Everything that reaches the bus, after the gateway’s schema, permission, hop and idempotency checks. Select an event for its payload, checks and full causation chain.', `<button class="btn outline" data-a="evFreeze" aria-pressed="${!!S.ui.evFrozen}">${ic(S.ui.evFrozen ? 'play' : 'pause')} ${S.ui.evFrozen ? 'Resume stream' : 'Pause stream'}</button><button class="btn" data-a="sendEvent">${ic('send')} Send event</button>`)}
    <div class="toolbar"><div class="input-icon grow" style="max-width:340px">${ic('search')}<input class="input" id="ev-q" placeholder="Search name, ID, correlation or payload" value="${esc(S.ui.evQ || '')}" data-in="evQ" aria-label="Search events"></div>
      <select class="select" style="width:auto" data-ch="evSrc" aria-label="Source">${Object.entries(SRC_GROUPS).map(([k, l]) => `<option value="${k}" ${(S.ui.evSrc || 'all') === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select class="select" style="width:auto;max-width:260px" data-ch="evName" aria-label="Event name"><option value="">All event names</option>${names.map(n => `<option ${S.ui.evName === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
      ${R('tabs')}${S.ui.evQ || S.ui.evName || (S.ui.evSrc && S.ui.evSrc !== 'all') || (S.ui.evSt && S.ui.evSt !== 'all') ? `<button class="btn ghost sm" data-a="evClear">${ic('x', 'sm')} Clear filters</button>` : ''}</div>
    ${R('banner')}${R('list')}`;
  },
  regions: {
    tabs() { const ev = wsEvents(); return tabsHtml('evSt', [['all', 'All', ev.length], ['accepted', 'Accepted', ev.filter(e => e.status === 'accepted').length], ['blocked', 'Blocked', ev.filter(e => e.status === 'blocked').length]], S.ui.evSt || 'all', 'tabs,list'); },
    banner() { if (!S.ui.evFrozen) return ''; const n = wsEvents().filter(e => e.ts > S.ui.evFrozen).length; return `<div class="alert info mb16">${ic('pause')}<div class="grow"><div class="alert-t">Stream paused at ${fmtTime(S.ui.evFrozen)}</div><p>${plural(n, 'new event')} arrived since. Events are still processed; only this view is frozen.</p></div><button class="btn outline sm" data-a="evFreeze">Show ${n}</button></div>`; },
    list() {
      const ev = filteredEvents(), lim = S.ui.evLim || 100, seen = S.ui.evSeen || 0;
      if (!wsEvents().length) return empty('zap', 'No events yet', 'Events arrive from agents, webhooks, schedules and the API. Send one to see the gateway at work.', `<button class="btn" data-a="sendEvent">${ic('send')} Send event</button>`);
      if (!ev.length) return empty('search', 'No matching events', 'Try a different search or clear the filters.', '<button class="btn outline" data-a="evClear">Clear filters</button>');
      const html = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Event</th><th>Source</th><th class="hide-sm">Correlation</th><th class="num hide-sm">Hop</th><th class="hide-sm">Triggered</th><th>Status</th></tr></thead><tbody>${ev.slice(0, lim).map(e => `<tr class="clickable${e.ts > seen && seen ? ' flash' : ''}${S.ui.sheetFor === e.id ? ' sel' : ''}" data-a="openEvent" data-id="${e.id}"><td class="mono xs nowrap">${fmtTime(e.ts)}</td><td><code>${esc(e.name)}</code>${e.test ? ' <span class="badge b-outline">test</span>' : ''}${e.meta.replayOf ? ' <span class="badge b-outline">replay</span>' : ''}</td><td>${sourceHtml(e.source)}</td><td class="hide-sm mono xs muted">${esc(e.correlationId)}</td><td class="num hide-sm">${e.hop}</td><td class="hide-sm small">${e.runs.length ? plural(e.runs.length, 'run') : S.d.agents.some(a => a.ws === e.ws && a.subscribes.includes(e.name)) ? '<span class="badge b-agent">' + ic('bot') + 'agent</span>' : '<span class="muted">–</span>'}</td><td>${badge(e.status)}</td></tr>`).join('')}</tbody></table></div>${ev.length > lim ? `<div class="row mt16" style="justify-content:center"><button class="btn outline" data-a="evMore">Load ${Math.min(100, ev.length - lim)} more of ${fmtNum(ev.length - lim)}</button></div>` : `<p class="xs muted mt8" style="text-align:center">${plural(ev.length, 'event')}</p>`}`;
      S.ui.evSeen = Date.now(); return html;
    }
  },
  live() { if (!S.ui.evFrozen) { region('list'); region('tabs'); } else region('banner'); }
};
A.evQ = el => { S.ui.evQ = el.value; S.ui.evLim = 100; region('list'); };
A.evSrc = el => { S.ui.evSrc = el.value; S.ui.evLim = 100; rerender(); };
A.evName = el => { S.ui.evName = el.value; S.ui.evLim = 100; rerender(); };
A.evClear = () => { S.ui.evQ = ''; S.ui.evSrc = 'all'; S.ui.evSt = 'all'; S.ui.evName = ''; rerender(); };
A.evMore = () => { S.ui.evLim = (S.ui.evLim || 100) + 100; region('list'); };
A.evFreeze = () => { S.ui.evFrozen = S.ui.evFrozen ? null : Date.now(); rerender(); };

A.openEvent = el => {
  const e = S.d.events.find(x => x.id === el.dataset.id); if (!e) { toast('Event not found', 'It may have aged out of the demo’s retention window.', 'bad'); return; }
  S.ui.sheetFor = e.id; S.ui.evTab = S.ui.evTab || 'overview';
  $$('.tbl tr.sel').forEach(r => r.classList.remove('sel')); el.closest && el.closest('tr') && el.closest('tr').classList.add('sel');
  openSheet({ title: `<code style="font-size:16px">${esc(e.name)}</code>`, sub: `${badge(e.status)} <span class="mono">${e.id}</span> · ${fmtDT(e.ts)}`,
    actions: `<button class="btn outline sm" data-a="replayEvent" data-id="${e.id}">${ic('rotate-ccw', 'sm')} Replay</button><button class="btn outline sm" data-a="copy" data-v="${e.id}" data-what="Event ID copied">${ic('copy', 'sm')} Copy ID</button><button class="btn outline sm" data-a="ledgerFor" data-v="${esc(e.correlationId)}">${ic('book-lock', 'sm')} Ledger</button>`,
    body: `<div id="ev-sheet">${eventSheetBody(e)}</div>` });
  S.ui.sheetFor = e.id;
};
function eventSheetBody(e) {
  const tab = S.ui.evTab || 'overview';
  let b = utabs('evTab', [['overview', 'Overview'], ['payload', 'Payload'], ['trace', 'Causation trace']], tab).replace(/data-a="setUi"/g, 'data-a="evTabSet"') + '<div class="mt16">';
  if (tab === 'overview') {
    const par = e.causationId && S.d.events.find(x => x.id === e.causationId);
    const turns = S.d.turns.filter(t => t.eventId === e.id);
    b += `${e.status === 'blocked' ? `<div class="alert bad mb16">${ic('shield-alert')}<div><div class="alert-t">Blocked by the gateway</div><p>${esc(e.reason)}</p></div></div>` : ''}
    <dl class="kv"><dt>Source</dt><dd>${sourceHtml(e.source)}</dd><dt>Contract</dt><dd>${e.contract ? `<a class="link" href="#contract-${e.contract}">${esc(e.name)} v${(S.d.contracts.find(c => c.id === e.contract) || {}).version}</a>` : '<span class="muted">None</span>'}</dd>
    <dt>Correlation</dt><dd><span class="mono xs copyable" data-a="copy" data-v="${esc(e.correlationId)}">${esc(e.correlationId)}</span></dd><dt>Caused by</dt><dd>${par ? `<button class="link mono xs" data-a="openEvent" data-id="${par.id}">${par.id}</button> <code>${esc(par.name)}</code>` : '<span class="muted">Origin of the chain</span>'}</dd>
    <dt>Hop</dt><dd>${e.hop} of ${S.d.policies[e.ws].maxHops}</dd><dt>Idempotency</dt><dd class="mono xs">${esc(e.idem || 'event id')}</dd></dl>
    <h3 class="mt24 mb8" style="font-size:14px">Gateway checks</h3><div class="tbl-wrap"><table class="tbl"><tbody>${e.checks.map(c => `<tr><td style="width:28px">${ic(c.ok ? 'circle-check' : 'circle-x', c.ok ? 'up' : 'down')}</td><td style="font-weight:500;width:110px">${esc(c.k)}</td><td class="small muted">${esc(c.d)}</td></tr>`).join('')}</tbody></table></div>
    <h3 class="mt24 mb8" style="font-size:14px">What it triggered</h3>${e.runs.length || turns.length ? `${e.runs.map(id => { const r = S.d.runs.find(x => x.id === id); return r ? `<div class="list-item"><span class="avatar sm">${ic('workflow', 'sm')}</span><div class="grow"><a class="link" href="#run-${r.id}">${esc(r.flowName)}</a><div class="xs muted mono">${r.id} · v${r.flowVersion}</div></div>${badge(r.status)}</div>` : ''; }).join('')}${turns.map(t => `<div class="list-item"><span class="avatar sm agent">${ic('bot', 'sm')}</span><div class="grow"><a class="link" href="#agent-${t.agentId}">${esc(agentName(t.agentId))}</a> <span class="small muted">${t.action === 'answered' ? 'answered from knowledge' : t.action === 'called_contract' ? 'called ' + esc(t.contract) : 'was blocked calling ' + esc(t.contract)}</span><div class="xs muted">“${esc(t.reply.slice(0, 120))}${t.reply.length > 120 ? '…' : ''}”</div></div></div>`).join('')}` : `<p class="small muted">${e.status === 'blocked' ? 'Nothing: blocked events never reach flows or agents.' : S.d.agents.some(a => a.ws === e.ws && a.subscribes.includes(e.name)) ? 'An agent turn is being prepared…' : 'No published flow or agent listens to this event.'}</p>`}`;
  } else if (tab === 'payload') b += `<div class="row between mb8"><span class="small muted">${fmtNum(JSON.stringify(e.data).length)} bytes</span><button class="btn ghost xs" data-a="copy" data-v="${esc(JSON.stringify(e.data, null, 2))}" data-what="Payload copied">${ic('copy', 'sm')} Copy</button></div><pre class="json">${jsonHtml(e.data)}</pre>`;
  else b += traceHtml(e.correlationId, e.id);
  return b + '</div>';
}
A.evTabSet = el => { S.ui.evTab = el.dataset.v; const e = S.d.events.find(x => x.id === S.ui.sheetFor); if (e) $('#ev-sheet').innerHTML = eventSheetBody(e); };
A.replayEvent = el => {
  const e = S.d.events.find(x => x.id === el.dataset.id); if (!e) return;
  confirmDialog({ title: 'Replay this event?', desc: `A copy of ${esc(e.name)} goes through the gateway again with a new ID and the same correlation. Idempotency is bypassed for replays; every check is re-run and recorded.`, confirm: 'Replay event', onConfirm: () => {
    const n = publish({ ws: e.ws, name: e.name, data: clone(e.data), source: e.source.kind === 'agent' ? e.source : { kind: 'human', id: 'u1', label: S.session.name + ' (replay)' }, correlationId: e.correlationId, causationId: e.causationId, hop: e.hop, meta: { replayOf: e.id, intent: e.meta.intent } });
    closeSheet(); toast(n.status === 'accepted' ? 'Replayed' : 'Replay blocked', n.status === 'accepted' ? `${n.id} triggered ${plural(n.runs.length, 'run')}.` : n.reason, n.status === 'accepted' ? 'ok' : 'bad', { label: 'Open', fn: () => A.openEvent({ dataset: { id: n.id } }) });
  } });
};
A.ledgerFor = el => { S.ui.lgQ = el.dataset.v; S.ui.lgTab = 'entries'; closeSheet(); go('ledger'); };

/* Causation trace: events → runs → emitted events, events → agent turns → contract calls */
function traceHtml(corr, hl) {
  const evs = S.d.events.filter(e => e.correlationId === corr);
  if (!evs.length) return '<p class="muted small">No events in this chain.</p>';
  const ids = new Set(evs.map(e => e.id));
  const roots = evs.filter(e => !e.causationId || !ids.has(e.causationId)).filter(e => !e.meta.fromRun && !e.meta.viaTurn);
  const seen = new Set();
  const evNode = (e, d) => {
    if (seen.has(e.id)) return ''; seen.add(e.id);
    let h = `<div class="tr-row" style="padding-left:${d * 22}px">${d ? `<span class="muted">${ic('corner-down-right', 'sm')}</span>` : ''}<span class="avatar sm" style="${e.status === 'blocked' ? 'background:var(--danger-bg);color:var(--danger)' : ''}">${ic(e.status === 'blocked' ? 'shield-alert' : 'zap', 'sm')}</span><button class="link mono xs" data-a="openEvent" data-id="${e.id}" style="${e.id === hl ? 'font-weight:700' : ''}">${esc(e.name)}</button><span class="xs muted nowrap">${fmtTime(e.ts)} · ${esc(actorOf(e.source).label)}</span>${e.status === 'blocked' ? badge('blocked') : ''}</div>`;
    for (const t of S.d.turns.filter(t => t.eventId === e.id)) {
      h += `<div class="tr-row" style="padding-left:${(d + 1) * 22}px"><span class="muted">${ic('corner-down-right', 'sm')}</span><span class="avatar sm agent">${ic('bot', 'sm')}</span><a class="link small" href="#agent-${t.agentId}">${esc(agentName(t.agentId))}</a><span class="xs muted">${t.action === 'answered' ? 'answered from knowledge' : t.action === 'called_contract' ? 'called a contract' : 'blocked by gateway'}</span></div>`;
      for (const c of evs.filter(x => x.meta.viaTurn === t.id)) h += evNode(c, d + 2);
    }
    for (const rid of e.runs) {
      const r = S.d.runs.find(x => x.id === rid); if (!r) continue;
      h += `<div class="tr-row" style="padding-left:${(d + 1) * 22}px"><span class="muted">${ic('corner-down-right', 'sm')}</span><span class="avatar sm">${ic('workflow', 'sm')}</span><a class="link small" href="#run-${r.id}">${esc(r.flowName)}</a>${badge(r.status)}</div>`;
      for (const c of evs.filter(x => x.meta.fromRun === r.id)) h += evNode(c, d + 2);
    }
    return h;
  };
  let out = roots.map(e => evNode(e, 0)).join('');
  evs.filter(e => !seen.has(e.id)).forEach(e => { out += evNode(e, 0); });
  return `<p class="small muted mb8">Every event, agent turn and run sharing correlation <span class="mono">${esc(corr)}</span>, nested by cause.</p><div class="tree">${out}</div>`;
}

/* ---------- Runs ---------- */
P.runs = {
  title: 'Runs',
  render() {
    const flows = inWs(S.d.flows);
    return `${pageHead('Runs', 'Durable executions. Each step is checkpointed, so a run survives restarts, waits for people or events, and resumes from where it stopped.', '')}
    <div class="toolbar">${R('tabs')}<select class="select" style="width:auto" data-ch="runFlow" aria-label="Flow"><option value="">All flows</option>${flows.map(f => `<option value="${f.id}" ${S.ui.runFlow === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>
    <div class="input-icon grow" style="max-width:300px">${ic('search')}<input class="input" placeholder="Run ID, correlation or guest" value="${esc(S.ui.runQ || '')}" data-in="runQ" aria-label="Search runs"></div>
    <label class="check small"><input type="checkbox" data-ch="runTest" ${S.ui.runTest ? 'checked' : ''}> Include test runs</label></div>${R('list')}`;
  },
  regions: {
    tabs() { const r = wsRuns().filter(x => S.ui.runTest || !x.test); const c = s => r.filter(x => s.includes(x.status)).length; return tabsHtml('runSt', [['all', 'All', r.length], ['running', 'Running', c(['running'])], ['waiting', 'Waiting', c(['waiting'])], ['completed', 'Completed', c(['completed'])], ['failed', 'Failed', c(['failed', 'rejected', 'cancelled'])]], S.ui.runSt || 'all', 'tabs,list'); },
    list() {
      const st = S.ui.runSt || 'all', q = (S.ui.runQ || '').toLowerCase();
      const runs = wsRuns().filter(r => (S.ui.runTest || !r.test) && (st === 'all' || (st === 'failed' ? ['failed', 'rejected', 'cancelled'].includes(r.status) : r.status === st)) && (!S.ui.runFlow || r.flowId === S.ui.runFlow) && (!q || (r.id + ' ' + r.correlationId + ' ' + JSON.stringify(r.trigger)).toLowerCase().includes(q))).reverse();
      if (!runs.length) return empty('play', wsRuns().length ? 'No runs match' : 'No runs yet', wsRuns().length ? 'Change the filters to see more runs.' : 'Publish a flow and send an event that triggers it.');
      const lim = S.ui.runLim || 60;
      return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Run</th><th>Flow</th><th>Status</th><th class="hide-sm">Current or last step</th><th class="num">Duration</th><th class="num hide-sm">Agent cost</th><th class="num hide-sm">Started</th></tr></thead><tbody>${runs.slice(0, lim).map(r => { const last = r.steps[r.steps.length - 1]; return `<tr class="clickable" data-a="go" data-h="run-${r.id}"><td class="mono xs">${r.id}${r.test ? ' <span class="badge b-outline">test</span>' : ''}</td><td><div class="trunc" style="font-weight:500;max-width:240px">${esc(r.flowName)}</div><div class="xs muted">v${r.flowVersion} · ${esc(r.trigger.guestName || r.trigger.clientId || r.eventName)}</div></td><td>${badge(r.status)}</td><td class="hide-sm small">${last ? esc(last.name) : '<span class="muted">Starting</span>'} <span class="muted">(${r.steps.length})</span></td><td class="num">${fmtDur((r.endedAt || Date.now()) - r.startedAt)}</td><td class="num hide-sm">${r.cost ? gbp4(r.cost) : '–'}</td><td class="num hide-sm muted">${fmtTime(r.startedAt)}</td></tr>`; }).join('')}</tbody></table></div>${runs.length > lim ? `<div class="row mt16" style="justify-content:center"><button class="btn outline" data-a="runMore">Load more (${fmtNum(runs.length - lim)} remaining)</button></div>` : ''}`;
    }
  },
  live() { region('tabs'); region('list'); }
};
A.runFlow = el => { S.ui.runFlow = el.value; rerender(); };
A.runQ = el => { S.ui.runQ = el.value; region('list'); };
A.runTest = el => { S.ui.runTest = el.checked; region('tabs'); region('list'); };
A.runMore = () => { S.ui.runLim = (S.ui.runLim || 60) + 60; region('list'); };

/* ---------- Run detail ---------- */
P.run = {
  title: r => 'Run ' + r.id,
  crumbs: r => [['runs', 'Runs'], [null, r.id]],
  render(r) {
    const run = S.d.runs.find(x => x.id === r.id);
    if (!run) return empty('play', 'Run not found', 'It may belong to another workspace or have aged out of the demo retention window.', '<a class="btn" href="#runs">Back to runs</a>');
    if (run.ws !== S.ws) { S.ws = run.ws; renderChrome(); }
    return `<div id="r-head">${P.run.regions.head(r)}</div><div class="grid" style="grid-template-columns:minmax(0,1fr) minmax(0,1.15fr);gap:16px" id="run-grid">
      <div class="card"><div class="card-h"><div><div class="card-t">Steps</div><div class="card-d">Checkpointed in order. Select a step for its input, output and reasoning.</div></div></div><div class="card-c">${R('timeline', r)}</div></div>
      <div class="card" style="align-self:start;position:sticky;top:0"><div class="card-c" id="r-step">${P.run.regions.step(r)}</div></div></div>
      <div class="grid g2 mt16"><div class="card"><div class="card-h"><div><div class="card-t">Causation trace</div><div class="card-d">Everything in this correlation chain</div></div></div><div class="card-c">${R('trace', r)}</div></div>
      <div class="card"><div class="card-h"><div><div class="card-t">Ledger entries</div><div class="card-d">Append-only records written by this run</div></div><button class="btn ghost sm" data-a="ledgerFor" data-v="${esc(run.correlationId)}">Open ledger</button></div><div class="card-c">${R('ledger', r)}</div></div></div>`;
  },
  regions: {
    head(r) {
      const run = S.d.runs.find(x => x.id === r.id); if (!run) return '';
      const flow = S.d.flows.find(f => f.id === run.flowId);
      const acts = [];
      if (isActive(run)) acts.push(`<button class="btn outline" data-a="cancelRun" data-id="${run.id}">${ic('ban')} Cancel run</button>`);
      if (run.status === 'failed') acts.push(`<button class="btn" data-a="retryRun" data-id="${run.id}">${ic('rotate-ccw')} Retry from failed step</button>`);
      if (!isActive(run) && flow) acts.push(`<button class="btn outline" data-a="replayRun" data-id="${run.id}">${ic('repeat')} Replay on v${flow.version}</button>`);
      const ap = run.status === 'waiting' && S.d.approvals.find(a => a.runId === run.id && a.status === 'pending');
      const agentSteps = run.steps.filter(s => s.agent);
      return `<div class="page-h"><div><div class="row wrap"><h1>${esc(run.flowName)}</h1>${badge(run.status)}<span class="badge b-outline">${ic('git-commit-horizontal')}v${run.flowVersion}</span>${run.test ? '<span class="badge b-outline">Test run</span>' : ''}${run.replayOf ? `<span class="badge b-outline">Replay of ${run.replayOf}</span>` : ''}${run.resumes ? `<span class="badge b-outline">Resumed ${run.resumes}×</span>` : ''}</div>
        <p class="row wrap gap12 small"><span class="mono">${run.id}</span><span>Started ${fmtDT(run.startedAt)}</span><span>Trigger <button class="link mono" data-a="openEvent" data-id="${run.eventId}">${esc(run.eventName)}</button></span><span>Correlation <span class="mono copyable" data-a="copy" data-v="${esc(run.correlationId)}">${esc(run.correlationId)}</span></span></p></div><div class="row wrap">${acts.join('')}${flow ? `<a class="btn ghost" href="#flow-${flow.id}">${ic('workflow')} Open flow</a>` : ''}</div></div>
      ${ap ? `<div class="alert warn mb16">${ic('user-check')}<div class="grow"><div class="alert-t">Waiting for a person: ${esc(ap.title)}</div><p>Paused for ${fmtAgo(ap.createdAt).replace(' ago', '')}. SLA ${esc(ap.sla)}. The run holds no compute while it waits.</p></div><button class="btn outline sm" data-a="reviewApproval" data-id="${ap.id}">Review now</button></div>` : ''}
      ${run.status === 'waiting' && run.waitFor ? `<div class="alert info mb16">${ic('hourglass')}<div><div class="alert-t">Awaiting ${esc(run.waitFor.event)}</div><p>Resumes when an event with correlation ${esc(run.waitFor.corr)} arrives. Times out in ${Math.max(0, Math.round((run.waitFor.until - Date.now()) / 1000))}s (compressed from ${esc((nodeOf(run, run.cursor) || { cfg: {} }).cfg.timeout || '30 min')} in this demo).</p></div></div>` : ''}
      ${run.status === 'failed' ? `<div class="alert bad mb16">${ic('circle-x')}<div><div class="alert-t">Run failed</div><p>${esc(run.error || '')}. Retrying resumes from the failed step; completed steps are memoised and not run again.</p></div></div>` : ''}
      <div class="grid g4 mb16">${[['Duration', fmtDur((run.endedAt || Date.now()) - run.startedAt), 'timer'], ['Steps', `${run.steps.filter(s => s.status === 'completed').length} completed of ${run.steps.length}`, 'list-checks'], ['Agent tokens', `${fmtNum(run.tokens)} in ${plural(agentSteps.length, 'call')}`, 'cpu'], ['Agent cost', gbp4(run.cost), 'pound-sterling']].map(([l, v, i]) => `<div class="card kpi"><div class="card-c" style="padding:14px 16px"><div class="lbl">${l}${ic(i)}</div><div class="v" style="font-size:20px">${v}</div></div></div>`).join('')}</div>`;
    },
    timeline(r) {
      const run = S.d.runs.find(x => x.id === r.id); if (!run) return '';
      const sel = S.ui.runStep && run.steps.some(s => s.id === S.ui.runStep) ? S.ui.runStep : (run.steps[run.steps.length - 1] || {}).id;
      const t0 = run.startedAt, span = Math.max(1, (run.endedAt || Date.now()) - t0);
      const cls = s => ({ completed: 'ok', running: 'run', retrying: 'wait', waiting: 'wait', failed: 'bad' }[s.status] || '');
      const icn = s => ({ completed: 'check', running: 'loader-circle', retrying: 'refresh-cw', waiting: 'hourglass', failed: 'x' }[s.status] || 'circle');
      const nextNode = isActive(run) && run.status === 'running' && (!run.steps.length || run.steps[run.steps.length - 1].status === 'completed') ? nodeOf(run, run.cursor) : null;
      return `<div class="timeline">${run.steps.map(s => `<button class="tl-step${s.id === sel ? ' sel' : ''}" data-a="runStepSel" data-id="${s.id}"><span class="tl-dot ${cls(s)}">${ic(icn(s), 'sm' + (s.status === 'running' || s.status === 'retrying' ? ' spin' : ''))}</span><span class="tl-card"><span class="row between"><span class="row gap4" style="overflow:hidden"><span class="ni ${'t-' + NT[s.type].cat}" style="width:20px;height:20px;border-radius:5px;display:inline-grid;place-items:center">${ic(NT[s.type].icon, 'sm')}</span><strong class="trunc" style="font-weight:500">${esc(s.name)}</strong></span><span class="xs muted nowrap">${s.endedAt ? fmtDur(s.endedAt - s.startedAt) : s.status}</span></span>
        <span class="row wrap gap4 mt8 xs muted">${esc(NT[s.type].label)}${s.attempts > 1 ? ` · <span class="badge b-warning">${s.attempts} attempts</span>` : ''}${s.memoised ? ' · <span class="badge b-secondary">memoised on resume</span>' : ''}${s.status === 'completed' ? ' · checkpointed' : ''}${s.agent ? ` · <span class="badge b-agent">${ic('bot')}${esc(agentName(s.agent.agentId))}</span>` : ''}${s.output && s.output.decision ? ` · <code>${esc(s.output.decision)}</code>` : ''}</span>
        <span class="gantt" aria-hidden="true"><i style="left:${(s.startedAt - t0) / span * 100}%;width:${Math.max(1, ((s.endedAt || Date.now()) - s.startedAt) / span * 100)}%"></i></span></span></button>`).join('')}
        ${nextNode ? `<div class="tl-step" style="cursor:default;opacity:.6"><span class="tl-dot">${ic('clock', 'sm')}</span><span class="tl-card"><span class="small">Next: ${esc(nextNode.name)}</span></span></div>` : ''}
        ${!isActive(run) ? `<div class="tl-step" style="cursor:default"><span class="tl-dot ${run.status === 'completed' ? 'ok' : 'bad'}">${ic(run.status === 'completed' ? 'flag' : 'ban', 'sm')}</span><span class="tl-card small">${run.status === 'completed' ? 'Run completed' : 'Run ' + run.status} at ${fmtTime(run.endedAt)}</span></div>` : ''}</div>`;
    },
    step(r) {
      const run = S.d.runs.find(x => x.id === r.id); if (!run || !run.steps.length) return '<p class="muted small">The first step is starting…</p>';
      const s = run.steps.find(x => x.id === S.ui.runStep) || run.steps[run.steps.length - 1];
      const tab = S.ui.stepTab && (S.ui.stepTab !== 'agent' || s.agent) ? S.ui.stepTab : (s.agent ? 'agent' : 'output');
      const tabs = [['agent', 'Agent reasoning'], ['input', 'Input'], ['output', 'Output'], ['logs', 'Logs']].filter(t => t[0] !== 'agent' || s.agent);
      let b = '';
      if (tab === 'agent') { const a = s.agent; b = `<dl class="kv"><dt>Agent</dt><dd><a class="link" href="#agent-${a.agentId}">${esc(agentName(a.agentId))}</a></dd><dt>Model</dt><dd>${esc(providerName(a.provider))} · <code>${esc(a.model)}</code> · temperature ${a.temperature}</dd><dt>Instruction</dt><dd>${esc(a.prompt)}</dd><dt>Decision</dt><dd>${s.output ? `<code>${esc(s.output.decision)}</code>` : '<span class="muted">Thinking…</span>'}</dd><dt>Reason</dt><dd>${s.output ? esc(s.output.reason) : ''}</dd>${s.output && s.output.text ? `<dt>Text</dt><dd>“${esc(s.output.text)}”</dd>` : ''}<dt>Usage</dt><dd>${fmtNum(a.tokensIn)} in · ${fmtNum(a.tokensOut)} out · ${gbp4(a.cost)}</dd></dl>
        <h3 class="mt16 mb8" style="font-size:13.5px">Knowledge retrieved</h3>${a.retrieved.map(c => `<div class="list-item" style="align-items:flex-start"><span class="badge b-secondary mono">${c.score}</span><div><div style="font-weight:500" class="small">${esc(c.title)}</div><div class="xs muted">${esc(c.text)}</div></div></div>`).join('')}`; }
      else if (tab === 'input') b = `<pre class="json">${jsonHtml(s.input)}</pre>`;
      else if (tab === 'output') b = s.output ? `<pre class="json">${jsonHtml(s.output)}</pre>` : `<p class="muted small">${s.status === 'waiting' ? 'Waiting. Output is recorded when the step resumes.' : 'No output yet.'}</p>`;
      else b = `<div class="mono xs" style="line-height:1.9">${s.logs.map(l => `<div style="${l.lvl === 'error' ? 'color:var(--destructive)' : ''}"><span class="muted">${fmtTime(l.t)}</span> ${esc(l.m)}</div>`).join('')}</div>`;
      return `<div class="row between mb8"><div><div class="xs muted">${esc(NT[s.type].label)} · <span class="mono">${s.id}</span></div><h3 style="font-size:16px">${esc(s.name)}</h3></div>${badge(s.status)}</div><div class="row wrap gap12 xs muted mb16"><span>Started ${fmtTime(s.startedAt)}</span><span>${s.endedAt ? 'Took ' + fmtDur(s.endedAt - s.startedAt) : 'In progress'}</span><span>Attempt ${s.attempts}</span></div>${utabs('stepTab', tabs, tab).replace(/data-a="setUi"/g, 'data-a="stepTabSet"')}<div class="mt16">${b}</div>`;
    },
    trace(r) { const run = S.d.runs.find(x => x.id === r.id); return run ? traceHtml(run.correlationId) : ''; },
    ledger(r) {
      const run = S.d.runs.find(x => x.id === r.id); if (!run) return '';
      const sids = new Set(run.steps.map(s => s.id)); const aps = new Set(S.d.approvals.filter(a => a.runId === run.id).map(a => a.id));
      const L = S.d.ledger.filter(e => e.subject.id === run.id || sids.has(e.subject.id) || aps.has(e.subject.id)).slice(-12).reverse();
      return L.length ? L.map(e => `<div class="list-item" style="align-items:flex-start"><span class="badge b-outline mono">#${e.seq}</span><div class="grow" style="overflow:hidden"><div class="small">${esc(e.summary)}</div><div class="hash trunc">${e.hash} ← ${e.prevHash}</div></div><span class="xs muted nowrap">${fmtTime(e.ts)}</span></div>`).join('') : '<p class="muted small">No entries yet.</p>';
    }
  },
  live(r) { const run = S.d.runs.find(x => x.id === r.id); if (!run) return; region('timeline'); $('#r-head') && ($('#r-head').innerHTML = P.run.regions.head(r)); const st = $('#r-step'); if (st && !st.contains(document.activeElement)) st.innerHTML = P.run.regions.step(r); region('trace'); region('ledger'); }
};
const providerName = id => (S.d.providers.find(p => p.id === id) || {}).name || id;
A.runStepSel = el => { S.ui.runStep = el.dataset.id; region('timeline'); $('#r-step').innerHTML = P.run.regions.step(S.route); };
A.stepTabSet = el => { S.ui.stepTab = el.dataset.v; $('#r-step').innerHTML = P.run.regions.step(S.route); };
A.cancelRun = el => { const run = S.d.runs.find(r => r.id === el.dataset.id); confirmDialog({ title: 'Cancel this run?', desc: 'The run stops at its current step. Completed steps are not rolled back, and any pending approval is withdrawn.', confirm: 'Cancel run', danger: true, onConfirm: () => {
  if (!isActive(run)) return; const ap = S.d.approvals.find(a => a.runId === run.id && a.status === 'pending'); if (ap) { ap.status = 'expired'; ap.decidedAt = Date.now(); ap.by = S.session.name; ap.comment = 'Run cancelled'; }
  const st = run.steps[run.steps.length - 1]; if (st && st.status !== 'completed') { st.status = 'failed'; st.endedAt = Date.now(); st.logs.push({ t: Date.now(), m: 'Cancelled by ' + S.session.name, lvl: 'error' }); }
  run.waitFor = null; finish(run, 'cancelled', 'Cancelled by ' + S.session.name); rerender(); toast('Run cancelled', run.id, 'ok'); } }); };
A.retryRun = el => { const run = S.d.runs.find(r => r.id === el.dataset.id); if (!run || run.status !== 'failed') return;
  const st = run.steps.find(s => s.status === 'failed'); if (!st) return;
  run.steps.forEach(s => { if (s.status === 'completed') s.memoised = true; });
  st.status = 'retrying'; st.forceOk = true; st.endedAt = null; st.logs.push({ t: Date.now(), m: `Manual retry by ${S.session.name}; earlier steps memoised` });
  run.cursor = st.nodeId; run.status = 'running'; run.nextAt = Date.now() + 300; run.endedAt = null; run.error = null; run.resumes++;
  ledger(run.ws, 'run.resumed', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'run', id: run.id }, `${run.flowName} resumed from ${st.name} by ${S.session.name}`, { step: st.id, memoised: run.steps.filter(s => s.memoised).length }, run.correlationId);
  SIM.dirty = true; rerender(); toast('Resuming from the failed step', `${plural(run.steps.filter(s => s.memoised).length, 'completed step')} memoised and skipped.`, 'ok'); };
A.replayRun = el => { const run = S.d.runs.find(r => r.id === el.dataset.id); const flow = S.d.flows.find(f => f.id === run.flowId); const evt = S.d.events.find(e => e.id === run.eventId);
  if (!flow || !evt) { toast('Cannot replay', 'The trigger event has aged out of retention.', 'bad'); return; }
  confirmDialog({ title: `Replay on v${flow.version}?`, desc: `Starts a new run of ${esc(flow.name)} with the same trigger payload, pinned to the current published version (v${flow.version}). Side effects such as messages and refunds will happen again.`, confirm: 'Start replay', onConfirm: () => { const n = startRun(flow, evt, { replayOf: run.id }); go('run-' + n.id); toast('Replay started', n.id, 'ok'); } }); };

/* ---------- Approvals ---------- */
P.approvals = {
  title: 'Approvals',
  render() {
    return `${pageHead('Approvals', 'Runs pause here when a step needs a person. Your decision is recorded on the ledger and the run resumes immediately.', '')}
    <div class="split"><div><div class="row between mb16">${R('tabs')}</div><div class="list-pane" id="r-aplist">${P.approvals.regions.aplist()}</div></div><div id="r-detail">${P.approvals.regions.detail()}</div></div>`;
  },
  regions: {
    tabs() { const all = inWs(S.d.approvals); return tabsHtml('apTab', [['pending', 'Pending', all.filter(a => a.status === 'pending').length], ['decided', 'Decided', all.filter(a => a.status !== 'pending').length]], S.ui.apTab || 'pending', 'tabs,aplist,detail'); },
    aplist() {
      const tab = S.ui.apTab || 'pending'; const list = inWs(S.d.approvals).filter(a => tab === 'pending' ? a.status === 'pending' : a.status !== 'pending').sort((a, b) => tab === 'pending' ? a.createdAt - b.createdAt : b.decidedAt - a.decidedAt).slice(0, 80);
      if (!list.length) return empty(tab === 'pending' ? 'circle-check' : 'inbox', tab === 'pending' ? 'All clear' : 'Nothing decided yet', tab === 'pending' ? 'No runs are waiting for a person.' : 'Decisions you and your team make appear here.');
      if (!S.ui.apSel || !list.some(a => a.id === S.ui.apSel)) S.ui.apSel = list[0].id;
      return list.map(a => `<button class="sel-card" aria-selected="${a.id === S.ui.apSel}" data-a="apSel" data-id="${a.id}"><div class="row between"><strong class="trunc" style="font-weight:500">${esc(a.title)}</strong>${a.status === 'pending' ? riskBadge(a.risk) : badge(a.status === 'expired' ? 'cancelled' : a.status, a.status === 'expired' ? 'Withdrawn' : undefined)}</div><div class="small muted trunc mt8">${[a.context.guestName || a.context.clientId, a.context.reservationId || a.context.city, a.flowName].filter(Boolean).map(esc).join(' · ')}</div><div class="xs muted mt8">${a.status === 'pending' ? `Waiting ${fmtAgo(a.createdAt).replace(' ago', '')} · SLA ${esc(a.sla)}` : `${esc(a.by)} · ${fmtAgo(a.decidedAt)}`}</div></button>`).join('');
    },
    detail() {
      const a = S.d.approvals.find(x => x.id === S.ui.apSel && x.ws === S.ws);
      if (!a) return `<div class="card"><div class="card-c">${empty('inbox', 'Select an approval', 'Choose an item on the left to see the context and the agent’s recommendation.')}</div></div>`;
      const run = S.d.runs.find(r => r.id === a.runId), node = run && run.snapshot.nodes.find(n => n.id === (run.steps.find(s => s.id === a.stepId) || {}).nodeId);
      const nextOf = port => { const e = run && node && run.snapshot.edges.find(x => x.from === node.id && x.port === port); const n = e && run.snapshot.nodes.find(x => x.id === e.to); return n ? n.name : (port === 'rejected' ? 'Run ends as rejected' : 'Run completes'); };
      const c = a.context; const ctxRows = [['Guest', c.guestName], ['Reservation', c.reservationId], ['Apartment', c.unit], ['Requested time', c.requestedTime], ['Amount', c.amount != null ? `${c.currency || 'GBP'} ${Number(c.amount).toFixed(2)}` : null], ['Client', c.clientId], ['City', c.city], ['Budget', c.budget ? '£' + fmtNum(c.budget) + ' per month' : null], ['Guest said', c.reason || c.description]].filter(x => x[1]);
      const overdue = a.status === 'pending' && Date.now() - a.createdAt > (/hour/.test(a.sla) ? parseInt(a.sla) * 3600e3 : parseInt(a.sla) * 60e3);
      return `<div class="card"><div class="card-h"><div><div class="row wrap">${riskBadge(a.risk)}${a.status !== 'pending' ? badge(a.status === 'expired' ? 'cancelled' : a.status, a.status === 'expired' ? 'Withdrawn' : undefined) : overdue ? '<span class="badge b-danger">Past SLA</span>' : ''}</div><h2 style="font-size:18px;margin-top:8px">${esc(a.title)}</h2><div class="card-d">${esc(a.step)} in <a class="link" href="#flow-${a.flowId}">${esc(a.flowName)}</a> · run <a class="link mono" href="#run-${a.runId}">${a.runId}</a></div></div></div>
      <div class="card-c">${a.recommendation ? `<div class="alert info mb16">${ic('bot')}<div><div class="alert-t">${esc(agentName(a.recommendation.agentId))} recommends <code>${esc(a.recommendation.decision)}</code></div><p>${esc(a.recommendation.reason)}</p></div></div>` : ''}
        <dl class="kv">${ctxRows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}<dt>Requested by</dt><dd>${a.requestedBy ? `${sourceHtml({ kind: 'agent', id: a.requestedBy })}` : 'System'}</dd><dt>Waiting since</dt><dd>${fmtDT(a.createdAt)} (SLA ${esc(a.sla)})</dd></dl>
        <div class="grid g2 mt16"><div class="alert">${ic('circle-check', 'up')}<div><div class="alert-t">If approved</div><p class="small muted">${esc(nextOf('approved'))}</p></div></div><div class="alert">${ic('circle-x', 'down')}<div><div class="alert-t">If rejected</div><p class="small muted">${esc(nextOf('rejected'))}</p></div></div></div>
        ${a.status === 'pending' ? `<div class="field mt16"><label class="label" for="ap-c">Comment <span class="muted">(recorded on the ledger)</span></label><textarea class="textarea" id="ap-c" rows="3" placeholder="Optional for approval, required to reject"></textarea><div class="err hidden" id="ap-err">Add a reason so the guest reply and audit trail explain the decision.</div></div>` : `<div class="sep"></div><dl class="kv"><dt>Decision</dt><dd>${badge(a.status === 'expired' ? 'cancelled' : a.status, a.status === 'expired' ? 'Withdrawn' : undefined)}</dd><dt>By</dt><dd>${esc(a.by)}</dd><dt>When</dt><dd>${fmtDT(a.decidedAt)}</dd><dt>Comment</dt><dd>${esc(a.comment || '–')}</dd></dl>`}
      </div>${a.status === 'pending' ? `<div class="card-f"><button class="btn outline" data-a="apDecide" data-v="rejected" data-id="${a.id}">${ic('x')} Reject</button><button class="btn" data-a="apDecide" data-v="approved" data-id="${a.id}">${ic('check')} Approve</button></div>` : ''}</div>`;
    }
  },
  live() { region('tabs'); const l = $('#r-aplist'); if (l) { const t = l.scrollTop; l.innerHTML = P.approvals.regions.aplist(); l.scrollTop = t; } const d = $('#r-detail'); if (d && !d.contains(document.activeElement)) d.innerHTML = P.approvals.regions.detail(); }
};
A.apSel = el => { S.ui.apSel = el.dataset.id; $('#r-aplist').innerHTML = P.approvals.regions.aplist(); $('#r-detail').innerHTML = P.approvals.regions.detail(); };
A.apDecide = el => {
  const c = ($('#ap-c') || {}).value || ''; const dec = el.dataset.v;
  if (dec === 'rejected' && !c.trim()) { $('#ap-err').classList.remove('hidden'); $('#ap-c').setAttribute('aria-invalid', 'true'); $('#ap-c').focus(); return; }
  const a = S.d.approvals.find(x => x.id === el.dataset.id);
  if (!decide(el.dataset.id, dec, c.trim(), S.session.name)) { toast('Already decided', 'Someone else decided this a moment ago.', 'bad'); rerender(); return; }
  toast(dec === 'approved' ? 'Approved' : 'Rejected', `${a.flowName} resumed. Decision recorded on the ledger.`, 'ok', { label: 'View run', fn: () => go('run-' + a.runId) });
  const next = inWs(S.d.approvals).filter(x => x.status === 'pending').sort((x, y) => x.createdAt - y.createdAt)[0]; S.ui.apSel = next ? next.id : null; rerender();
};
