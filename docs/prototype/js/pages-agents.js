/* Agents (with playground), contracts, knowledge */
'use strict';
const turns24 = id => S.d.turns.filter(t => t.agentId === id && t.ts > Date.now() - 864e5);
const connectedProviders = () => provs().filter(p => p.status === 'connected');

/* ---------- Agents ---------- */
P.agents = {
  title: 'Agents',
  render() {
    return `${pageHead('Agents', 'Vendor-agnostic agents that read knowledge, answer people, and trigger processes only through the contracts they are granted.', `<button class="btn" data-a="newAgent">${ic('plus')} New agent</button>`)}${R('grid')}`;
  },
  regions: {
    grid() {
      const ags = inWs(S.d.agents);
      if (!ags.length) return empty('bot', 'No agents yet', 'An agent has a purpose, a model from any connected provider, knowledge it can read and contracts it may call.', `<button class="btn" data-a="newAgent">${ic('plus')} Create an agent</button>`);
      return `<div class="grid g3">${ags.map(a => { const sp = agentSpend(a.id), pct = Math.min(100, sp / a.dailyBudget * 100); const t = turns24(a); let steps = 0; for (const r of S.d.runs) if (r.ws === a.ws && r.startedAt > Date.now() - 864e5) for (const s of r.steps) if (s.agent && s.agent.agentId === a.id) steps++;
        return `<a class="card" href="#agent-${a.id}" style="text-decoration:none;display:flex;flex-direction:column"><div class="card-h"><div class="row"><span class="avatar lg agent">${ic('bot')}</span><div><div class="card-t">${esc(a.name)}</div><div class="card-d">${esc(providerName(a.provider))} · <code>${esc(a.model)}</code></div></div></div>${badge(a.status)}</div>
        <div class="card-c grow"><p class="small muted" style="min-height:42px">${esc(a.purpose)}</p><div class="row wrap gap4 mt8">${a.subscribes.map(s => `<span class="chip">${ic('zap', 'sm')}${esc(s)}</span>`).join('')}${a.contracts.map(c => `<span class="chip">${ic('scroll-text', 'sm')}${esc((S.d.contracts.find(x => x.id === c) || {}).name || c)}</span>`).join('')}</div></div>
        <div class="card-f" style="justify-content:space-between"><span class="xs muted">${fmtNum(t.length)} turns · ${fmtNum(steps)} flow steps today</span><span class="row gap4 xs" style="width:130px"><span class="progress grow ${pct > 90 ? 'bad' : pct > 70 ? 'warn' : ''}" style="height:6px"><i style="width:${pct}%"></i></span>${gbp(sp)}</span></div></a>`; }).join('')}</div>`;
    }
  },
  live() { region('grid'); }
};
A.newAgent = () => {
  const cp = connectedProviders();
  openDialog({ title: 'New agent', desc: 'Pick any connected provider. You can switch models later without touching the flows that use this agent.', wide: true, body: `<form id="na-f" data-submit="newAgentGo"><div class="grid g2">
    <div class="field"><label class="label" for="na-n">Name</label><input class="input" id="na-n" placeholder="e.g. Housekeeping Coordinator" autofocus></div>
    <div class="field"><label class="label" for="na-m">Model</label><select class="select" id="na-m">${provs().map(p => `<optgroup label="${esc(p.name)}${p.status !== 'connected' ? ' (not connected)' : ''}">${p.models.map(m => `<option value="${p.id}|${esc(m)}" ${p.status !== 'connected' ? 'disabled' : ''}>${esc(m)}</option>`).join('')}</optgroup>`).join('')}</select>${cp.length ? '' : '<div class="err">Connect a model provider in Settings first.</div>'}</div></div>
    <div class="field"><label class="label" for="na-p">Purpose</label><textarea class="textarea" id="na-p" rows="2" placeholder="What this agent is for, in one or two sentences"></textarea></div>
    <div class="grid g2"><div class="field"><label class="label" for="na-s">Listens to <span class="muted">(optional)</span></label><input class="input mono" id="na-s" placeholder="guest.message.received"><div class="hint">Events that start a conversation turn for this agent.</div></div>
    <div class="field"><label class="label" for="na-b">Daily budget (£)</label><input class="input" type="number" min="1" id="na-b" value="10"></div></div>
    <fieldset style="border:0;padding:0;margin:0 0 8px"><legend class="label">Contracts it may call</legend>${inWs(S.d.contracts).map(c => `<label class="check small" style="display:flex;margin-bottom:6px"><input type="checkbox" class="na-c" value="${c.id}"> <code>${esc(c.name)}</code> ${riskBadge(c.risk)}</label>`).join('') || '<p class="small muted">No contracts in this workspace yet.</p>'}</fieldset>
    <div class="err hidden" id="na-err"></div></form>`, footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="na-f">Create agent</button>' });
};
A.newAgentGo = () => {
  const n = $('#na-n').value.trim(), mv = $('#na-m').value, err = $('#na-err');
  if (n.length < 3) { err.textContent = 'Name needs at least 3 characters.'; err.classList.remove('hidden'); return; }
  if (!mv) { err.textContent = 'Choose a model from a connected provider.'; err.classList.remove('hidden'); return; }
  const sub = $('#na-s').value.trim(); if (sub && !/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(sub)) { err.textContent = 'Listens to must be an event name like guest.message.received'; err.classList.remove('hidden'); return; }
  const [prov, model] = mv.split('|');
  const a = { id: uid('ag'), ws: S.ws, name: n, provider: prov, model, status: 'active', temp: .3, purpose: $('#na-p').value.trim() || 'No purpose written yet.', prompt: `You are ${n}. ${$('#na-p').value.trim()}`, subscribes: sub ? [sub] : [], contracts: $$('.na-c:checked').map(x => x.value), knowledge: [], dailyBudget: Math.max(1, +$('#na-b').value || 10), maxTokens: 2000, created: Date.now() };
  S.d.agents.push(a); ledger(S.ws, 'agent.created', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'agent', id: a.id }, `${a.name} created on ${a.model} by ${S.session.name}`, { model: a.model, contracts: a.contracts });
  closeDialog(); go('agent-' + a.id); toast('Agent created', 'Add knowledge and test it in the playground.', 'ok');
};
P.agent = {
  title: r => agentName(r.id),
  crumbs: r => [['agents', 'Agents'], [null, agentName(r.id)]],
  render(r) {
    const a = S.d.agents.find(x => x.id === r.id);
    if (!a) return empty('bot', 'Agent not found', 'It may have been deleted.', '<a class="btn" href="#agents">Back to agents</a>');
    if (a.ws !== S.ws) { S.ws = a.ws; renderChrome(); }
    const canChat = a.subscribes.includes('guest.message.received');
    const tab = S.ui.agTab && (S.ui.agTab !== 'playground' || canChat) ? S.ui.agTab : (canChat ? 'playground' : 'config');
    const sp = agentSpend(a.id);
    return `<div class="page-h"><div class="row gap12"><span class="avatar lg agent" style="width:48px;height:48px">${ic('bot', 'lg')}</span><div><div class="row wrap"><h1>${esc(a.name)}</h1>${badge(a.status)}</div><p>${esc(providerName(a.provider))} · <code>${esc(a.model)}</code> · ${gbp(sp)} of ${gbp(a.dailyBudget)} today</p></div></div>
      <div class="row wrap"><button class="btn outline" data-a="agToggle" data-id="${a.id}">${ic(a.status === 'active' ? 'pause' : 'play')} ${a.status === 'active' ? 'Pause' : 'Activate'}</button><button class="btn outline icon" data-a="agMenu" data-id="${a.id}" aria-label="More agent actions">${ic('ellipsis')}</button></div></div>
      ${a.status !== 'active' ? `<div class="alert warn mb16">${ic('pause')}<div><div class="alert-t">Paused</div><p>The agent ignores new events and flow steps that use it fail validation until it is activated.</p></div></div>` : ''}
      ${utabs('agTab', [canChat ? ['playground', 'Playground'] : null, ['config', 'Configuration'], ['access', 'Access and knowledge'], ['activity', 'Activity']].filter(Boolean), tab)}<div class="mt16">${agentTab(a, tab)}</div>`;
  },
  regions: { chat: r => chatLog(r.id), side: r => chatSide(r.id), act: r => agentActivity(S.d.agents.find(a => a.id === r.id)) },
  mount() { const l = $('#chat-log'); if (l) l.scrollTop = l.scrollHeight; },
  live(r) { if ((S.ui.agTab || 'playground') === 'activity') region('act'); const sd = $('#r-side'); if (sd) sd.innerHTML = chatSide(r.id); }
};
function agentTab(a, tab) {
  if (tab === 'playground') {
    S.ui.chats = S.ui.chats || {}; let conv = S.ui.chatConv && S.ui.chats[S.ui.chatConv] && S.ui.chats[S.ui.chatConv].agent === a.id ? S.ui.chatConv : null;
    if (!conv) { conv = 'conv_' + rint(70000, 79999); S.ui.chats[conv] = { agent: a.id, msgs: [], typing: false, guest: 0 }; S.ui.chatConv = conv; }
    const c = S.ui.chats[conv]; const gl = a.ws === 'ndk' ? DK_GUESTS : GUESTS;
    return `<div class="grid" style="grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)"><div><div class="chat"><div class="row between" style="padding:10px 14px;border-bottom:1px solid var(--border)"><div class="row gap4 small"><span class="avatar sm agent">${ic('bot', 'sm')}</span><strong style="font-weight:500">${esc(a.name)}</strong><span class="muted">· live on the real bus</span></div><button class="btn ghost sm" data-a="chatNew">${ic('plus', 'sm')} New conversation</button></div>
      <div class="chat-log" id="chat-log" aria-live="polite">${chatLog(a.id)}</div>
      <form class="chat-in" data-submit="chatSend"><input class="input" id="chat-i" placeholder="Message as ${esc(gl[c.guest][0])}…" autocomplete="off" aria-label="Message"><button class="btn" type="submit" aria-label="Send">${ic('send')}</button></form></div>
      <div class="row wrap gap4 mt8">${(a.ws === 'ndk' ? ['Radiatoren i stuen virker ikke.', 'Where is the nearest metro?'] : ['Can we check in early at 12:30?', 'The heating isn\'t working and it\'s freezing.', 'We left a night early because of a family emergency. Can we get a refund?', 'Can you extend our stay by two nights?', 'Where can I find the Wi-Fi password?']).map(s => `<button class="chip" style="cursor:pointer" data-a="chatSuggest" data-v="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>
      <div class="col gap16"><div class="card"><div class="card-c"><div class="field" style="margin:0"><label class="label" for="chat-g">Acting as guest</label><select class="select sm" id="chat-g" data-ch="chatGuest">${gl.map((g, i) => opt(i, c.guest, `${g[0]} · ${g[1]} · ${g[2]}`)).join('')}</select><div class="hint">Messages arrive as <code>guest.message.received</code> from the web chat channel. Approvals raised here wait for you in the inbox.</div></div></div></div>
      <div class="card"><div class="card-h"><div><div class="card-t">Behind the scenes</div><div class="card-d">Every event, agent turn and run for this conversation</div></div></div><div class="card-c">${R('side', { id: a.id })}</div></div></div></div>`;
  }
  if (tab === 'config') {
    const pr = provs();
    return `<form data-submit="agSave" data-id="${a.id}" class="grid g-main"><div class="card"><div class="card-h"><div><div class="card-t">Model and behaviour</div><div class="card-d">Changes apply to the next turn or step. Flows that use this agent do not need to change.</div></div></div><div class="card-c">
      <div class="grid g2"><div class="field"><label class="label" for="ag-n">Name</label><input class="input" id="ag-n" value="${esc(a.name)}"></div>
      <div class="field"><label class="label" for="ag-m">Model</label><select class="select" id="ag-m">${pr.map(p => `<optgroup label="${esc(p.name)}${p.status !== 'connected' ? ' (not connected)' : ''}">${p.models.map(m => `<option value="${p.id}|${esc(m)}" ${a.provider === p.id && a.model === m ? 'selected' : ''} ${p.status !== 'connected' ? 'disabled' : ''}>${esc(m)}</option>`).join('')}</optgroup>`).join('')}</select></div></div>
      <div class="field"><label class="label" for="ag-p">Purpose</label><input class="input" id="ag-p" value="${esc(a.purpose)}"></div>
      <div class="field"><label class="label" for="ag-s">System prompt</label><textarea class="textarea" id="ag-s" rows="7">${esc(a.prompt)}</textarea><div class="hint">Versioned. The prompt digest is written to the ledger with every decision.</div></div>
      <div class="grid g3"><div class="field"><label class="label" for="ag-t">Temperature <span class="muted" id="ag-tv">${a.temp}</span></label><input class="range" type="range" id="ag-t" min="0" max="1" step="0.1" value="${a.temp}" oninput="document.getElementById('ag-tv').textContent=this.value"></div>
      <div class="field"><label class="label" for="ag-mt">Max tokens per call</label><input class="input" type="number" id="ag-mt" min="256" max="32000" value="${a.maxTokens}"></div>
      <div class="field"><label class="label" for="ag-b">Daily budget (£)</label><input class="input" type="number" id="ag-b" min="1" value="${a.dailyBudget}"></div></div>
      <div class="err hidden" id="ag-err"></div></div><div class="card-f"><button class="btn outline" type="button" data-a="agReset">Reset</button><button class="btn" type="submit">Save changes</button></div></div>
      <div class="col gap16"><div class="card"><div class="card-h"><div class="card-t">Vendor-agnostic by design</div></div><div class="card-c small muted"><p>Agents talk to models through adapters. Contracts are exposed as tools in each provider’s native format, so switching from ${esc(providerName(a.provider))} to another provider changes nothing in your flows, contracts or ledger.</p><div class="row wrap gap4 mt16">${connectedProviders().map(p => `<span class="chip">${ic('plug-zap', 'sm')}${esc(p.name)}</span>`).join('')}</div></div></div>
      <div class="card"><div class="card-h"><div class="card-t">Usage today</div></div><div class="card-c"><div class="meter"><span class="small">Spend</span><span class="small">${gbp(agentSpend(a.id))} of ${gbp(a.dailyBudget)}</span><div class="progress"><i style="width:${Math.min(100, agentSpend(a.id) / a.dailyBudget * 100)}%"></i></div></div><p class="xs muted">At 100% the gateway blocks further contract calls from this agent until midnight, and the block is recorded on the ledger.</p></div></div></div></form>`;
  }
  if (tab === 'access') {
    const cs = inWs(S.d.contracts), ks = inWs(S.d.knowledge);
    return `<div class="grid g2"><div class="card"><div class="card-h"><div><div class="card-t">Contracts it may call</div><div class="card-d">The only way this agent can make anything happen. Exposed to the model as tools.</div></div></div><div class="card-c">${cs.length ? cs.map(c => `<label class="list-item" style="cursor:pointer"><input type="checkbox" class="switch ag-c" value="${c.id}" ${a.contracts.includes(c.id) ? 'checked' : ''}><span class="grow"><code>${esc(c.name)}</code> <span class="xs muted">v${c.version}</span><span class="xs muted" style="display:block">${esc(c.title)} · approval: ${esc(c.approval)}</span></span>${riskBadge(c.risk)}</label>`).join('') : '<p class="small muted">No contracts yet. <a class="link" href="#contracts">Create one</a>.</p>'}</div></div>
      <div class="col gap16"><div class="card"><div class="card-h"><div><div class="card-t">Knowledge it can read</div><div class="card-d">Retrieved chunks are recorded with every decision.</div></div></div><div class="card-c">${ks.length ? ks.map(k => `<label class="list-item" style="cursor:pointer"><input type="checkbox" class="switch ag-k" value="${k.id}" ${a.knowledge.includes(k.id) ? 'checked' : ''}><span class="grow">${esc(k.name)}<span class="xs muted" style="display:block">${k.kind === 'upload' ? 'Uploaded documents' : k.kind === 'plugin' ? 'Plugin: ' + esc(k.plugin) : 'Live retrieval tool: ' + esc(k.plugin)}${k.chunks ? ' · ' + fmtNum(k.chunks) + ' chunks' : ''}</span></span></label>`).join('') : '<p class="small muted">No knowledge sources.</p>'}</div></div>
      <div class="card"><div class="card-h"><div><div class="card-t">Listens to</div><div class="card-d">Events that start a turn for this agent</div></div></div><div class="card-c"><div class="row wrap gap4 mb8" id="ag-subs">${a.subscribes.map(s => `<span class="chip">${esc(s)}<button class="btn ghost icon xs" data-a="agUnsub" data-v="${esc(s)}" aria-label="Stop listening to ${esc(s)}">${ic('x', 'sm')}</button></span>`).join('') || '<span class="small muted">Only used inside flows.</span>'}</div><form class="row" data-submit="agSub"><input class="input sm mono" id="ag-sub" placeholder="event.name" aria-label="Event to listen to"><button class="btn outline sm" type="submit">Add</button></form></div></div></div></div>
      <div class="row mt16" style="justify-content:flex-end"><button class="btn" data-a="agSaveAccess" data-id="${a.id}">Save access</button></div>`;
  }
  return `<div id="r-act">${agentActivity(a)}</div>`;
}
function agentActivity(a) {
  if (!a) return '';
  const t = S.d.turns.filter(x => x.agentId === a.id).slice(-40).reverse();
  const steps = []; for (const r of S.d.runs) if (r.ws === a.ws) for (const s of r.steps) if (s.agent && s.agent.agentId === a.id) steps.push({ r, s });
  const st = steps.slice(-30).reverse();
  return `<div class="grid g2"><div class="card"><div class="card-h"><div><div class="card-t">Conversation turns</div><div class="card-d">${fmtNum(turns24(a).length)} in 24 hours</div></div></div><div class="card-c">${t.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Message</th><th>Outcome</th><th class="num">Cost</th></tr></thead><tbody>${t.map(x => `<tr class="clickable" data-a="openEvent" data-id="${x.eventId}"><td class="mono xs">${fmtTime(x.ts)}</td><td class="small"><span class="trunc" style="display:block;max-width:260px">${esc(x.message)}</span></td><td>${x.action === 'answered' ? '<span class="badge b-secondary">Answered</span>' : x.action === 'called_contract' ? `<span class="badge b-agent">${ic('zap')}${esc(x.contract)}</span>` : '<span class="badge b-danger">Blocked</span>'}</td><td class="num xs">${gbp4(x.cost)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="small muted">No conversation turns. This agent only works inside flows.</p>'}</div></div>
    <div class="card"><div class="card-h"><div><div class="card-t">Flow steps</div><div class="card-d">Decisions made inside durable runs</div></div></div><div class="card-c">${st.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Flow and step</th><th>Decision</th><th class="num">Cost</th></tr></thead><tbody>${st.map(({ r, s }) => `<tr class="clickable" data-a="go" data-h="run-${r.id}"><td class="mono xs">${fmtTime(s.startedAt)}</td><td class="small"><div class="trunc" style="max-width:220px">${esc(r.flowName)}</div><div class="xs muted">${esc(s.name)}</div></td><td>${s.output ? `<code>${esc(s.output.decision)}</code>` : badge(s.status)}</td><td class="num xs">${gbp4(s.agent.cost)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="small muted">Not used in any flow steps yet.</p>'}</div></div></div>`;
}
function chatLog(agentId) {
  const c = S.ui.chats && S.ui.chats[S.ui.chatConv]; if (!c) return '';
  const a = S.d.agents.find(x => x.id === agentId);
  if (!c.msgs.length && !c.typing) return `<div class="muted small" style="margin:auto;text-align:center;max-width:340px">${ic('message-square', 'xl')}<p class="mt8">Talk to ${esc(a ? a.name : 'the agent')} as a guest. Ask for an early check-in, report a fault or ask for a refund, and watch it trigger real processes.</p></div>`;
  return c.msgs.map(m => m.role === 'user' ? `<div class="msg user">${esc(m.text)}</div>` : m.role === 'bot' ? `<div class="msg bot">${esc(m.text)}${m.meta ? `<div class="xs muted mt8">${esc(m.meta)}</div>` : ''}</div>` : `<div class="msg tool row gap4" style="align-items:flex-start">${ic(m.icon || 'zap', 'sm muted')}<span class="grow">${esc(m.text)}${m.link ? ` <a class="link" href="#${m.link}">${esc(m.linkLabel || 'Open')}</a>` : ''}</span><span class="xs muted nowrap">${fmtTime(m.ts)}</span></div>`).join('') + (c.typing ? '<div class="msg bot typing" aria-label="Agent is thinking"><i></i><i></i><i></i></div>' : '');
}
function chatSide() {
  const c = S.ui.chats && S.ui.chats[S.ui.chatConv]; if (!c || !c.corr) return '<p class="small muted">Send a message to see the chain: the inbound event, the agent’s turn, any contract it calls, the flows that run, and the reply coming back.</p>';
  return traceHtml(c.corr);
}
SIM.chatHook = conv => { if (S.route.name === 'agent' && S.ui.chatConv === conv) { const l = $('#chat-log'); if (l) { l.innerHTML = chatLog(S.route.id); l.scrollTop = l.scrollHeight; } const sd = $('#r-side'); if (sd) sd.innerHTML = chatSide(); } };
A.chatSend = () => {
  const i = $('#chat-i'); const t = i.value.trim(); if (!t) return; i.value = '';
  const a = S.d.agents.find(x => x.id === S.route.id); const c = S.ui.chats[S.ui.chatConv]; const gl = a.ws === 'ndk' ? DK_GUESTS : GUESTS; const g = gl[c.guest];
  if (a.status !== 'active') { toast('Agent is paused', 'Activate it to test in the playground.', 'bad'); return; }
  c.msgs.push({ role: 'user', text: t, ts: Date.now() }); c.typing = true;
  const e = publish({ ws: a.ws, name: 'guest.message.received', data: { conversationId: S.ui.chatConv, channel: 'Web chat', guestName: g[0], reservationId: g[1], unit: g[2], message: t }, source: { kind: 'channel', label: 'Web chat (playground)' }, correlationId: c.corr || undefined, meta: { playground: true, conv: S.ui.chatConv } });
  c.corr = e.correlationId; SIM.convByCorr[e.correlationId] = S.ui.chatConv;
  if (e.status !== 'accepted') { c.typing = false; c.msgs.push({ role: 'tool', icon: 'shield-alert', text: 'Gateway blocked the message: ' + e.reason, ts: Date.now() }); }
  SIM.turnQ.forEach(q => { if (q.eventId === e.id && q.agentId !== a.id) q.at = Infinity; });
  SIM.chatHook(S.ui.chatConv); i.focus();
};
A.chatSuggest = el => { $('#chat-i').value = el.dataset.v; A.chatSend(); };
A.chatNew = () => { S.ui.chatConv = null; rerender(); };
A.chatGuest = el => { S.ui.chats[S.ui.chatConv].guest = +el.value; const gl = S.d.agents.find(x => x.id === S.route.id).ws === 'ndk' ? DK_GUESTS : GUESTS; $('#chat-i').placeholder = `Message as ${gl[+el.value][0]}…`; };
A.agToggle = el => { const a = S.d.agents.find(x => x.id === el.dataset.id); const to = a.status === 'active' ? 'paused' : 'active'; confirmDialog({ title: to === 'paused' ? `Pause ${a.name}?` : `Activate ${a.name}?`, desc: to === 'paused' ? 'It stops taking conversation turns, and flow steps that use it will fail and retry until it is active again.' : 'It resumes handling events and flow steps immediately.', confirm: to === 'paused' ? 'Pause agent' : 'Activate', onConfirm: () => { a.status = to; ledger(a.ws, 'agent.' + (to === 'paused' ? 'paused' : 'activated'), { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'agent', id: a.id }, `${a.name} ${to === 'paused' ? 'paused' : 'activated'} by ${S.session.name}`, {}); rerender(); toast(to === 'paused' ? 'Agent paused' : 'Agent active', a.name, 'ok'); } }); };
A.agMenu = el => { const a = S.d.agents.find(x => x.id === el.dataset.id); openMenu(el, [{ label: 'Duplicate', icon: 'copy', fn: () => { const n = { ...clone(a), id: uid('ag'), name: a.name + ' (copy)', created: Date.now() }; S.d.agents.push(n); go('agent-' + n.id); toast('Agent duplicated', '', 'ok'); } }, { label: 'View on ledger', icon: 'book-lock', fn: () => { S.ui.lgQ = a.name; S.ui.lgTab = 'entries'; go('ledger'); } }, { sep: true }, { label: 'Delete agent', icon: 'trash-2', danger: true, fn: () => { const used = S.d.flows.filter(f => f.nodes.some(n => n.type === 'agent' && n.cfg.agent === a.id)); confirmDialog({ title: `Delete ${a.name}?`, desc: used.length ? `<strong>Used in ${plural(used.length, 'flow')}:</strong> ${used.map(f => esc(f.name)).join(', ')}. Those steps will fail validation until you choose another agent.` : 'Past turns and ledger entries are kept for audit.', confirm: 'Delete agent', danger: true, onConfirm: () => { S.d.agents = S.d.agents.filter(x => x.id !== a.id); ledger(a.ws, 'agent.deleted', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'agent', id: a.id }, `${a.name} deleted by ${S.session.name}`, {}); go('agents'); toast('Agent deleted', a.name, 'ok'); } }); } }], { alignRight: true }); };
A.agReset = () => rerender();
A.agSave = f => {
  const a = S.d.agents.find(x => x.id === f.dataset.id); const err = $('#ag-err');
  const name = $('#ag-n').value.trim(), [prov, model] = $('#ag-m').value.split('|'), mt = +$('#ag-mt').value, b = +$('#ag-b').value;
  if (name.length < 3) { err.textContent = 'Name needs at least 3 characters.'; err.classList.remove('hidden'); return; }
  if (!(mt >= 256 && mt <= 32000)) { err.textContent = 'Max tokens must be between 256 and 32,000.'; err.classList.remove('hidden'); return; }
  if (!(b >= 1)) { err.textContent = 'Budget must be at least £1.'; err.classList.remove('hidden'); return; }
  const before = { model: a.model, temp: a.temp, budget: a.dailyBudget, promptHash: hash(a.prompt) };
  Object.assign(a, { name, provider: prov, model, purpose: $('#ag-p').value.trim(), prompt: $('#ag-s').value, temp: +$('#ag-t').value, maxTokens: mt, dailyBudget: b });
  ledger(a.ws, 'agent.updated', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'agent', id: a.id }, `${a.name} configuration updated by ${S.session.name}${before.model !== model ? ` (model ${before.model} → ${model})` : ''}`, { before, after: { model, temp: a.temp, budget: b, promptHash: hash(a.prompt) } });
  rerender(); toast('Agent saved', before.model !== model ? `Now running on ${model}. No flow changes needed.` : 'Changes apply to the next turn.', 'ok');
};
A.agSub = () => { const v = $('#ag-sub').value.trim(); if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(v)) { toast('Use an event name', 'For example guest.message.received', 'bad'); return; } const a = S.d.agents.find(x => x.id === S.route.id); S.ui.agSubs = S.ui.agSubs || [...a.subscribes]; if (!S.ui.agSubs.includes(v)) S.ui.agSubs.push(v); $('#ag-sub').value = ''; drawSubs(); };
A.agUnsub = el => { const a = S.d.agents.find(x => x.id === S.route.id); S.ui.agSubs = (S.ui.agSubs || [...a.subscribes]).filter(s => s !== el.dataset.v); drawSubs(); };
function drawSubs() { $('#ag-subs').innerHTML = S.ui.agSubs.map(s => `<span class="chip">${esc(s)}<button class="btn ghost icon xs" data-a="agUnsub" data-v="${esc(s)}" aria-label="Stop listening to ${esc(s)}">${ic('x', 'sm')}</button></span>`).join('') || '<span class="small muted">Only used inside flows.</span>'; }
A.agSaveAccess = el => {
  const a = S.d.agents.find(x => x.id === el.dataset.id); const cs = $$('.ag-c:checked').map(x => x.value), ks = $$('.ag-k:checked').map(x => x.value);
  const added = cs.filter(c => !a.contracts.includes(c)), removed = a.contracts.filter(c => !cs.includes(c));
  const save = () => { a.contracts = cs; a.knowledge = ks; if (S.ui.agSubs) a.subscribes = S.ui.agSubs; S.ui.agSubs = null;
    S.d.contracts.forEach(c => { if (c.ws !== a.ws) return; const has = c.agents.includes(a.id); if (cs.includes(c.id) && !has) c.agents.push(a.id); if (!cs.includes(c.id) && has) c.agents = c.agents.filter(x => x !== a.id); });
    ledger(a.ws, 'agent.permissions', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'agent', id: a.id }, `${a.name} access changed by ${S.session.name}: ${added.length ? 'granted ' + added.map(id => S.d.contracts.find(c => c.id === id).name).join(', ') : ''}${added.length && removed.length ? '; ' : ''}${removed.length ? 'revoked ' + removed.map(id => S.d.contracts.find(c => c.id === id).name).join(', ') : ''}${!added.length && !removed.length ? 'knowledge or subscriptions' : ''}`, { contracts: cs, knowledge: ks, subscribes: a.subscribes });
    rerender(); toast('Access saved', 'Recorded on the ledger.', 'ok'); };
  const high = added.map(id => S.d.contracts.find(c => c.id === id)).filter(c => c.risk === 'high');
  if (high.length) confirmDialog({ title: 'Grant a high-risk contract?', desc: `${high.map(c => `<code>${esc(c.name)}</code>`).join(', ')} can move money or change bookings. Make sure its flow has a human approval step before any side effect.`, confirm: 'Grant access', danger: true, onConfirm: save }); else save();
};

/* ---------- Contracts ---------- */
P.contracts = {
  title: 'Contracts',
  render() {
    return `${pageHead('Contracts', 'Typed, versioned processes that agents and systems are allowed to trigger. An agent can only cause side effects through a contract it has been granted.', `<button class="btn" data-a="newContract">${ic('plus')} New contract</button>`)}${R('list')}`;
  },
  regions: {
    list() {
      const cs = inWs(S.d.contracts);
      if (!cs.length) return empty('scroll-text', 'No contracts yet', 'Define a contract to let agents and API clients trigger a process safely: name, input schema, risk tier and who may call it.', `<button class="btn" data-a="newContract">${ic('plus')} Create a contract</button>`);
      return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Contract</th><th>Risk</th><th class="hide-sm">Callable by</th><th class="hide-sm">Flow</th><th class="num">Calls 24h</th><th class="num hide-sm">Blocked</th><th>Status</th></tr></thead><tbody>${cs.map(c => { const ev = S.d.events.filter(e => e.contract === c.id && e.ts > Date.now() - 864e5); const f = S.d.flows.find(x => x.id === c.flow || x.trigger.contract === c.id); const bl = S.d.events.filter(e => e.ws === c.ws && e.name === c.name && e.status === 'blocked' && e.ts > Date.now() - 864e5).length;
        return `<tr class="clickable" data-a="go" data-h="contract-${c.id}"><td><code>${esc(c.name)}</code> <span class="xs muted">v${c.version}</span><div class="xs muted">${esc(c.title)}</div></td><td>${riskBadge(c.risk)}</td><td class="hide-sm">${c.agents.length ? `<span class="row gap4 wrap">${c.agents.map(id => `<span class="badge b-agent">${ic('bot')}${esc(agentName(id))}</span>`).join('')}</span>` : '<span class="small muted">People and API only</span>'}</td><td class="hide-sm small">${f ? esc(f.name) : '<span class="muted">None</span>'}</td><td class="num">${fmtNum(ev.length)}</td><td class="num hide-sm">${bl ? `<span class="down">${bl}</span>` : '0'}</td><td>${badge(c.status === 'deprecated' ? 'paused' : 'active', c.status === 'deprecated' ? 'Deprecated' : 'Active')}</td></tr>`; }).join('')}</tbody></table></div>`;
    }
  },
  live() { region('list'); }
};
function jsonSchema(c) { const props = {}, req = []; c.fields.forEach(([k, t, r, d]) => { props[k] = t === 'enum' ? { type: 'string', enum: d.split('|').map(s => s.trim()) } : { type: t, description: d }; if (r) req.push(k); }); return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: c.name, type: 'object', properties: props, required: req, additionalProperties: false }; }
const toolName = n => n.replace(/\./g, '_');
P.contract = {
  title: r => (S.d.contracts.find(c => c.id === r.id) || {}).name || 'Contract',
  crumbs: r => [['contracts', 'Contracts'], [null, (S.d.contracts.find(c => c.id === r.id) || {}).name || r.id]],
  render(r) {
    const c = S.d.contracts.find(x => x.id === r.id);
    if (!c) return empty('scroll-text', 'Contract not found', 'It may have been removed.', '<a class="btn" href="#contracts">Back to contracts</a>');
    if (c.ws !== S.ws) { S.ws = c.ws; renderChrome(); }
    const tab = S.ui.ctTab || 'schema'; const f = S.d.flows.find(x => x.trigger.contract === c.id);
    let body = '';
    if (tab === 'schema') body = `<div class="grid g2"><div class="card"><div class="card-h"><div><div class="card-t">Input fields</div><div class="card-d">Validated by the gateway before anything runs</div></div></div><div class="card-c"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Field</th><th>Type</th><th>Required</th><th>Description</th></tr></thead><tbody>${c.fields.map(([k, t, rq, d]) => `<tr><td class="mono small">${esc(k)}</td><td><span class="badge b-outline">${esc(t)}</span></td><td>${rq ? ic('check', 'up') : '<span class="muted">–</span>'}</td><td class="small muted">${esc(d)}</td></tr>`).join('')}</tbody></table></div></div></div><div class="card"><div class="card-h"><div class="card-t">JSON Schema</div><button class="btn ghost xs" data-a="copy" data-v="${esc(JSON.stringify(jsonSchema(c), null, 2))}" data-what="Schema copied">${ic('copy', 'sm')} Copy</button></div><div class="card-c"><pre class="json">${jsonHtml(jsonSchema(c))}</pre></div></div></div>`;
    if (tab === 'access') body = `<div class="grid g2"><div class="card"><div class="card-h"><div><div class="card-t">Agents granted this contract</div><div class="card-d">Every other agent is refused at the gateway, and the refusal is recorded.</div></div></div><div class="card-c">${S.d.agents.filter(a => a.ws === c.ws).map(a => `<label class="list-item" style="cursor:pointer"><input type="checkbox" class="switch" data-ch="ctGrant" data-ag="${a.id}" ${c.agents.includes(a.id) ? 'checked' : ''}><span class="avatar sm agent">${ic('bot', 'sm')}</span><span class="grow">${esc(a.name)}<span class="xs muted" style="display:block">${esc(a.model)}</span></span></label>`).join('')}</div></div>
      <div class="card"><div class="card-h"><div class="card-t">Risk and approval</div></div><div class="card-c"><dl class="kv"><dt>Risk tier</dt><dd>${riskBadge(c.risk)}</dd><dt>Approval</dt><dd>${esc(c.approval)}</dd><dt>Workspace rule</dt><dd>Flows for ${esc(S.d.policies[c.ws].approvalTier)}-risk contracts must include a human approval step (<a class="link" href="#guardrails">guardrails</a>).</dd><dt>Runs</dt><dd>${f ? `<a class="link" href="#flow-${f.id}">${esc(f.name)}</a> v${f.version}` : 'No flow yet. Calls are recorded but nothing runs.'}</dd></dl></div></div></div>`;
    if (tab === 'expose') { const tool = { name: toolName(c.name), description: `${c.title}. ${c.desc}`, inputSchema: jsonSchema(c) };
      body = `<div class="grid g2"><div class="card"><div class="card-h"><div><div class="card-t">MCP tool</div><div class="card-d">Listed by the workspace MCP server for any MCP client</div></div><button class="btn ghost xs" data-a="copy" data-v="${esc(JSON.stringify(tool, null, 2))}" data-what="Tool definition copied">${ic('copy', 'sm')} Copy</button></div><div class="card-c"><pre class="json">${jsonHtml(tool)}</pre></div></div>
      <div class="col gap16"><div class="card"><div class="card-h"><div><div class="card-t">HTTP API</div><div class="card-d">Same contract, same gateway, same ledger</div></div></div><div class="card-c"><pre class="json">${esc(`curl https://api.weirlabs.ai/v1/contracts/${c.name} \\
  -H "Authorization: Bearer $WEIR_KEY" \\
  -H "Idempotency-Key: ${c.fields[0][0]}-123" \\
  -d '${JSON.stringify(Object.fromEntries(c.fields.filter(x => x[2]).map(([k, t]) => [k, t === 'number' ? 100 : '…'])))}'`)}</pre></div></div>
      <div class="card"><div class="card-h"><div><div class="card-t">Native function calling</div><div class="card-d">How adapters present it to each provider</div></div></div><div class="card-c small"><div class="list-item"><span class="badge b-outline">Anthropic</span><span class="mono xs">tools[].input_schema</span></div><div class="list-item"><span class="badge b-outline">OpenAI</span><span class="mono xs">tools[].function.parameters</span></div><div class="list-item"><span class="badge b-outline">Google</span><span class="mono xs">functionDeclarations[].parameters</span></div><p class="xs muted mt8">Generated from the one schema above, so the contract never drifts between vendors.</p></div></div></div></div>`; }
    if (tab === 'versions') body = `<div class="card"><div class="card-c">${c.versions.map(([v, at, by, note], i) => `<div class="list-item"><span class="badge ${i ? 'b-outline' : 'b-success'}">v${v}</span><div class="grow"><div style="font-weight:500">${esc(note)}</div><div class="xs muted">${esc(by)} · ${fmtDT(at)}</div></div>${i ? '' : '<span class="badge b-secondary">Current</span>'}</div>`).join('')}</div></div>`;
    if (tab === 'calls') { const ev = S.d.events.filter(e => e.ws === c.ws && e.name === c.name).slice(-50).reverse();
      body = ev.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Caller</th><th>Key fields</th><th>Status</th></tr></thead><tbody>${ev.map(e => `<tr class="clickable" data-a="openEvent" data-id="${e.id}"><td class="mono xs">${fmtTime(e.ts)}</td><td>${sourceHtml(e.source)}</td><td class="small mono">${esc(Object.entries(e.data || {}).slice(0, 2).map(([k, v]) => `${k}=${v}`).join(' '))}</td><td>${badge(e.status)}${e.reason ? `<div class="xs muted">${esc(e.reason)}</div>` : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('zap', 'No calls yet', 'Calls from agents, the API and MCP clients appear here.'); }
    return `<div class="page-h"><div><div class="row wrap"><h1 class="mono" style="font-size:22px">${esc(c.name)}</h1><span class="badge b-outline">v${c.version}</span>${riskBadge(c.risk)}${c.status === 'deprecated' ? '<span class="badge b-secondary">Deprecated</span>' : ''}</div><p>${esc(c.title)}. ${esc(c.desc)}</p></div><div class="row wrap"><button class="btn outline" data-a="sendEvent" data-name="${esc(c.name)}">${ic('send')} Call contract</button><button class="btn outline" data-a="editContract" data-id="${c.id}">${ic('pencil')} New version</button><button class="btn outline icon" data-a="ctMenu" data-id="${c.id}" aria-label="More contract actions">${ic('ellipsis')}</button></div></div>
      ${utabs('ctTab', [['schema', 'Schema'], ['access', 'Access'], ['expose', 'MCP and API'], ['versions', 'Versions'], ['calls', 'Recent calls']], tab)}<div class="mt16">${body}</div>`;
  }
};
A.ctGrant = el => { const c = S.d.contracts.find(x => x.id === S.route.id), a = S.d.agents.find(x => x.id === el.dataset.ag); const on = el.checked;
  const doIt = () => { if (on) { if (!c.agents.includes(a.id)) c.agents.push(a.id); if (!a.contracts.includes(c.id)) a.contracts.push(c.id); } else { c.agents = c.agents.filter(x => x !== a.id); a.contracts = a.contracts.filter(x => x !== c.id); }
    ledger(c.ws, 'contract.access', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'contract', id: c.id }, `${S.session.name} ${on ? 'granted' : 'revoked'} ${c.name} ${on ? 'to' : 'from'} ${a.name}`, { agent: a.id, granted: on }); toast(on ? 'Access granted' : 'Access revoked', `${a.name} · ${c.name}`, 'ok'); };
  if (on && c.risk === 'high') confirmDialog({ title: 'Grant a high-risk contract?', desc: `${esc(a.name)} will be able to call <code>${esc(c.name)}</code>. Its flow must keep a human approval step.`, confirm: 'Grant', danger: true, onConfirm: doIt, }); else doIt();
  if (on && c.risk === 'high') setTimeout(() => { if (!c.agents.includes(a.id)) el.checked = false; }, 0); };
A.ctMenu = el => { const c = S.d.contracts.find(x => x.id === el.dataset.id); openMenu(el, [{ label: 'Copy JSON Schema', icon: 'copy', fn: () => copy(JSON.stringify(jsonSchema(c), null, 2), 'Schema copied') }, { label: c.status === 'deprecated' ? 'Reactivate' : 'Deprecate', icon: c.status === 'deprecated' ? 'play' : 'ban', fn: () => confirmDialog({ title: c.status === 'deprecated' ? 'Reactivate contract?' : 'Deprecate contract?', desc: c.status === 'deprecated' ? 'Agents granted it can call it again.' : 'The gateway refuses new calls and agents are told the tool is gone. Existing runs finish.', confirm: c.status === 'deprecated' ? 'Reactivate' : 'Deprecate', danger: c.status !== 'deprecated', onConfirm: () => { c.status = c.status === 'deprecated' ? 'active' : 'deprecated'; ledger(c.ws, 'contract.' + (c.status === 'active' ? 'reactivated' : 'deprecated'), { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'contract', id: c.id }, `${c.name} ${c.status === 'active' ? 'reactivated' : 'deprecated'} by ${S.session.name}`, {}); rerender(); toast('Contract ' + (c.status === 'active' ? 'reactivated' : 'deprecated'), c.name, 'ok'); } }) }], { alignRight: true }); };
function contractForm(c) {
  const fields = c ? clone(c.fields) : [['reservationId', 'string', true, 'Reservation reference']]; S.ui.cfFields = fields;
  return `<form id="cf-f" data-submit="contractGo" data-id="${c ? c.id : ''}"><div class="grid g2"><div class="field"><label class="label" for="cf-n">Name</label><input class="input mono" id="cf-n" value="${esc(c ? c.name : '')}" ${c ? 'readonly' : ''} placeholder="domain.noun.verb"><div class="hint">${c ? 'Names are permanent; publish a new version to change the schema.' : 'Lower case, dot separated'}</div></div><div class="field"><label class="label" for="cf-t">Title</label><input class="input" id="cf-t" value="${esc(c ? c.title : '')}" placeholder="Request late check-out"></div></div>
    <div class="field"><label class="label" for="cf-d">Description <span class="muted">(shown to agents as the tool description)</span></label><textarea class="textarea" id="cf-d" rows="2">${esc(c ? c.desc : '')}</textarea></div>
    <div class="grid g2"><div class="field"><label class="label" for="cf-r">Risk tier</label><select class="select" id="cf-r">${['low', 'medium', 'high'].map(r => opt(r, c ? c.risk : 'medium', r[0].toUpperCase() + r.slice(1))).join('')}</select></div><div class="field"><label class="label" for="cf-a">Approval policy</label><input class="input" id="cf-a" value="${esc(c ? c.approval : 'None')}"></div></div>
    <div class="row between mb8"><span class="label" style="margin:0">Fields</span><button type="button" class="btn outline xs" data-a="cfAdd">${ic('plus', 'sm')} Add field</button></div><div id="cf-fields">${cfFieldsHtml()}</div>
    ${c ? `<div class="field mt16"><label class="label" for="cf-note">Change note</label><input class="input" id="cf-note" placeholder="What changed in this version"></div>` : ''}<div class="err hidden" id="cf-err"></div></form>`;
}
function cfFieldsHtml() { return S.ui.cfFields.map(([k, t, r, d], i) => `<div class="row mb8 wrap" style="gap:6px"><input class="input sm mono" style="width:150px" value="${esc(k)}" data-in="cfF" data-i="${i}" data-j="0" aria-label="Field name"><select class="select sm" style="width:110px" data-ch="cfF" data-i="${i}" data-j="1" aria-label="Type">${['string', 'number', 'enum', 'boolean'].map(x => opt(x, t)).join('')}</select><label class="check xs"><input type="checkbox" data-ch="cfF" data-i="${i}" data-j="2" ${r ? 'checked' : ''}> Required</label><input class="input sm grow" value="${esc(d)}" data-in="cfF" data-i="${i}" data-j="3" placeholder="${t === 'enum' ? 'a | b | c' : 'Description'}" aria-label="Description"><button type="button" class="btn ghost icon xs" data-a="cfDel" data-i="${i}" aria-label="Remove field">${ic('trash-2', 'sm')}</button></div>`).join(''); }
A.cfAdd = () => { S.ui.cfFields.push(['', 'string', false, '']); $('#cf-fields').innerHTML = cfFieldsHtml(); $$('#cf-fields input.mono').pop().focus(); };
A.cfDel = el => { S.ui.cfFields.splice(+el.dataset.i, 1); $('#cf-fields').innerHTML = cfFieldsHtml(); };
A.cfF = el => { const f = S.ui.cfFields[+el.dataset.i]; const j = +el.dataset.j; f[j] = j === 2 ? el.checked : el.value; if (j === 1) $('#cf-fields').innerHTML = cfFieldsHtml(); };
A.newContract = () => openDialog({ title: 'New contract', desc: 'A contract is the only way an agent can make something happen. Keep it narrow and typed.', wide: true, body: contractForm(null), footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="cf-f">Create contract</button>' });
A.editContract = el => { const c = S.d.contracts.find(x => x.id === el.dataset.id); openDialog({ title: `New version of ${c.name}`, desc: `Publishes v${c.version + 1}. Callers using fields you remove will be refused by the gateway.`, wide: true, body: contractForm(c), footer: `<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="cf-f">Publish v${c.version + 1}</button>` }); };
A.contractGo = f => {
  const id = f.dataset.id, c = id && S.d.contracts.find(x => x.id === id), err = $('#cf-err');
  const name = $('#cf-n').value.trim(), title = $('#cf-t').value.trim(); const fields = S.ui.cfFields.filter(x => x[0].trim());
  const fail = m => { err.textContent = m; err.classList.remove('hidden'); };
  if (!c && !/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(name)) return fail('Name must be lower case and dot separated, e.g. guest.checkout.late_request');
  if (!c && S.d.contracts.some(x => x.ws === S.ws && x.name === name)) return fail('A contract with this name already exists in the workspace.');
  if (title.length < 3) return fail('Add a title.'); if (!fields.length) return fail('Add at least one field.');
  if (new Set(fields.map(x => x[0])).size !== fields.length) return fail('Field names must be unique.');
  if (fields.some(x => x[1] === 'enum' && !x[3].includes('|'))) return fail('Enum fields need options in the description, like a | b | c');
  if (c && !$('#cf-note').value.trim()) return fail('Add a change note.');
  const data = { title, desc: $('#cf-d').value.trim(), risk: $('#cf-r').value, approval: $('#cf-a').value.trim() || 'None', fields };
  if (c) { Object.assign(c, data); c.version++; c.versions.unshift([c.version, Date.now(), S.session.name, $('#cf-note').value.trim()]); ledger(c.ws, 'contract.published', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'contract', id: c.id }, `${c.name} v${c.version} published by ${S.session.name}`, { schemaHash: hash(JSON.stringify(fields)) }); closeDialog(); rerender(); toast(`v${c.version} published`, c.name, 'ok'); return; }
  const n = { id: uid('c'), ws: S.ws, name, ...data, version: 1, status: 'active', flow: null, agents: [], versions: [[1, Date.now(), S.session.name, 'First version']] };
  S.d.contracts.push(n); ledger(S.ws, 'contract.published', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'contract', id: n.id }, `${n.name} v1 created by ${S.session.name}`, { schemaHash: hash(JSON.stringify(fields)) });
  closeDialog(); go('contract-' + n.id); toast('Contract created', 'Grant it to an agent and build the flow it triggers.', 'ok', { label: 'New flow', fn: A.newFlow });
};

/* ---------- Knowledge ---------- */
P.knowledge = {
  title: 'Knowledge',
  render() {
    return `${pageHead('Knowledge', 'Documents and live sources agents can read. Built-in retrieval on your own index, plus plug-ins for systems you already use.', `<button class="btn" data-a="addSource">${ic('plus')} Add source</button>`)}
    <div class="grid g-main"><div>${R('sources')}</div><div class="card" style="align-self:start"><div class="card-h"><div><div class="card-t">Test retrieval</div><div class="card-d">See exactly which chunks an agent would get</div></div></div><div class="card-c"><form data-submit="kTest"><div class="field"><label class="label" for="kq">Query</label><input class="input" id="kq" value="${esc(S.ui.kq || 'Can I check in early?')}"></div><div class="field"><label class="label" for="ks">Search in</label><select class="select" id="ks"><option value="">All sources in workspace</option>${inWs(S.d.knowledge).filter(k => k.chunks).map(k => opt(k.id, S.ui.ks, k.name)).join('')}</select></div><button class="btn block" type="submit">${ic('search')} Retrieve</button></form><div id="k-res" class="mt16">${S.ui.kres || ''}</div></div></div></div>`;
  },
  regions: {
    sources() {
      const ks = inWs(S.d.knowledge);
      if (!ks.length) return empty('book-open', 'No knowledge yet', 'Upload policies and handbooks, or connect SharePoint, Google Drive, Confluence or a database.', `<button class="btn" data-a="addSource">${ic('plus')} Add source</button>`);
      return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Source</th><th>Status</th><th class="num hide-sm">Chunks</th><th class="hide-sm">Used by</th><th class="hide-sm">Updated</th><th style="width:44px"><span class="sr">Actions</span></th></tr></thead><tbody>${ks.map(k => { const used = S.d.agents.filter(a => a.knowledge.includes(k.id)); return `<tr><td><div style="font-weight:500">${esc(k.name)}</div><div class="xs muted">${k.kind === 'upload' ? `Upload · ${plural(k.docs, 'document')}` : k.kind === 'plugin' ? `Plug-in: ${esc(k.plugin)} · ${plural(k.docs, 'document')}` : `Live tool: ${esc(k.plugin)}`}</div>${k.status === 'indexing' ? `<div class="progress mt8" style="height:4px"><i style="width:${k.progress || 0}%"></i></div>` : ''}</td><td>${badge(k.status)}</td><td class="num hide-sm">${k.chunks != null ? fmtNum(k.chunks) : '–'}</td><td class="hide-sm small">${used.length ? used.map(a => esc(a.name)).join(', ') : '<span class="muted">No agents</span>'}</td><td class="hide-sm small muted">${fmtAgo(k.updated)}</td><td><button class="btn ghost icon xs" data-a="ksMenu" data-id="${k.id}" aria-label="Actions for ${esc(k.name)}">${ic('ellipsis')}</button></td></tr>`; }).join('')}</tbody></table></div>`;
    }
  },
  live() { if (inWs(S.d.knowledge).some(k => k.status === 'indexing')) region('sources'); }
};
A.kTest = () => {
  const q = $('#kq').value.trim(), ks = $('#ks').value; S.ui.kq = q; S.ui.ks = ks;
  if (!q) { toast('Type a question first', '', 'bad'); return; }
  const src = ks ? [ks] : inWs(S.d.knowledge).map(k => k.id); const r = retrieve(q, src, 4);
  S.ui.kres = r.length ? `<p class="xs muted mb8">Top ${r.length} chunks by relevance</p>${r.map(c => `<div class="list-item" style="align-items:flex-start"><span class="badge ${c.score > .7 ? 'b-success' : c.score > .5 ? 'b-warning' : 'b-secondary'} mono">${c.score}</span><div><div class="small" style="font-weight:500">${esc(c.title)}</div><div class="xs muted">${esc(c.text)}</div><div class="xs muted mt8">${esc((S.d.knowledge.find(k => k.id === c.ks) || {}).name || '')}</div></div></div>`).join('')}` : '<p class="small muted">No indexed chunks in this scope.</p>';
  $('#k-res').innerHTML = S.ui.kres;
};
A.ksMenu = el => { const k = S.d.knowledge.find(x => x.id === el.dataset.id); openMenu(el, [k.kind !== 'tool' ? { label: 'Re-index now', icon: 'refresh-cw', fn: () => { startIndex(k, k.chunks || 20); toast('Re-indexing', k.name, 'inf'); } } : { label: 'Test connection', icon: 'plug-zap', fn: () => toast('Connection healthy', `${k.plugin} responded in ${rint(80, 240)} ms`, 'ok') }, { label: 'Search this source', icon: 'search', fn: () => { S.ui.ks = k.id; rerender(); } }, { sep: true }, { label: 'Remove', icon: 'trash-2', danger: true, fn: () => { const used = S.d.agents.filter(a => a.knowledge.includes(k.id)); confirmDialog({ title: `Remove ${k.name}?`, desc: used.length ? `${used.map(a => esc(a.name)).join(', ')} will lose access to it. Past decisions keep their recorded chunks on the ledger.` : 'The index is deleted. This cannot be undone.', confirm: 'Remove source', danger: true, onConfirm: () => { S.d.knowledge = S.d.knowledge.filter(x => x.id !== k.id); S.d.chunks = S.d.chunks.filter(c => c.ks !== k.id); S.d.agents.forEach(a => a.knowledge = a.knowledge.filter(x => x !== k.id)); ledger(k.ws, 'knowledge.removed', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'knowledge', id: k.id }, `${k.name} removed by ${S.session.name}`, {}); rerender(); toast('Source removed', k.name, 'ok'); } }); } }], { alignRight: true }); };
function startIndex(k, target) {
  k.status = 'indexing'; k.progress = 0; region('sources');
  const t = setInterval(() => { k.progress = Math.min(100, k.progress + rint(12, 30)); if (k.progress >= 100) { clearInterval(t); k.status = 'indexed'; k.chunks = target; k.updated = Date.now(); ledger(k.ws, 'knowledge.indexed', { kind: 'system', id: 'indexer', label: 'Indexer' }, { kind: 'knowledge', id: k.id }, `${k.name} indexed: ${target} chunks`, { chunks: target }); toast('Indexing complete', `${k.name}: ${plural(target, 'chunk')}`, 'ok'); } if (S.route.name === 'knowledge') region('sources'); }, 600);
}
A.addSource = () => {
  S.ui.srcTab = 'upload';
  openDialog({ title: 'Add a knowledge source', wide: true, body: `<div id="src-b">${srcBody()}</div>`, footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" data-a="srcGo">Add source</button>' });
};
function srcBody() {
  const t = S.ui.srcTab;
  return `${utabs('srcTab', [['upload', 'Upload files'], ['plugin', 'Connect a plug-in']], t).replace(/data-a="setUi"/g, 'data-a="srcTabSet"')}<div class="mt16">${t === 'upload' ? `<div class="field"><label class="label" for="src-n">Source name</label><input class="input" id="src-n" placeholder="e.g. Late check-out policy"></div><div class="field"><label class="label" for="src-f">Files</label><input class="input" type="file" id="src-f" multiple accept=".txt,.md,.pdf,.docx,.html" style="padding-top:6px;height:40px"><div class="hint">Text and Markdown are chunked for real in this prototype, so you can retrieve from them straight away. PDF and Word are simulated.</div></div>`
    : `<div class="grid g3">${[['SharePoint', 'building-2'], ['Google Drive', 'cloud'], ['Confluence', 'book-open'], ['Notion', 'file-text'], ['Supabase', 'database'], ['Website', 'globe']].map(([p, i], j) => `<label class="choice" style="flex-direction:column;align-items:flex-start"><input type="radio" name="src-p" value="${p}" ${j ? '' : 'checked'}><span class="row gap4">${ic(i)} <strong style="font-weight:500">${p}</strong></span></label>`).join('')}</div><div class="field mt8"><label class="label" for="src-u">Site, folder or URL</label><input class="input mono" id="src-u" placeholder="https://nqg.sharepoint.example/sites/ops"></div><p class="xs muted">You’ll be asked to sign in to the provider. Permissions are mirrored: agents only see documents the connection can see.</p>`}</div>`;
}
A.srcTabSet = el => { S.ui.srcTab = el.dataset.v; $('#src-b').innerHTML = srcBody(); };
A.srcGo = () => {
  if (S.ui.srcTab === 'upload') {
    const files = [...($('#src-f').files || [])]; const name = $('#src-n').value.trim() || (files[0] && files[0].name.replace(/\.\w+$/, ''));
    if (!files.length) { toast('Choose at least one file', '', 'bad'); return; }
    const k = { id: uid('ks'), ws: S.ws, name, kind: 'upload', status: 'indexing', docs: files.length, chunks: 0, updated: Date.now() }; S.d.knowledge.push(k); closeDialog(); rerender();
    let total = 0; let pending = files.length;
    files.forEach(f => { if (/\.(txt|md|html)$/i.test(f.name) && f.size < 2e6) { const rd = new FileReader(); rd.onload = () => { const paras = String(rd.result).replace(/<[^>]+>/g, ' ').split(/\n\s*\n/).map(s => s.replace(/\s+/g, ' ').trim()).filter(s => s.length > 30); paras.slice(0, 400).forEach((p, i) => S.d.chunks.push({ id: uid('ch'), ks: k.id, title: `${f.name} §${i + 1}`, text: p.slice(0, 600) })); total += Math.max(1, paras.length); if (!--pending) startIndex(k, total); }; rd.onerror = () => { if (!--pending) startIndex(k, total || 1); }; rd.readAsText(f); } else { total += Math.max(3, Math.round(f.size / 2500)); if (!--pending) startIndex(k, total); } });
  } else {
    const p = $('input[name=src-p]:checked').value, u = $('#src-u').value.trim();
    if (!/^https?:\/\/\S+\.\S+/.test(u)) { toast('Enter the site or folder URL', 'It must start with https://', 'bad'); return; }
    const k = { id: uid('ks'), ws: S.ws, name: `${p}: ${u.replace(/^https?:\/\//, '').split('/').slice(0, 3).join('/')}`, kind: 'plugin', plugin: p, status: 'indexing', docs: rint(8, 60), chunks: 0, updated: Date.now() };
    S.d.knowledge.push(k); closeDialog(); toast(`Signed in to ${p}`, 'Syncing documents…', 'ok'); rerender(); startIndex(k, k.docs * rint(6, 14));
  }
};
