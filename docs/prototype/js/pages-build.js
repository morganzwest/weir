/* Flows list and the flow builder (canvas, SDK code and definition are one versioned object) */
'use strict';
const TRIG = { contract: ['scroll-text', 'Contract'], event: ['zap', 'Event'], webhook: ['webhook', 'Webhook'], schedule: ['calendar-clock', 'Schedule'] };
function flowStats(f, since) {
  since = since || Date.now() - 24 * 3600e3; const rs = S.d.runs.filter(r => r.flowId === f.id && r.startedAt > since && !r.test);
  const fin = rs.filter(r => !isActive(r)); const ok = fin.filter(r => r.status === 'completed' || r.status === 'rejected').length;
  return { n: rs.length, active: rs.filter(isActive).length, rate: fin.length ? ok / fin.length : null, avg: fin.length ? fin.reduce((s, r) => s + (r.endedAt - r.startedAt), 0) / fin.length : null, last: rs.length ? rs[rs.length - 1].startedAt : null };
}
P.flows = {
  title: 'Flows',
  render() {
    return `${pageHead('Flows', 'Automations that run when an event or contract call arrives. Build them on the canvas or in TypeScript; both produce the same versioned definition.', `<button class="btn" data-a="newFlow">${ic('plus')} New flow</button>`)}
    <div class="toolbar">${R('tabs')}<div class="input-icon grow" style="max-width:300px">${ic('search')}<input class="input" placeholder="Search flows" value="${esc(S.ui.flQ || '')}" data-in="flQ" aria-label="Search flows"></div></div>${R('list')}`;
  },
  regions: {
    tabs() { const f = inWs(S.d.flows); const c = s => f.filter(x => x.status === s).length; return tabsHtml('flSt', [['all', 'All', f.length], ['active', 'Active', c('active')], ['paused', 'Paused', c('paused')], ['draft', 'Draft', c('draft')]], S.ui.flSt || 'all', 'tabs,list'); },
    list() {
      const st = S.ui.flSt || 'all', q = (S.ui.flQ || '').toLowerCase();
      const fl = inWs(S.d.flows).filter(f => (st === 'all' || f.status === st) && (!q || (f.name + ' ' + f.trigger.name + ' ' + f.desc).toLowerCase().includes(q)));
      if (!inWs(S.d.flows).length) return empty('workflow', 'No flows yet', 'A flow is a durable sequence of low-code, code, agent and human steps that starts from an event or a contract call.', `<button class="btn" data-a="newFlow">${ic('plus')} Create your first flow</button>`);
      if (!fl.length) return empty('search', 'No flows match', 'Try another search or status.');
      return `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Flow</th><th>Trigger</th><th>Status</th><th class="num hide-sm">Runs 24h</th><th class="num hide-sm">Success</th><th class="hide-sm">Updated</th><th style="width:44px"><span class="sr">Actions</span></th></tr></thead><tbody>${fl.map(f => { const s = flowStats(f); const tg = TRIG[f.trigger.kind]; return `<tr class="clickable" data-a="go" data-h="flow-${f.id}"><td><div style="font-weight:500">${esc(f.name)}</div><div class="xs muted trunc" style="max-width:380px">${esc(f.desc)}</div></td><td><span class="row gap4 nowrap small">${ic(tg[0], 'sm muted')}<code>${esc(f.trigger.name)}</code></span></td><td>${badge(f.status)} ${f.version ? `<span class="xs muted">v${f.version}</span>` : ''}</td><td class="num hide-sm">${fmtNum(s.n)}${s.active ? ` <span class="xs muted">(${s.active} live)</span>` : ''}</td><td class="num hide-sm">${s.rate == null ? '–' : (s.rate * 100).toFixed(1) + '%'}</td><td class="hide-sm small muted nowrap">${fmtAgo(f.updated)}${f.versions[0] ? ' · ' + esc(f.versions[0].by) : ''}</td><td><button class="btn ghost icon xs" data-a="flowMenu" data-id="${f.id}" aria-label="Actions for ${esc(f.name)}">${ic('ellipsis')}</button></td></tr>`; }).join('')}</tbody></table></div>`;
    }
  },
  live() { region('list'); }
};
A.flQ = el => { S.ui.flQ = el.value; region('list'); };
A.flowMenu = (el, e) => {
  e.stopPropagation(); const f = S.d.flows.find(x => x.id === el.dataset.id);
  openMenu(el, [{ label: 'Open in builder', icon: 'workflow', fn: () => go('flow-' + f.id) }, { label: 'View runs', icon: 'play', fn: () => { S.ui.runFlow = f.id; go('runs'); } }, { label: 'Duplicate', icon: 'copy', fn: () => dupFlow(f) },
    f.status === 'draft' ? null : { label: f.status === 'active' ? 'Pause flow' : 'Resume flow', icon: f.status === 'active' ? 'pause' : 'play', fn: () => toggleFlow(f) }, { sep: true }, { label: 'Delete', icon: 'trash-2', danger: true, fn: () => delFlow(f) }].filter(Boolean), { alignRight: true });
};
function toggleFlow(f) {
  const to = f.status === 'active' ? 'paused' : 'active';
  confirmDialog({ title: to === 'paused' ? `Pause ${f.name}?` : `Resume ${f.name}?`, desc: to === 'paused' ? 'New events will not start runs while paused. In-flight runs carry on. Events are still recorded so you can replay them later.' : 'New matching events will start runs again.', confirm: to === 'paused' ? 'Pause flow' : 'Resume flow', onConfirm: () => {
    f.status = to; ledger(f.ws, 'flow.' + (to === 'paused' ? 'paused' : 'resumed'), { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'flow', id: f.id }, `${f.name} ${to === 'paused' ? 'paused' : 'resumed'} by ${S.session.name}`, { version: f.version }); rerender(); toast(to === 'paused' ? 'Flow paused' : 'Flow resumed', f.name, 'ok'); } });
}
function dupFlow(f) { const n = clone(f); n.id = uid('f'); n.name = f.name + ' (copy)'; n.status = 'draft'; n.version = 0; n.versions = []; n.created = n.updated = Date.now(); delete n.draft; S.d.flows.push(n); toast('Flow duplicated', 'Opened as a draft.', 'ok'); go('flow-' + n.id); }
function delFlow(f) {
  const act = S.d.runs.filter(r => r.flowId === f.id && isActive(r)).length;
  confirmDialog({ title: `Delete ${f.name}?`, desc: `${act ? `<strong>${act} runs are in flight</strong> and will finish on their pinned version. ` : ''}The flow and its version history are removed. Past runs and ledger entries are kept for audit.`, confirm: 'Delete flow', danger: true, body: `<div class="field"><label class="label" for="del-c">Type <strong>${esc(f.name)}</strong> to confirm</label><input class="input" id="del-c" autocomplete="off"></div>`, onConfirm: () => {
    if ($('#del-c').value !== f.name) { $('#del-c').setAttribute('aria-invalid', 'true'); $('#del-c').focus(); return false; }
    S.d.flows = S.d.flows.filter(x => x.id !== f.id); ledger(f.ws, 'flow.deleted', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'flow', id: f.id }, `${f.name} deleted by ${S.session.name}`, { version: f.version }); delete (S.ui.fbDrafts || {})[f.id];
    if (S.route.name === 'flow') go('flows'); else rerender(); toast('Flow deleted', f.name, 'ok'); } });
}
A.newFlow = () => {
  const cs = inWs(S.d.contracts).filter(c => c.status === 'active' && !S.d.flows.some(f => f.trigger.contract === c.id));
  openDialog({ title: 'New flow', desc: 'Choose what starts it. You can change everything on the canvas afterwards.', body: `<form id="nf-f" data-submit="newFlowGo">
    <div class="field"><label class="label" for="nf-n">Name</label><input class="input" id="nf-n" placeholder="e.g. Late check-out request" autofocus></div>
    <div class="field"><label class="label" for="nf-k">Trigger</label><select class="select" id="nf-k"><option value="event">Event on the bus</option><option value="contract">Contract call (agents and API)</option><option value="webhook">Inbound webhook</option><option value="schedule">Schedule</option></select></div>
    <div class="field" id="nf-c-w"><label class="label" for="nf-t">Event name</label><input class="input mono" id="nf-t" placeholder="guest.checkout.late_request"></div>
    <div class="field hidden" id="nf-cs-w"><label class="label" for="nf-cs">Contract</label><select class="select" id="nf-cs">${inWs(S.d.contracts).map(c => `<option value="${c.id}">${esc(c.name)} v${c.version}${cs.includes(c) ? '' : ' (already has a flow)'}</option>`).join('')}</select></div>
    <div class="field hidden" id="nf-cr-w"><label class="label" for="nf-cr">Cron</label><input class="input mono" id="nf-cr" value="0 7 * * *"><div class="hint">Minute hour day month weekday, workspace time zone</div></div>
    <fieldset style="border:0;padding:0;margin:0"><legend class="label">Start from</legend>${[['blank', 'Blank', 'Just the trigger'], ['agent', 'Agent decides, then acts', 'Agent step, condition, action, emit'], ['approval', 'Human in the loop', 'Agent recommends, a person approves, then it acts']].map(([v, l, d], i) => `<label class="choice"><input type="radio" name="nf-tpl" value="${v}" ${i ? '' : 'checked'}><span><strong style="font-weight:500">${l}</strong><br><span class="small muted">${d}</span></span></label>`).join('')}</fieldset>
    <div class="err hidden" id="nf-err"></div></form>`, footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="nf-f">Create draft</button>',
    onMount: () => { const k = $('#nf-k'); k.onchange = () => { $('#nf-c-w').classList.toggle('hidden', k.value === 'contract' || k.value === 'schedule'); $('#nf-cs-w').classList.toggle('hidden', k.value !== 'contract'); $('#nf-cr-w').classList.toggle('hidden', k.value !== 'schedule'); $('label[for=nf-t]').textContent = k.value === 'webhook' ? 'Webhook event name' : 'Event name'; }; } });
};
A.newFlowGo = () => {
  const name = $('#nf-n').value.trim(), kind = $('#nf-k').value, err = $('#nf-err'); const tpl = $('input[name=nf-tpl]:checked').value;
  let tname = $('#nf-t').value.trim(), contract = null;
  if (name.length < 3) { err.textContent = 'Give the flow a name of at least 3 characters.'; err.classList.remove('hidden'); $('#nf-n').focus(); return; }
  if (kind === 'contract') { const c = S.d.contracts.find(x => x.id === $('#nf-cs').value); if (!c) { err.textContent = 'Create a contract first.'; err.classList.remove('hidden'); return; } tname = c.name; contract = c.id; }
  else if (kind === 'schedule') tname = 'schedule.' + slugify(name).replace(/-/g, '_');
  else if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(tname)) { err.textContent = 'Event names are lower case and dot separated, e.g. guest.checkout.late_request'; err.classList.remove('hidden'); $('#nf-t').focus(); return; }
  const ag = inWs(S.d.agents)[0];
  const nodes = [{ id: 'n1', type: 'trigger', name: `${TRIG[kind][1]}: ${kind === 'schedule' ? $('#nf-cr').value : tname}`, x: 400, y: 40, cfg: { kind, name: tname, cron: kind === 'schedule' ? $('#nf-cr').value : undefined } }], edges = [];
  if (tpl !== 'blank') {
    nodes.push({ id: 'n2', type: 'agent', name: 'Decide what to do', x: 400, y: 180, cfg: { agent: ag ? ag.id : '', task: 'Read the event and decide: proceed or escalate.', outcomes: [['proceed', 70], ['escalate', 30]] } });
    edges.push({ id: 'n1-n2', from: 'n1', to: 'n2', port: 'out' });
    if (tpl === 'agent') { nodes.push({ id: 'n3', type: 'condition', name: 'Proceed?', x: 400, y: 320, cfg: { src: 'n2', field: 'decision', equals: 'proceed' } }, { id: 'n4', type: 'record', name: 'Update record', x: 240, y: 460, cfg: { system: 'PMS', op: 'Update', object: 'Reservation', key: '{{event.data.reservationId}}' } }, { id: 'n5', type: 'emit', name: 'Escalate to team', x: 580, y: 460, cfg: { event: tname.split('.')[0] + '.escalated', topic: '' } }); edges.push({ id: 'n2-n3', from: 'n2', to: 'n3', port: 'out' }, { id: 'n3-n4', from: 'n3', to: 'n4', port: 'true' }, { id: 'n3-n5', from: 'n3', to: 'n5', port: 'false' }); }
    else { nodes.push({ id: 'n3', type: 'approval', name: 'Manager approval', x: 400, y: 320, cfg: { role: 'Approver', sla: '1 hour', title: 'Review the agent’s recommendation' } }, { id: 'n4', type: 'record', name: 'Apply the change', x: 240, y: 460, cfg: { system: 'PMS', op: 'Update', object: 'Reservation', key: '{{event.data.reservationId}}' } }); edges.push({ id: 'n2-n3', from: 'n2', to: 'n3', port: 'out' }, { id: 'n3-n4', from: 'n3', to: 'n4', port: 'approved' }); }
  }
  const f = { id: uid('f'), ws: S.ws, name, desc: '', status: 'draft', version: 0, trigger: { kind, name: tname, contract, cron: kind === 'schedule' ? $('#nf-cr').value : undefined }, settings: { retries: 3, timeout: 30, concurrency: 20, idem: 'event.id' }, nodes, edges, versions: [], created: Date.now(), updated: Date.now() };
  S.d.flows.push(f); closeDialog(); go('flow-' + f.id); toast('Draft created', 'Add steps from the palette, then publish.', 'ok');
};

/* ---------- Builder ---------- */
function fb() { return S.ui.fb; }
function fbInit(f) {
  S.ui.fbDrafts = S.ui.fbDrafts || {};
  if (!S.ui.fbDrafts[f.id]) S.ui.fbDrafts[f.id] = { flowId: f.id, d: { name: f.name, desc: f.desc, trigger: clone(f.trigger), settings: clone(f.settings), nodes: clone(f.nodes), edges: clone(f.edges) }, dirty: false, hist: [], fut: [], sel: null, selEdge: null, view: 'canvas', zoom: 1, conn: null, issues: [], liveOverlay: true };
  S.ui.fb = S.ui.fbDrafts[f.id];
}
const fbFlow = () => S.d.flows.find(f => f.id === fb().flowId);
function fbPush() { const b = fb(); b.hist.push(JSON.stringify(b.d)); if (b.hist.length > 60) b.hist.shift(); b.fut = []; }
function fbMut(fn, opts = {}) { fbPush(); fn(); fb().dirty = true; if (!opts.noCanvas) fbCanvas(); if (!opts.noIns) fbIns(); fbBar(); }
P.flow = {
  full: true,
  title: r => (S.d.flows.find(f => f.id === r.id) || {}).name || 'Flow',
  crumbs: r => [['flows', 'Flows'], [null, (S.d.flows.find(f => f.id === r.id) || {}).name || r.id]],
  render(r) {
    const f = S.d.flows.find(x => x.id === r.id);
    if (!f) return `<div class="view">${empty('workflow', 'Flow not found', 'It may have been deleted or belong to another workspace.', '<a class="btn" href="#flows">Back to flows</a>')}</div>`;
    if (f.ws !== S.ws) { S.ws = f.ws; renderChrome(); }
    fbInit(f);
    return `<div class="builder"><div class="b-bar" id="fb-bar"></div><div class="b-body" id="fb-body">
      <aside class="palette" id="fb-pal" aria-label="Step palette">${paletteHtml()}</aside>
      <div style="position:relative;min-height:0;display:flex;flex-direction:column" id="fb-mid"></div>
      <aside class="inspector" id="fb-ins" aria-label="Inspector"></aside></div></div>`;
  },
  mount(r) { if (!fb() || fb().flowId !== r.id) return; fbBar(); fbMid(); fbIns(); },
  live() { fbOverlay(); },
  onKey(e) {
    const b = fb(); if (!b || $('#dlg') || $('#cmdk') || $('#sheet')) return;
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); A.fbSave(); return; }
    if (typing) return;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? A.fbRedo() : A.fbUndo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); A.fbRedo(); return; }
    if (mod && e.key.toLowerCase() === 'd' && b.sel) { e.preventDefault(); A.fbDupNode(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && (b.sel || b.selEdge)) { e.preventDefault(); b.selEdge ? A.fbDelEdge() : A.fbDelNode(); return; }
    if (e.key === 'Escape') { if (b.conn) { b.conn = null; fbCanvas(); } else if (b.sel || b.selEdge) { b.sel = b.selEdge = null; fbCanvas(); fbIns(); } }
  }
};
function paletteHtml() {
  return `<div class="input-icon mb8">${ic('search')}<input class="input sm" placeholder="Find a step" data-in="palQ" aria-label="Find a step"></div><p class="xs muted mb8">Drag onto the canvas, or click to add after the selected step.</p><div id="pal-list">${palList('')}</div>`;
}
function palList(q) {
  return CATS.filter(c => c[0] !== 'trigger').map(([cat, l]) => { const items = Object.entries(NT).filter(([k, v]) => v.cat === cat && (!q || (v.label + ' ' + v.desc).toLowerCase().includes(q))); return items.length ? `<div class="sb-label" style="padding:0">${l}</div>${items.map(([k, v]) => `<button class="pal-item" draggable="true" data-type="${k}" data-a="fbAddClick" title="${esc(v.desc)}"><span class="pi t-${v.cat}">${ic(v.icon, 'sm')}</span><span><span style="display:block;font-weight:500">${v.label}</span><span class="xs muted" style="display:block;line-height:1.3">${v.desc}</span></span></button>`).join('')}` : ''; }).join('') || '<p class="small muted">No steps match.</p>';
}
A.palQ = el => { $('#pal-list').innerHTML = palList(el.value.toLowerCase()); };
function fbBar() {
  const b = fb(), f = fbFlow(), el = $('#fb-bar'); if (!el || !f) return;
  const errs = b.issues.filter(i => i.level === 'error').length;
  el.innerHTML = `<a class="btn ghost icon sm" href="#flows" aria-label="Back to flows">${ic('arrow-left')}</a>
    <input class="input sm" style="width:min(280px,40vw);font-weight:600" value="${esc(b.d.name)}" data-in="fbName" aria-label="Flow name">
    ${badge(f.status)}${f.version ? `<span class="badge b-outline">${ic('git-commit-horizontal')}v${f.version} live</span>` : ''}
    ${b.dirty ? `<span class="badge b-warning">${ic('pencil')}Unpublished changes</span>` : ''}${errs ? `<button class="badge b-danger" style="cursor:pointer;border:0" data-a="fbValidate">${ic('circle-alert')}${errs} issue${errs > 1 ? 's' : ''}</button>` : ''}
    <button class="btn ghost icon sm mobile-only" data-a="fbPalToggle" aria-label="Show step palette">${ic('plus')}</button>
    <div class="grow"></div>
    <div class="btn-group" role="group" aria-label="View">${[['canvas', 'workflow', 'Canvas'], ['code', 'code', 'Code'], ['json', 'braces', 'Definition']].map(([v, i, l]) => `<button class="btn outline sm${b.view === v ? ' active' : ''}" data-a="fbView" data-v="${v}" aria-pressed="${b.view === v}">${ic(i, 'sm')}<span class="hide-sm">${l}</span></button>`).join('')}</div>
    <button class="btn outline sm" data-a="fbValidate">${ic('list-checks', 'sm')}<span class="hide-sm">Validate</span></button>
    <button class="btn outline sm" data-a="fbTest">${ic('play', 'sm')}<span class="hide-sm">Test run</span></button>
    <button class="btn outline icon sm" data-a="fbMore" aria-label="More flow actions">${ic('ellipsis')}</button>
    <button class="btn sm" data-a="fbPublish" ${!b.dirty && f.status !== 'draft' ? 'disabled' : ''}>${ic('upload', 'sm')} Publish</button>`;
}
A.fbName = el => { const b = fb(); if (!b._nameHist) { fbPush(); b._nameHist = true; setTimeout(() => b._nameHist = false, 1500); } b.d.name = el.value; b.dirty = true; const badgeEl = $('#fb-bar .b-warning'); if (!badgeEl) { const pos = el.selectionStart; fbBar(); const i = $('#fb-bar input'); i.focus(); i.setSelectionRange(pos, pos); } if (b.view !== 'canvas') fbMid(); };
A.fbPalToggle = () => $('#fb-pal').classList.toggle('open');
A.fbView = el => { fb().view = el.dataset.v; fbBar(); fbMid(); };
A.fbMore = el => { const f = fbFlow(), b = fb(); openMenu(el, [{ label: 'Save draft', icon: 'save', end: '⌘S', fn: A.fbSave }, { label: 'Version history', icon: 'history', fn: A.fbVersions }, { label: 'Flow settings', icon: 'sliders-horizontal', fn: A.fbSettings }, { label: 'Auto-arrange steps', icon: 'layers', fn: A.fbLayout }, { label: b.liveOverlay ? 'Hide live traffic' : 'Show live traffic', icon: 'activity', fn: () => { b.liveOverlay = !b.liveOverlay; fbCanvas(); } }, { sep: true }, f.status === 'draft' ? null : { label: f.status === 'active' ? 'Pause flow' : 'Resume flow', icon: f.status === 'active' ? 'pause' : 'play', fn: () => toggleFlow(f) }, { label: 'Duplicate flow', icon: 'copy', fn: () => dupFlow(f) }, { label: 'Discard unpublished changes', icon: 'undo-2', fn: A.fbDiscard }, { sep: true }, { label: 'Delete flow', icon: 'trash-2', danger: true, fn: () => delFlow(f) }].filter(Boolean), { alignRight: true }); };
function fbMid() {
  const b = fb(), el = $('#fb-mid'); if (!el) return;
  $('#fb-body').classList.toggle('no-ins', b.view !== 'canvas');
  $('#fb-ins').classList.toggle('hidden', b.view !== 'canvas');
  $('#fb-pal').classList.toggle('hidden', b.view !== 'canvas');
  if (b.view === 'code') { el.innerHTML = `<div class="alert info" style="border-radius:0;border-width:0 0 1px">${ic('info')}<div class="grow"><div class="alert-t">Same definition, as TypeScript</div><p>Generated from the canvas. Edit with the SDK and run <code>weir push</code>; the change appears here as a new draft for review.</p></div><button class="btn outline sm" data-a="copy" data-v="${esc(genCode(b.d, fbFlow()))}" data-what="Code copied">${ic('copy', 'sm')} Copy</button></div><pre class="code-view mono" style="flex:1">${hlCode(genCode(b.d, fbFlow()))}</pre>`; return; }
  if (b.view === 'json') { const def = { id: b.flowId, name: b.d.name, version: (fbFlow().version || 0) + (b.dirty || fbFlow().status === 'draft' ? 1 : 0), status: b.dirty ? 'draft' : fbFlow().status, trigger: b.d.trigger, settings: b.d.settings, nodes: b.d.nodes, edges: b.d.edges }; el.innerHTML = `<div class="alert info" style="border-radius:0;border-width:0 0 1px">${ic('braces')}<div class="grow"><div class="alert-t">The versioned definition</div><p>Canvas and SDK both compile to this object. Publishing stores it immutably; runs pin to the version they started on.</p></div><button class="btn outline sm" data-a="copy" data-v="${esc(JSON.stringify(def, null, 2))}" data-what="Definition copied">${ic('copy', 'sm')} Copy</button></div><pre class="code-view" style="flex:1">${jsonHtml(def)}</pre>`; return; }
  el.innerHTML = `<div class="canvas-wrap" id="cv-wrap" tabindex="0" aria-label="Flow canvas" style="flex:1"><div id="cv-size"><div class="canvas" id="cv"></div></div></div>
    <div class="canvas-tools"><button class="btn ghost icon xs" data-a="fbUndo" aria-label="Undo" title="Undo (⌘Z)">${ic('undo-2', 'sm')}</button><button class="btn ghost icon xs" data-a="fbRedo" aria-label="Redo" title="Redo (⌘⇧Z)">${ic('undo-2', 'sm')}</button><span style="width:1px;background:var(--border)"></span><button class="btn ghost icon xs" data-a="fbZoom" data-v="-1" aria-label="Zoom out">${ic('zoom-out', 'sm')}</button><span class="xs muted" style="align-self:center;width:38px;text-align:center" id="zoom-l">${Math.round(b.zoom * 100)}%</span><button class="btn ghost icon xs" data-a="fbZoom" data-v="1" aria-label="Zoom in">${ic('zoom-in', 'sm')}</button><button class="btn ghost icon xs" data-a="fbZoom" data-v="0" aria-label="Fit to screen">${ic('maximize', 'sm')}</button><button class="btn ghost icon xs" data-a="fbLayout" aria-label="Auto-arrange">${ic('layers', 'sm')}</button></div>
    <div class="canvas-hint hide-sm" id="cv-hint">${b.conn ? 'Click an input port to connect · Esc cancels' : 'Drag a port to connect · Delete removes · ⌘Z undo'}</div>`;
  $$('.canvas-tools button')[1].firstElementChild.style.transform = 'scaleX(-1)';
  fbCanvas(); fbBind();
  if (!b.fitted) { b.fitted = true; requestAnimationFrame(fbFit); }
}
function fbFit() {
  const b = fb(), w = $('#cv-wrap'); if (!w || !b.d.nodes.length) return;
  const xs = b.d.nodes.map(n => n.x), ys = b.d.nodes.map(n => n.y); const minX = Math.min(...xs), maxX = Math.max(...xs) + 220, minY = Math.min(...ys), maxY = Math.max(...ys) + 90;
  b.zoom = clamp(Math.floor(Math.min(w.clientWidth / (maxX - minX + 120), w.clientHeight / (maxY - minY + 80), 1) * 10) / 10, .5, 1);
  const zl = $('#zoom-l'); if (zl) zl.textContent = Math.round(b.zoom * 100) + '%'; fbCanvas();
  w.scrollLeft = Math.max(0, (minX + (maxX - minX) / 2) * b.zoom - w.clientWidth / 2); w.scrollTop = Math.max(0, minY * b.zoom - 30);
}
function nodeSummary(n) {
  const c = n.cfg || {};
  switch (n.type) {
    case 'trigger': return c.kind === 'schedule' ? `cron ${c.cron}` : c.name;
    case 'record': return `${c.op || ''} ${c.object || ''} · ${c.system || ''}`;
    case 'http': return `${c.method || 'POST'} ${(c.url || '').replace(/^https?:\/\//, '')}`;
    case 'message': return `${c.channel || ''} → ${c.to || ''}`;
    case 'code': return (c.code || '').split('\n').find(l => l.trim() && !l.includes('export default')) || 'TypeScript';
    case 'agent': return `${agentName(c.agent)} → ${(c.outcomes || []).map(o => o[0]).join(' | ')}`;
    case 'knowledge': return `${(c.sources || []).length} sources · top ${c.topK || 3}`;
    case 'condition': { const s = fb().d.nodes.find(x => x.id === c.src); return `${s ? s.name : '?'}.${c.field} == "${c.equals}"`; }
    case 'delay': return c.duration || '';
    case 'wait': return `${c.event} · ${c.timeout}`;
    case 'approval': return `${c.role} · SLA ${c.sla}`;
    case 'emit': return c.event || '';
  }
  return '';
}
function fbCanvas() {
  const b = fb(), cv = $('#cv'); if (!cv) return;
  const errNodes = new Set(b.issues.filter(i => i.level === 'error' && i.node).map(i => i.node));
  const W = Math.max(2000, ...b.d.nodes.map(n => n.x + 600)), H = Math.max(1400, ...b.d.nodes.map(n => n.y + 500));
  cv.style.width = W + 'px'; cv.style.height = H + 'px'; cv.style.transform = `scale(${b.zoom})`;
  $('#cv-size').style.width = W * b.zoom + 'px'; $('#cv-size').style.height = H * b.zoom + 'px';
  cv.innerHTML = `<svg class="edges" id="cv-edges"></svg>${b.d.nodes.map(n => { const m = NT[n.type]; const ports = m.ports; return `<div class="node${b.sel === n.id ? ' sel' : ''}${errNodes.has(n.id) ? ' err' : ''}" data-node="${n.id}" style="left:${n.x}px;top:${n.y}px" tabindex="0" role="button" aria-label="${esc(m.label)}: ${esc(n.name)}" aria-pressed="${b.sel === n.id}">
    ${n.type !== 'trigger' ? `<button class="port in" data-pin="${n.id}" aria-label="Connect into ${esc(n.name)}"></button>` : ''}
    <div class="node-h"><span class="ni t-${m.cat}">${ic(m.icon, 'sm')}</span><div style="overflow:hidden;flex:1"><div class="node-t trunc">${esc(n.name)}</div><div class="node-s">${esc(m.label)}</div></div><span class="badge b-secondary hidden" data-nb="${n.id}"></span></div>
    <div class="node-b" title="${esc(nodeSummary(n))}">${esc(nodeSummary(n))}</div>
    ${ports.length === 1 ? `<button class="port out${b.conn && b.conn.from === n.id ? ' armed' : ''}" data-pout="${n.id}" data-port="out" aria-label="Connect from ${esc(n.name)}"></button>` : ports.map((p, i) => `<button class="port out ${i ? 'alt' : 'main'}${b.conn && b.conn.from === n.id && b.conn.port === p ? ' armed' : ''}" data-pout="${n.id}" data-port="${p}" aria-label="Connect ${p} branch from ${esc(n.name)}"></button><span class="port-lbl" style="${i ? 'right:14px' : 'left:14px'}">${p}</span>`).join('')}</div>`; }).join('')}`;
  drawEdges(); fbOverlay();
  const h = $('#cv-hint'); if (h) h.textContent = b.conn ? 'Click an input port to connect · Esc cancels' : 'Drag a port to connect · Delete removes · ⌘Z undo';
}
function portPos(n, port, dir) {
  const el = $(`[data-node="${n.id}"]`); const h = el ? el.offsetHeight : 76;
  if (dir === 'in') return [n.x + 110, n.y];
  const ports = NT[n.type].ports; if (ports.length === 1) return [n.x + 110, n.y + h];
  return ports.indexOf(port) === 0 ? [n.x + 35, n.y + h] : [n.x + 185, n.y + h];
}
const curve = (s, t) => { const dy = Math.max(40, Math.abs(t[1] - s[1]) / 2); return `M${s[0]},${s[1]} C${s[0]},${s[1] + dy} ${t[0]},${t[1] - dy} ${t[0]},${t[1]}`; };
function drawEdges(temp) {
  const b = fb(), svg = $('#cv-edges'); if (!svg) return;
  const hot = new Set(); if (b.liveOverlay) for (const r of S.d.runs) if (r.flowId === b.flowId && r.status === 'running' && r.cursor) { const prev = r.steps.length ? r.steps[r.steps.length - 1] : null; hot.add((prev ? prev.nodeId : 'n1') + '>' + r.cursor); }
  svg.innerHTML = b.d.edges.map(e => { const a = b.d.nodes.find(n => n.id === e.from), c = b.d.nodes.find(n => n.id === e.to); if (!a || !c) return ''; const s = portPos(a, e.port, 'out'), t = portPos(c, null, 'in'); t[1] -= 8; const d = curve(s, t);
    return `<path class="edge-hit" d="${d}" data-edge="${e.id}"></path><path class="edge${hot.has(e.from + '>' + e.to) ? ' hot' : ''}${b.selEdge === e.id ? ' sel' : ''}" d="${d}" marker-end="url(#arr)"></path>`; }).join('') + `<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="var(--ring)"/></marker></defs>` + (temp ? `<path class="edge hot" d="${temp}"></path>` : '');
}
function fbOverlay() {
  const b = fb(); if (!b || b.view !== 'canvas' || !$('#cv')) return;
  if (!b.liveOverlay) { $$('[data-nb]').forEach(x => x.classList.add('hidden')); return; }
  const since = Date.now() - 3600e3, cnt = {}, fail = {}, now = {};
  for (const r of S.d.runs) if (r.flowId === b.flowId && r.startedAt > since) { for (const s of r.steps) { cnt[s.nodeId] = (cnt[s.nodeId] || 0) + 1; if (s.status === 'failed') fail[s.nodeId] = (fail[s.nodeId] || 0) + 1; } if (isActive(r)) { const k = r.status === 'waiting' ? (r.steps[r.steps.length - 1] || {}).nodeId : r.cursor; if (k) now[k] = (now[k] || 0) + 1; } }
  $$('[data-nb]').forEach(x => { const id = x.dataset.nb; const n = cnt[id] || 0; if (!n && !now[id]) { x.classList.add('hidden'); return; } x.classList.remove('hidden'); x.className = 'badge ' + (now[id] ? 'b-info' : fail[id] ? 'b-danger' : 'b-secondary'); x.title = `${n} executions in the last hour${fail[id] ? `, ${fail[id]} failed` : ''}${now[id] ? `, ${now[id]} here now` : ''}`; x.textContent = now[id] ? `${now[id]} live` : fmtNum(n); });
  if (!b.drag && !b.connDrag) drawEdges();
}
function cvPoint(e) { const w = $('#cv-wrap').getBoundingClientRect(), z = fb().zoom; return [(e.clientX - w.left + $('#cv-wrap').scrollLeft) / z, (e.clientY - w.top + $('#cv-wrap').scrollTop) / z]; }
function fbBind() {
  const wrap = $('#cv-wrap'); if (!wrap) return; const b = fb();
  wrap.addEventListener('pointerdown', e => {
    const pout = e.target.closest('[data-pout]'), pin = e.target.closest('[data-pin]'), nodeEl = e.target.closest('[data-node]'), edge = e.target.closest('[data-edge]');
    if (pin) { if (b.conn) { connect(b.conn.from, b.conn.port, pin.dataset.pin); } e.preventDefault(); return; }
    if (pout) { b.conn = { from: pout.dataset.pout, port: pout.dataset.port }; b.connDrag = { moved: false }; wrap.setPointerCapture(e.pointerId); $$('.port.armed').forEach(x => x.classList.remove('armed')); pout.classList.add('armed'); e.preventDefault(); return; }
    if (edge) { b.selEdge = edge.dataset.edge; b.sel = null; b.conn = null; fbCanvas(); fbIns(); return; }
    if (nodeEl) { const n = b.d.nodes.find(x => x.id === nodeEl.dataset.node); const p = cvPoint(e); b.drag = { id: n.id, ox: p[0] - n.x, oy: p[1] - n.y, sx: n.x, sy: n.y, moved: false }; wrap.setPointerCapture(e.pointerId); if (b.sel !== n.id) { b.sel = n.id; b.selEdge = null; $$('.node.sel').forEach(x => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); }); nodeEl.classList.add('sel'); nodeEl.setAttribute('aria-pressed', 'true'); fbIns(); } return; }
    if (b.conn) { b.conn = null; fbCanvas(); }
    if (b.sel || b.selEdge) { b.sel = null; b.selEdge = null; fbCanvas(); fbIns(); }
  });
  wrap.addEventListener('pointermove', e => {
    if (b.drag) { const n = b.d.nodes.find(x => x.id === b.drag.id); const p = cvPoint(e); const nx = Math.max(0, Math.round((p[0] - b.drag.ox) / 20) * 20), ny = Math.max(0, Math.round((p[1] - b.drag.oy) / 20) * 20); if (nx !== n.x || ny !== n.y) { if (!b.drag.moved) { fbPush(); b.drag.moved = true; } n.x = nx; n.y = ny; const el = $(`[data-node="${n.id}"]`); el.style.left = nx + 'px'; el.style.top = ny + 'px'; drawEdges(); } return; }
    if (b.connDrag && b.conn) { b.connDrag.moved = true; const a = b.d.nodes.find(n => n.id === b.conn.from); drawEdges(curve(portPos(a, b.conn.port, 'out'), cvPoint(e))); }
  });
  wrap.addEventListener('pointerup', e => {
    if (b.drag) { if (b.drag.moved) { b.dirty = true; fbBar(); fbCanvas(); } b.drag = null; return; }
    if (b.connDrag) { const moved = b.connDrag.moved; b.connDrag = null; const tgt = document.elementFromPoint(e.clientX, e.clientY); const pin = tgt && tgt.closest('[data-pin]'); const nodeT = tgt && tgt.closest('[data-node]');
      if (pin) connect(b.conn.from, b.conn.port, pin.dataset.pin); else if (moved && nodeT && nodeT.dataset.node !== b.conn.from) connect(b.conn.from, b.conn.port, nodeT.dataset.node); else if (moved) { b.conn = null; drawEdges(); fbCanvas(); } else { drawEdges(); const h = $('#cv-hint'); if (h) h.textContent = 'Click an input port to connect · Esc cancels'; } }
  });
  wrap.addEventListener('keydown', e => { const n = e.target.closest && e.target.closest('[data-node]'); if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); b.sel = n.dataset.node; b.selEdge = null; fbCanvas(); fbIns(); $(`[data-node="${b.sel}"]`).focus(); } });
  wrap.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  wrap.addEventListener('drop', e => { e.preventDefault(); const type = e.dataTransfer.getData('text/weir-step'); if (!NT[type]) return; const p = cvPoint(e); addNode(type, Math.round((p[0] - 110) / 20) * 20, Math.round((p[1] - 30) / 20) * 20, false); });
  $$('.pal-item').forEach(it => it.addEventListener('dragstart', e => { e.dataTransfer.setData('text/weir-step', it.dataset.type); e.dataTransfer.effectAllowed = 'copy'; }));
}
function connect(from, port, to) {
  const b = fb(); b.conn = null;
  if (from === to) { toast('Cannot connect a step to itself', '', 'bad'); fbCanvas(); return; }
  const tn = b.d.nodes.find(n => n.id === to); if (tn.type === 'trigger') { toast('The trigger has no input', '', 'bad'); fbCanvas(); return; }
  fbMut(() => { b.d.edges = b.d.edges.filter(e => !(e.from === from && e.port === port)); b.d.edges.push({ id: `${from}-${to}-${port}`, from, to, port }); });
}
function nextId() { const b = fb(); let i = 1; while (b.d.nodes.some(n => n.id === 'n' + i)) i++; return 'n' + i; }
function defaultCfg(type) {
  const ag = inWs(S.d.agents)[0];
  return { record: { system: 'PMS', op: 'Get', object: 'Reservation', key: '{{event.data.reservationId}}' }, http: { method: 'POST', url: 'https://api.example.com/v1/', conn: 'None', body: '{\n  "id": "{{event.id}}"\n}' }, message: { channel: 'Same as conversation', to: '{{event.data.conversationId}}', template: 'Hi {{event.data.guestName}}, …' },
    code: { code: 'export default async ({ event, steps }) => {\n  // Runs in a sandboxed TypeScript isolate\n  return { ok: true };\n}' }, agent: { agent: ag ? ag.id : '', task: 'Describe what the agent should decide.', outcomes: [['yes', 50], ['no', 50]] }, knowledge: { sources: inWs(S.d.knowledge).slice(0, 1).map(k => k.id), query: '{{event.data.message}}', topK: 3 },
    condition: { src: '', field: 'decision', equals: '' }, delay: { duration: '15m' }, wait: { event: '', match: 'correlationId', timeout: '30 min' }, approval: { role: 'Approver', sla: '1 hour', title: 'Needs review' }, emit: { event: '', topic: '' } }[type] || {};
}
function addNode(type, x, y, autoConnect) {
  const b = fb(); const id = nextId(); const m = NT[type];
  fbMut(() => {
    const src = autoConnect && b.sel && b.d.nodes.find(n => n.id === b.sel);
    if (src) { x = src.x; y = src.y + 140; while (b.d.nodes.some(n => Math.abs(n.x - x) < 200 && Math.abs(n.y - y) < 100)) x += 260; }
    else if (x == null) { const maxY = Math.max(0, ...b.d.nodes.map(n => n.y)); x = 400; y = maxY + 140; }
    b.d.nodes.push({ id, type, name: m.label, x, y, cfg: defaultCfg(type) });
    if (src) { const p = NT[src.type].ports.find(pt => !b.d.edges.some(e => e.from === src.id && e.port === pt)); if (p) b.d.edges.push({ id: `${src.id}-${id}-${p}`, from: src.id, to: id, port: p }); }
    if (type === 'condition') { const prev = [...b.d.nodes].reverse().find(n => n.type === 'agent'); if (prev) b.d.nodes[b.d.nodes.length - 1].cfg.src = prev.id; }
    b.sel = id; b.selEdge = null;
  });
  setTimeout(() => { const el = $(`[data-node="${id}"]`); el && el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); }, 30);
  $('#fb-pal').classList.remove('open');
}
A.fbAddClick = el => { if (fb().view !== 'canvas') { fb().view = 'canvas'; fbBar(); fbMid(); } addNode(el.dataset.type, null, null, true); };
A.fbUndo = () => { const b = fb(); if (!b.hist.length) { toast('Nothing to undo', '', 'inf'); return; } b.fut.push(JSON.stringify(b.d)); b.d = JSON.parse(b.hist.pop()); b.dirty = true; if (b.sel && !b.d.nodes.some(n => n.id === b.sel)) b.sel = null; fbCanvas(); fbIns(); fbBar(); };
A.fbRedo = () => { const b = fb(); if (!b.fut.length) { toast('Nothing to redo', '', 'inf'); return; } b.hist.push(JSON.stringify(b.d)); b.d = JSON.parse(b.fut.pop()); b.dirty = true; fbCanvas(); fbIns(); fbBar(); };
A.fbZoom = el => { const b = fb(); const v = +el.dataset.v; if (v === 0) { fbFit(); return; } b.zoom = clamp(Math.round((b.zoom + v * .1) * 10) / 10, .5, 1.5); $('#zoom-l').textContent = Math.round(b.zoom * 100) + '%'; fbCanvas(); if (v === 0) { const w = $('#cv-wrap'); const minX = Math.min(...b.d.nodes.map(n => n.x)), minY = Math.min(...b.d.nodes.map(n => n.y)); w.scrollLeft = Math.max(0, minX - 40); w.scrollTop = Math.max(0, minY - 20); } };
A.fbLayout = () => { const b = fb(); fbMut(() => {
  const trig = b.d.nodes.find(n => n.type === 'trigger'); const depth = {}; const q = [[trig.id, 0]]; while (q.length) { const [id, d] = q.shift(); if (depth[id] != null && depth[id] >= d) continue; depth[id] = d; if (d > 40) break; b.d.edges.filter(e => e.from === id).forEach(e => q.push([e.to, d + 1])); }
  const rows = {}; b.d.nodes.forEach(n => { const d = depth[n.id] ?? (Math.max(0, ...Object.values(depth)) + 1); (rows[d] = rows[d] || []).push(n); });
  Object.entries(rows).forEach(([d, ns]) => ns.forEach((n, i) => { n.x = 400 + (i - (ns.length - 1) / 2) * 280; n.y = 40 + d * 140; }));
  const minX = Math.min(...b.d.nodes.map(n => n.x)); if (minX < 40) b.d.nodes.forEach(n => n.x += 40 - minX);
}); toast('Steps arranged', 'Undo with ⌘Z if you preferred the old layout.', 'inf'); };
A.fbDelNode = () => { const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); if (!n) return; if (n.type === 'trigger') { toast('The trigger can’t be deleted', 'Change it in the inspector instead.', 'bad'); return; }
  fbMut(() => { b.d.nodes = b.d.nodes.filter(x => x.id !== n.id); b.d.edges = b.d.edges.filter(e => e.from !== n.id && e.to !== n.id); b.d.nodes.forEach(x => { if (x.type === 'condition' && x.cfg.src === n.id) x.cfg.src = ''; }); b.sel = null; });
  toast(`Deleted “${n.name}”`, '', 'ok', { label: 'Undo', fn: A.fbUndo }); };
A.fbDelEdge = () => { const b = fb(); if (!b.selEdge) return; fbMut(() => { b.d.edges = b.d.edges.filter(e => e.id !== b.selEdge); b.selEdge = null; }); toast('Connection removed', '', 'ok', { label: 'Undo', fn: A.fbUndo }); };
A.fbDupNode = () => { const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); if (!n || n.type === 'trigger') return; const id = nextId(); fbMut(() => { b.d.nodes.push({ ...clone(n), id, name: n.name + ' (copy)', x: n.x + 40, y: n.y + 40 }); b.sel = id; }); };

/* Inspector */
const opt = (v, cur, l) => `<option value="${esc(v)}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(l ?? v)}</option>`;
function fbIns() {
  const b = fb(), el = $('#fb-ins'); if (!el) return; const f = fbFlow();
  $('#fb-body').classList.toggle('ins-open', !!(b.sel || b.selEdge));
  if (b.selEdge) { const e = b.d.edges.find(x => x.id === b.selEdge); const a = e && b.d.nodes.find(n => n.id === e.from), c = e && b.d.nodes.find(n => n.id === e.to);
    el.innerHTML = e ? `<div class="ins-h"><div class="xs muted">Connection</div><h3 style="font-size:15px">${esc(a.name)} → ${esc(c.name)}</h3></div><div class="ins-b"><dl class="kv"><dt>From port</dt><dd><code>${esc(e.port)}</code></dd><dt>Runs</dt><dd>Follows this path when “${esc(a.name)}” finishes${e.port !== 'out' ? ` with <code>${esc(e.port)}</code>` : ''}.</dd></dl><button class="btn outline block mt16" data-a="fbDelEdge">${ic('trash-2')} Remove connection</button></div>` : ''; return; }
  const n = b.d.nodes.find(x => x.id === b.sel);
  if (!n) { const s = flowStats(f); const recent = S.d.runs.filter(r => r.flowId === f.id).slice(-5).reverse();
    el.innerHTML = `<div class="ins-h"><div class="xs muted">Flow</div><h3 style="font-size:15px">${esc(b.d.name)}</h3></div><div class="ins-b">
      <div class="field"><label class="label" for="fb-desc">Description</label><textarea class="textarea" id="fb-desc" rows="3" data-in="fbDesc">${esc(b.d.desc || '')}</textarea></div>
      <dl class="kv"><dt>Trigger</dt><dd>${ic(TRIG[b.d.trigger.kind][0], 'sm muted')} <code>${esc(b.d.trigger.name)}</code></dd><dt>Retries</dt><dd>${b.d.settings.retries}, exponential backoff</dd><dt>Timeout</dt><dd>${b.d.settings.timeout} min</dd><dt>Concurrency</dt><dd>${b.d.settings.concurrency} runs</dd><dt>Idempotency</dt><dd class="mono xs">${esc(b.d.settings.idem)}</dd></dl>
      <button class="btn outline sm mt8" data-a="fbSettings">${ic('sliders-horizontal', 'sm')} Edit settings</button>
      <div class="sep"></div><div class="grid g2" style="gap:8px"><div class="card flat"><div class="card-c" style="padding:10px 12px"><div class="xs muted">Runs, 24h</div><div style="font-weight:600;font-size:18px">${fmtNum(s.n)}</div></div></div><div class="card flat"><div class="card-c" style="padding:10px 12px"><div class="xs muted">Success</div><div style="font-weight:600;font-size:18px">${s.rate == null ? '–' : (s.rate * 100).toFixed(0) + '%'}</div></div></div></div>
      <h4 class="mt16 mb8" style="font-size:13px">Recent runs</h4>${recent.length ? recent.map(r => `<a class="list-item" href="#run-${r.id}" style="text-decoration:none;padding:6px 0">${badge(r.status)}<span class="mono xs grow trunc">${r.id}</span><span class="xs muted">${fmtAgo(r.startedAt)}</span></a>`).join('') : '<p class="small muted">No runs yet. Use Test run to try the draft.</p>'}
      <div class="sep"></div><p class="xs muted">Select a step to edit it. Shortcuts: ⌘S save draft, ⌘Z undo, ⌘D duplicate, Delete removes.</p></div>`; return; }
  const m = NT[n.type], c = n.cfg, ws = S.ws;
  const issues = b.issues.filter(i => i.node === n.id);
  const F = (k, label, inner, hint) => `<div class="field"><label class="label" for="fi-${k}">${label}</label>${inner}${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  const inp = (k, v, mono, ph) => `<input class="input sm${mono ? ' mono' : ''}" id="fi-${k}" data-in="fbCfg" data-k="${k}" value="${esc(v ?? '')}" placeholder="${esc(ph || '')}">`;
  const sel = (k, opts, v) => `<select class="select sm" id="fi-${k}" data-ch="fbCfg" data-k="${k}">${opts.map(o => Array.isArray(o) ? opt(o[0], v, o[1]) : opt(o, v)).join('')}</select>`;
  const ta = (k, v, rows, mono) => `<textarea class="textarea${mono ? ' code' : ''}" id="fi-${k}" rows="${rows}" data-in="fbCfg" data-k="${k}" spellcheck="${!mono}">${esc(v ?? '')}</textarea>`;
  let body = '';
  switch (n.type) {
    case 'trigger': {
      body = F('kind', 'Starts when', sel('kind', [['contract', 'A contract is called'], ['event', 'An event is published'], ['webhook', 'A webhook is received'], ['schedule', 'A schedule fires']], c.kind));
      if (c.kind === 'contract') { const cs = inWs(S.d.contracts); const cur = cs.find(x => x.name === c.name); body += F('name', 'Contract', `<select class="select sm" id="fi-name" data-ch="fbTrigContract">${cs.map(x => opt(x.id, cur && cur.id, `${x.name} v${x.version}`)).join('')}</select>`, cur ? `${riskBadge(cur.risk)} Callable by ${cur.agents.length ? cur.agents.map(agentName).join(', ') : 'people and API keys only'}.` : 'Pick the contract agents will call.'); if (cur) body += `<div class="tbl-wrap mb16"><table class="tbl"><thead><tr><th>Field</th><th>Type</th></tr></thead><tbody>${cur.fields.map(([k, t, r]) => `<tr><td class="mono xs">${k}${r ? '<span class="down">*</span>' : ''}</td><td class="xs muted">${t}</td></tr>`).join('')}</tbody></table></div>`; }
      else if (c.kind === 'schedule') body += F('cron', 'Cron expression', inp('cron', c.cron, true, '0 7 * * *'), cronText(c.cron));
      else body += F('name', c.kind === 'webhook' ? 'Webhook event name' : 'Event name', inp('name', c.name, true, 'guest.checkout.late_request'), c.kind === 'webhook' ? `Endpoint: <span class="mono xs">https://hooks.weirlabs.ai/in/${S.ws}/${esc((c.name || '').replace(/\./g, '-'))}</span>` : 'Any flow, agent contract, webhook or API call that publishes this name starts the flow.');
      body += F('filter', 'Only when <span class="muted">(optional)</span>', inp('filter', c.filter, true, 'event.data.channel == "WhatsApp"'), 'An expression on the event. Unmatched events are recorded but do not start a run.');
      break; }
    case 'record': body = F('system', 'System', sel('system', ['PMS', 'Work orders', 'CRM', 'Finance'], c.system)) + F('op', 'Operation', sel('op', ['Get', 'Create', 'Update', 'Delete'], c.op)) + F('object', 'Object', inp('object', c.object)) + F('key', 'Record key', inp('key', c.key, true), 'Use {{event.data.field}} or {{steps["Step name"].field}}'); break;
    case 'http': body = F('method', 'Method', sel('method', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], c.method)) + F('url', 'URL', inp('url', c.url, true)) + F('conn', 'Connection', sel('conn', ['None', 'SMS gateway', 'Payments', 'PMS API'], c.conn), 'Stored credentials. Secrets are never exposed to the canvas or to agents.') + F('body', 'Body template', ta('body', c.body || '', 5, true)); break;
    case 'message': body = F('channel', 'Channel', sel('channel', ['Same as conversation', 'WhatsApp', 'SMS', 'Email', 'Web chat'], c.channel)) + F('to', 'To', inp('to', c.to, true)) + F('template', 'Message', ta('template', c.template, 4)); break;
    case 'code': body = F('code', 'TypeScript', ta('code', c.code, 12, true), 'Runs in a V8 isolate: 128 MB, 10 s, no network except stored connections. Return value is checkpointed.'); break;
    case 'agent': { const ags = inWs(S.d.agents); const a = ags.find(x => x.id === c.agent); const prov = a && provs().find(p => p.id === a.provider);
      body = F('agent', 'Agent', `<select class="select sm" id="fi-agent" data-ch="fbCfg" data-k="agent"><option value="">Choose an agent</option>${ags.map(x => opt(x.id, c.agent, `${x.name} · ${x.model}`)).join('')}</select>`, a ? `${esc(providerName(a.provider))} ${prov && prov.status !== 'connected' ? '<span class="down">(provider not connected)</span>' : ''} · knowledge: ${a.knowledge.length} sources · <a class="link" href="#agent-${a.id}">open agent</a>` : '')
        + F('task', 'Instruction for this step', ta('task', c.task, 4)) + F('outcomes', 'Allowed decisions', inp('outcomes', (c.outcomes || []).map(o => o[0]).join(', '), true), 'Comma separated. The agent must return one; output is schema-validated before the checkpoint.'); break; }
    case 'knowledge': body = `<fieldset style="border:0;padding:0;margin:0 0 14px"><legend class="label">Sources</legend>${inWs(S.d.knowledge).map(k => `<label class="check small mb8" style="display:flex"><input type="checkbox" data-ch="fbKs" value="${k.id}" ${(c.sources || []).includes(k.id) ? 'checked' : ''}> ${esc(k.name)}</label>`).join('') || '<p class="small muted">No knowledge sources in this workspace.</p>'}</fieldset>` + F('query', 'Query', inp('query', c.query, true)) + F('topK', 'Chunks to return', `<input class="input sm" type="number" min="1" max="20" id="fi-topK" data-in="fbCfg" data-k="topK" value="${c.topK || 3}">`); break;
    case 'condition': { const ups = upstream(n.id).map(id => b.d.nodes.find(x => x.id === id)).filter(x => x && x.type !== 'trigger');
      body = F('src', 'When the output of', `<select class="select sm" id="fi-src" data-ch="fbCfg" data-k="src"><option value="">Choose a step</option>${ups.map(x => opt(x.id, c.src, x.name)).join('')}</select>`, ups.length ? 'Only steps that run before this one are listed.' : 'Connect a step above this condition first.') + F('field', 'Field', inp('field', c.field, true)) + F('equals', 'Equals', inp('equals', c.equals, true));
      const s = b.d.nodes.find(x => x.id === c.src); if (s && s.type === 'agent') body += `<p class="xs muted mb16">Possible values: ${(s.cfg.outcomes || []).map(o => `<code>${esc(o[0])}</code>`).join(', ')}</p>`;
      body += `<pre class="json">steps["${esc(s ? s.name : '?')}"].${esc(c.field)} == "${esc(c.equals)}"</pre>`; break; }
    case 'delay': body = F('duration', 'Wait for', inp('duration', c.duration, true, '15m, 2h, until arrival - 3d'), 'Durable: survives deploys and restarts. Compressed to 8 seconds in this prototype.'); break;
    case 'wait': body = F('event', 'Event to wait for', inp('event', c.event, true, 'maintenance.dispatch.confirmed')) + F('match', 'Match on', sel('match', [['correlationId', 'Same correlation ID'], ['data.workOrderId', 'data.workOrderId'], ['data.reservationId', 'data.reservationId']], c.match)) + F('timeout', 'Time out after', sel('timeout', ['5 min', '30 min', '2 hours', '24 hours'], c.timeout), 'This is how agents and flows await each other’s replies.'); break;
    case 'approval': body = F('title', 'Title in the inbox', inp('title', c.title)) + F('role', 'Who can decide', sel('role', ['Approver', 'Admin', 'Owner'], c.role)) + F('sla', 'SLA', sel('sla', ['15 min', '1 hour', '4 hours', '24 hours'], c.sla)) + `<div class="alert info small">${ic('inbox')}<div>Appears in the in-platform approvals inbox with the agent’s recommendation. Both branches are optional; with no <code>rejected</code> branch the run ends as rejected.</div></div>`; break;
    case 'emit': { const names = [...new Set([...S.d.flows.filter(x => x.ws === ws).map(x => x.trigger.name), ...S.d.contracts.filter(x => x.ws === ws).map(x => x.name)])];
      const listeners = S.d.flows.filter(x => x.ws === ws && x.status === 'active' && (x.trigger.name === c.event)).map(x => x.name).concat(S.d.agents.filter(a => a.ws === ws && a.subscribes.includes(c.event)).map(a => a.name + ' (agent)'));
      body = F('event', 'Event name', `<input class="input sm mono" id="fi-event" list="emit-list" data-in="fbCfg" data-k="event" value="${esc(c.event)}"><datalist id="emit-list">${names.map(x => `<option value="${esc(x)}">`).join('')}</datalist>`, listeners.length ? `Will trigger: ${listeners.map(esc).join(', ')}` : 'Nothing listens to this event yet.') + F('topic', 'Topic <span class="muted">(added to payload)</span>', inp('topic', c.topic, true)) + `<p class="xs muted">Carries the run’s correlation ID and adds 1 to the hop count, so the gateway can stop loops.</p>`; break; }
  }
  el.innerHTML = `<div class="ins-h"><div class="row between"><span class="row gap4"><span class="ni t-${m.cat}" style="width:24px;height:24px;border-radius:6px;display:inline-grid;place-items:center">${ic(m.icon, 'sm')}</span><span class="xs muted">${esc(m.label)} · ${n.id}</span></span><span class="row gap4">${n.type !== 'trigger' ? `<button class="btn ghost icon xs" data-a="fbDupNode" aria-label="Duplicate step" title="Duplicate (⌘D)">${ic('copy', 'sm')}</button><button class="btn ghost icon xs" data-a="fbDelNode" aria-label="Delete step" title="Delete">${ic('trash-2', 'sm')}</button>` : ''}<button class="btn ghost icon xs" data-a="fbDeselect" aria-label="Close inspector">${ic('x', 'sm')}</button></span></div>
    <input class="input mt8" style="font-weight:600" value="${esc(n.name)}" data-in="fbNodeName" aria-label="Step name"></div>
    <div class="ins-b">${issues.map(i => `<div class="alert ${i.level === 'error' ? 'bad' : 'warn'} mb8 small">${ic(i.level === 'error' ? 'circle-x' : 'triangle-alert')}<div>${esc(i.msg)}</div></div>`).join('')}${body}
    ${['record', 'http', 'message', 'code', 'agent'].includes(n.type) ? `<div class="sep"></div>${F('retries', 'Retries for this step', `<input class="input sm" type="number" min="0" max="10" id="fi-retries" data-in="fbCfg" data-k="retries" value="${c.retries ?? ''}" placeholder="Flow default (${b.d.settings.retries})">`)}` : ''}</div>`;
}
function cronText(c) { const p = String(c || '').trim().split(/\s+/); if (p.length !== 5) return '<span class="down">Needs 5 fields</span>'; if (p[2] === '*' && p[3] === '*' && /^\d+$/.test(p[0]) && /^\d+$/.test(p[1])) return `Every ${p[4] === '*' ? 'day' : p[4] === '1-5' ? 'weekday' : 'week (' + esc(p[4]) + ')'} at ${pad(p[1])}:${pad(p[0])}`; return 'Custom schedule'; }
function upstream(id) { const b = fb(); const out = new Set(); const st = [id]; while (st.length) { const x = st.pop(); b.d.edges.filter(e => e.to === x).forEach(e => { if (!out.has(e.from)) { out.add(e.from); st.push(e.from); } }); } return [...out]; }
A.fbDeselect = () => { fb().sel = null; fbCanvas(); fbIns(); };
A.fbDesc = el => { const b = fb(); b.d.desc = el.value; b.dirty = true; if (!$('#fb-bar .b-warning')) fbBar(); };
let _histT = 0;
function softPush() { if (Date.now() - _histT > 1200) fbPush(); _histT = Date.now(); }
A.fbNodeName = el => { const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); if (!n) return; softPush(); n.name = el.value; b.dirty = true; const ne = $(`[data-node="${n.id}"] .node-t`); if (ne) ne.textContent = el.value; if (!$('#fb-bar .b-warning')) fbBar(); };
A.fbCfg = el => {
  const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); if (!n) return; softPush(); const k = el.dataset.k; let v = el.value;
  if (k === 'outcomes') n.cfg.outcomes = v.split(',').map(s => s.trim()).filter(Boolean).map((o, i, arr) => [o, Math.round(100 / arr.length)]);
  else if (k === 'topK' || k === 'retries') n.cfg[k] = v === '' ? undefined : clamp(parseInt(v) || 0, 0, 20);
  else n.cfg[k] = v;
  if (n.type === 'trigger') { b.d.trigger[k === 'kind' ? 'kind' : k] = n.cfg[k]; if (k === 'kind') { n.cfg.name = b.d.trigger.name = v === 'schedule' ? 'schedule.' + slugify(b.d.name).replace(/-/g, '_') : v === 'contract' ? ((inWs(S.d.contracts)[0] || {}).name || '') : ''; b.d.trigger.contract = v === 'contract' ? (inWs(S.d.contracts)[0] || {}).id : null; if (v === 'schedule') n.cfg.cron = b.d.trigger.cron = '0 7 * * *'; } n.name = `${TRIG[n.cfg.kind][1]}: ${n.cfg.kind === 'schedule' ? n.cfg.cron : n.cfg.name}`; }
  b.dirty = true;
  const nb = $(`[data-node="${n.id}"] .node-b`); if (nb) { nb.textContent = nodeSummary(n); nb.title = nodeSummary(n); }
  if (el.tagName === 'SELECT' || n.type === 'trigger' && k === 'kind') { fbCanvas(); fbIns(); }
  else if (n.type === 'trigger') { const t = $(`[data-node="${n.id}"] .node-t`); if (t) t.textContent = n.name; }
  if (!$('#fb-bar .b-warning')) fbBar();
};
A.fbTrigContract = el => { const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); const c = S.d.contracts.find(x => x.id === el.value); fbMut(() => { n.cfg.name = c.name; b.d.trigger = { kind: 'contract', name: c.name, contract: c.id }; n.name = 'Contract: ' + c.name; }); };
A.fbKs = el => { const b = fb(); const n = b.d.nodes.find(x => x.id === b.sel); softPush(); const s = new Set(n.cfg.sources || []); el.checked ? s.add(el.value) : s.delete(el.value); n.cfg.sources = [...s]; b.dirty = true; fbCanvas(); fbBar(); };

/* Validate, test, publish, versions, settings */
function validateFlow(d) {
  const iss = []; const add = (level, msg, node) => iss.push({ level, msg, node });
  const trig = d.nodes.filter(n => n.type === 'trigger'); if (trig.length !== 1) add('error', 'A flow needs exactly one trigger.');
  const t = trig[0];
  if (t && !t.cfg.name && t.cfg.kind !== 'schedule') add('error', 'The trigger has no event or contract.', t.id);
  if (t && t.cfg.kind === 'schedule' && String(t.cfg.cron || '').trim().split(/\s+/).length !== 5) add('error', 'The cron expression needs 5 fields.', t.id);
  const reach = new Set(); if (t) { const st = [t.id]; while (st.length) { const x = st.pop(); if (reach.has(x)) continue; reach.add(x); d.edges.filter(e => e.from === x).forEach(e => st.push(e.to)); } }
  d.nodes.forEach(n => { if (!reach.has(n.id)) add('warning', `“${n.name}” is not connected to the trigger and will never run.`, n.id); });
  if (t && !d.edges.some(e => e.from === t.id)) add('error', 'Connect the trigger to the first step.', t.id);
  const contract = d.trigger.kind === 'contract' ? S.d.contracts.find(c => c.id === d.trigger.contract || c.name === d.trigger.name) : null;
  d.nodes.forEach(n => {
    const c = n.cfg || {};
    if (n.type === 'agent') { const a = S.d.agents.find(x => x.id === c.agent); if (!a) add('error', 'Choose an agent for this step.', n.id); else { const p = provs().find(x => x.id === a.provider); if (!p || p.status !== 'connected') add('error', `${a.name} uses ${providerName(a.provider)}, which is not connected.`, n.id); if (a.status !== 'active') add('warning', `${a.name} is paused.`, n.id); } if (!(c.outcomes || []).length) add('error', 'List at least one allowed decision.', n.id); }
    if (n.type === 'condition') { if (!c.src) add('error', 'Choose which step this condition reads.', n.id); else if (!upstreamOf(d, n.id).includes(c.src)) add('error', 'The condition reads a step that does not run before it.', n.id); if (!c.equals) add('error', 'Set the value to compare with.', n.id); ['true', 'false'].forEach(p => { if (!d.edges.some(e => e.from === n.id && e.port === p)) add('warning', `The ${p} branch is not connected; the run will end there.`, n.id); }); }
    if (n.type === 'approval' && !d.edges.some(e => e.from === n.id && e.port === 'approved')) add('error', 'Connect the approved branch.', n.id);
    if (n.type === 'emit') { if (!/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(c.event || '')) add('error', 'Emit needs a valid event name, e.g. guest.reply.requested', n.id); else if (c.event === d.trigger.name) add('error', 'This step emits the event that triggers this flow, which would loop.', n.id); }
    if (n.type === 'wait' && !/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(c.event || '')) add('error', 'Set the event to wait for.', n.id);
    if (n.type === 'http' && !/^https:\/\/\S+\.\S+/.test(c.url || '')) add('error', 'Use an https URL.', n.id);
    if (n.type === 'knowledge' && !(c.sources || []).length) add('warning', 'No knowledge sources selected.', n.id);
  });
  if (contract && contract.risk === 'high' && !d.nodes.some(n => n.type === 'approval' && reach.has(n.id))) add('error', `${contract.name} is high risk: add a human approval step before any side effect.`);
  const names = {}; d.nodes.forEach(n => { if (names[n.name]) add('warning', `Two steps are named “${n.name}”. Step names are durable checkpoint keys and must be unique.`, n.id); names[n.name] = 1; });
  return iss;
}
function upstreamOf(d, id) { const out = new Set(); const st = [id]; while (st.length) { const x = st.pop(); d.edges.filter(e => e.to === x).forEach(e => { if (!out.has(e.from)) { out.add(e.from); st.push(e.from); } }); } return [...out]; }
A.fbValidate = () => { const b = fb(); b.issues = validateFlow(b.d); fbCanvas(); fbIns(); fbBar();
  const e = b.issues.filter(i => i.level === 'error'), w = b.issues.filter(i => i.level === 'warning');
  if (!b.issues.length) { toast('No issues found', 'This flow is ready to publish.', 'ok'); return; }
  openDialog({ title: e.length ? `${plural(e.length, 'error')} to fix` : 'Ready, with warnings', desc: e.length ? 'Publishing is blocked until errors are fixed. Warnings are advisory.' : 'You can publish, but check these first.', body: issuesHtml(b.issues), footer: '<button class="btn" data-a="closeDialog">Close</button>' }); };
function issuesHtml(iss) { const b = fb(); return iss.map(i => { const n = i.node && b.d.nodes.find(x => x.id === i.node); return `<div class="alert ${i.level === 'error' ? 'bad' : 'warn'} mb8">${ic(i.level === 'error' ? 'circle-x' : 'triangle-alert')}<div class="grow"><div>${esc(i.msg)}</div>${n ? `<button class="link small mt8" data-a="fbFocus" data-id="${n.id}">Go to “${esc(n.name)}”</button>` : ''}</div></div>`; }).join(''); }
A.fbFocus = el => { closeDialog(); const b = fb(); b.view = 'canvas'; b.sel = el.dataset.id; fbBar(); fbMid(); fbIns(); setTimeout(() => { const n = $(`[data-node="${el.dataset.id}"]`); n && n.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }); }, 50); };
A.fbSave = () => { const b = fb(); b.savedAt = Date.now(); toast('Draft saved', b.dirty ? 'Unpublished changes are kept for your workspace. Publish to make them live.' : 'No changes since the last publish.', 'ok'); };
A.fbDiscard = () => { const f = fbFlow(); confirmDialog({ title: 'Discard unpublished changes?', desc: `The canvas goes back to ${f.version ? 'v' + f.version : 'the last saved state'}. This can’t be undone.`, confirm: 'Discard changes', danger: true, onConfirm: () => { delete S.ui.fbDrafts[f.id]; rerender(); toast('Changes discarded', '', 'ok'); } }); };
function samplePayload(d) {
  const c = d.trigger.kind === 'contract' ? S.d.contracts.find(x => x.id === d.trigger.contract || x.name === d.trigger.name) : null; const g = GUESTS[0];
  if (c) { const o = {}; c.fields.forEach(([k, t, r, desc]) => { o[k] = t === 'number' ? 160 : t === 'enum' ? desc.split('|')[0].trim() : { reservationId: g[1], guestName: g[0], requestedTime: '12:30', unit: g[2], conversationId: 'conv_test_1', clientId: 'CL-2201', city: 'Amsterdam', moveIn: '2027-01-15' }[k] || 'Example ' + k; }); return o; }
  const m = { 'maintenance.dispatch.requested': { workOrderId: 'WO-5555', unit: g[2], category: 'heating', severity: 'urgent', conversationId: 'conv_test_1' }, 'guest.reply.requested': { topic: 'early_checkin', decision: 'approve_free', requestedTime: '12:30', guestName: g[0], reservationId: g[1], unit: g[2], conversationId: 'conv_test_1' }, 'pms.booking.created': { reservationId: 'AA-25901', guestName: g[0], unit: g[2], arrival: '12 Dec 2026', nights: 4 } };
  return m[d.trigger.name] || { reservationId: g[1], guestName: g[0] };
}
A.fbTest = () => {
  const b = fb(); const iss = validateFlow(b.d).filter(i => i.level === 'error'); const f = fbFlow();
  openDialog({ title: 'Test run', desc: `Runs the current ${b.dirty || f.status === 'draft' ? 'draft' : 'v' + f.version} with your payload. Test runs never fail randomly, do not publish emitted events, and are labelled “test” everywhere.`, wide: true,
    body: `${iss.length ? `<div class="alert warn mb16">${ic('triangle-alert')}<div><div class="alert-t">${plural(iss.length, 'error')} in the draft</div><p>The run may stop at a broken step. Validate to see them.</p></div></div>` : ''}<div class="field"><label class="label" for="tr-p">Trigger payload</label><textarea class="textarea code" rows="12" id="tr-p" spellcheck="false">${esc(JSON.stringify(samplePayload(b.d), null, 2))}</textarea><div class="err hidden" id="tr-err"></div></div>`,
    footer: `<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" data-a="fbTestGo">${ic('play')} Start test run</button>` });
};
A.fbTestGo = () => {
  const b = fb(), f = fbFlow(); const j = tryJSON($('#tr-p').value);
  if (!j.ok) { $('#tr-err').textContent = 'Not valid JSON: ' + j.err; $('#tr-err').classList.remove('hidden'); return; }
  const evt = { id: uid('evt'), ws: f.ws, ts: Date.now(), name: b.d.trigger.name, data: j.v, source: { kind: 'human', id: 'u1', label: S.session.name + ' (test)' }, correlationId: uid('cor'), causationId: null, hop: 0, status: 'accepted', reason: null, checks: [{ k: 'Test run', ok: true, d: 'Sent from the builder; gateway checks are simulated' }], runs: [], contract: b.d.trigger.contract || null, idem: null, test: true, meta: {} };
  S.d.events.push(evt);
  const run = startRun({ ...f, name: b.d.name }, evt, { snapshot: { nodes: clone(b.d.nodes), edges: clone(b.d.edges), settings: clone(b.d.settings) }, test: true });
  closeDialog(); toast('Test run started', `${run.id}. Watch it move across the canvas.`, 'ok', { label: 'Open run', fn: () => go('run-' + run.id) }); fbOverlay();
};
function diffSummary(f, d) {
  const old = new Map(f.nodes.map(n => [n.id, n])); const added = d.nodes.filter(n => !old.has(n.id)), removed = f.nodes.filter(n => !d.nodes.some(x => x.id === n.id));
  const changed = d.nodes.filter(n => old.has(n.id) && JSON.stringify({ ...n, x: 0, y: 0 }) !== JSON.stringify({ ...old.get(n.id), x: 0, y: 0 }));
  const moved = d.nodes.filter(n => old.has(n.id) && (n.x !== old.get(n.id).x || n.y !== old.get(n.id).y)).length;
  const edges = JSON.stringify(f.edges.map(e => e.from + e.to + e.port).sort()) !== JSON.stringify(d.edges.map(e => e.from + e.to + e.port).sort());
  return { added, removed, changed, moved, edges, meta: f.name !== d.name || f.desc !== d.desc || JSON.stringify(f.settings) !== JSON.stringify(d.settings) || JSON.stringify(f.trigger) !== JSON.stringify(d.trigger) };
}
A.fbPublish = () => {
  const b = fb(), f = fbFlow(); b.issues = validateFlow(b.d); fbCanvas(); fbIns(); fbBar();
  const errs = b.issues.filter(i => i.level === 'error');
  if (errs.length) { openDialog({ title: 'Fix errors before publishing', desc: 'Published versions are immutable, so they must be valid.', body: issuesHtml(errs), footer: '<button class="btn" data-a="closeDialog">Close</button>' }); return; }
  const df = diffSummary(f, b.d); const nv = f.version + 1; const act = S.d.runs.filter(r => r.flowId === f.id && isActive(r)).length;
  const lines = [...df.added.map(n => `<li><span class="up">Added</span> ${esc(n.name)}</li>`), ...df.removed.map(n => `<li><span class="down">Removed</span> ${esc(n.name)}</li>`), ...df.changed.map(n => `<li>Changed ${esc(n.name)}</li>`), df.edges ? '<li>Connections changed</li>' : '', df.moved ? `<li class="muted">Moved ${plural(df.moved, 'step')} on the canvas</li>` : '', df.meta ? '<li>Name, description, trigger or settings changed</li>' : ''].filter(Boolean);
  const warns = b.issues.filter(i => i.level === 'warning');
  openDialog({ title: `Publish v${nv}`, desc: `${f.status === 'draft' ? 'This makes the flow active: matching events will start runs.' : `New runs use v${nv}. ${act ? `${plural(act, 'run')} in flight stay pinned to v${f.version}.` : 'No runs are in flight.'}`}`,
    body: `<h4 class="mb8" style="font-size:13.5px">Changes</h4><ul class="small" style="margin:0 0 16px;padding-left:18px;line-height:1.8">${lines.join('') || '<li class="muted">No changes to steps</li>'}</ul>${warns.length ? `<div class="alert warn mb16">${ic('triangle-alert')}<div>${plural(warns.length, 'warning')}: ${esc(warns.map(w => w.msg).join(' '))}</div></div>` : ''}<div class="field"><label class="label" for="pub-n">Change note</label><textarea class="textarea" id="pub-n" rows="2" placeholder="What changed and why. Shown in version history and on the ledger."></textarea><div class="err hidden" id="pub-err">Add a short change note.</div></div>`,
    footer: `<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" data-a="fbPublishGo">${ic('upload')} Publish v${nv}</button>` });
};
A.fbPublishGo = () => {
  const note = $('#pub-n').value.trim(); if (note.length < 3) { $('#pub-err').classList.remove('hidden'); $('#pub-n').focus(); return; }
  const b = fb(), f = fbFlow();
  f.versions.forEach(v => { if (!v.def && v.v === f.version) v.def = { nodes: clone(f.nodes), edges: clone(f.edges), settings: clone(f.settings), trigger: clone(f.trigger), name: f.name, desc: f.desc }; });
  Object.assign(f, { name: b.d.name, desc: b.d.desc, trigger: clone(b.d.trigger), settings: clone(b.d.settings), nodes: clone(b.d.nodes), edges: clone(b.d.edges) });
  f.version++; f.status = f.status === 'paused' ? 'paused' : 'active'; f.updated = Date.now();
  f.versions.unshift({ v: f.version, at: Date.now(), by: S.session.name, note, def: { nodes: clone(f.nodes), edges: clone(f.edges), settings: clone(f.settings), trigger: clone(f.trigger), name: f.name, desc: f.desc } });
  ledger(f.ws, 'flow.published', { kind: 'human', id: 'u1', label: S.session.name }, { kind: 'flow', id: f.id }, `${f.name} v${f.version} published by ${S.session.name}: ${note}`, { version: f.version, nodes: f.nodes.length, definitionHash: hash(JSON.stringify({ n: f.nodes, e: f.edges })) });
  b.dirty = false; b.hist = []; b.fut = []; closeDialog(); fbBar(); toast(`v${f.version} is live`, 'New runs use this version. The publish is recorded on the ledger.', 'ok');
};
A.fbVersions = () => {
  const f = fbFlow();
  openSheet({ title: 'Version history', sub: `${esc(f.name)} · runs pin to the version they started on`, body: f.versions.length ? f.versions.map((v, i) => { const runs = S.d.runs.filter(r => r.flowId === f.id && r.flowVersion === v.v).length; return `<div class="list-item" style="align-items:flex-start"><span class="badge ${i === 0 ? 'b-success' : 'b-outline'}">v${v.v}</span><div class="grow"><div style="font-weight:500">${esc(v.note)}</div><div class="xs muted">${esc(v.by)} · ${fmtDT(v.at)} · ${plural(runs, 'run')} in the demo window</div></div>${i === 0 ? '<span class="badge b-secondary">Live</span>' : v.def ? `<button class="btn outline xs" data-a="fbRestore" data-v="${v.v}">Restore to draft</button>` : '<span class="xs muted" title="Seeded history: definition archived">Archived</span>'}</div>`; }).join('') : empty('history', 'Not published yet', 'Publish the draft to create v1.') });
};
A.fbRestore = el => { const f = fbFlow(); const v = f.versions.find(x => x.v === +el.dataset.v); if (!v || !v.def) return; closeSheet(); fbMut(() => { const b = fb(); b.d = clone(v.def); b.sel = null; }); toast(`v${v.v} restored as a draft`, 'Publish to make it live again as a new version.', 'ok'); };
A.fbSettings = () => {
  const s = fb().d.settings;
  openDialog({ title: 'Flow settings', desc: 'Applies to every run of this flow. Saved into the draft; publish to make live.', body: `<form id="fs-f" data-submit="fbSettingsGo"><div class="grid g2"><div class="field"><label class="label" for="fs-r">Retries per step</label><input class="input" type="number" min="0" max="10" id="fs-r" value="${s.retries}"><div class="hint">Exponential backoff from 1 s</div></div><div class="field"><label class="label" for="fs-t">Run timeout (minutes)</label><input class="input" type="number" min="1" id="fs-t" value="${s.timeout}"></div><div class="field"><label class="label" for="fs-c">Concurrency limit</label><input class="input" type="number" min="1" max="1000" id="fs-c" value="${s.concurrency}"><div class="hint">Extra runs queue</div></div><div class="field"><label class="label" for="fs-o">On failure</label><select class="select" id="fs-o"><option>Notify workspace admins</option><option>Notify flow owner only</option><option>Do nothing</option></select></div></div><div class="field"><label class="label" for="fs-i">Idempotency key</label><input class="input mono" id="fs-i" value="${esc(s.idem)}"><div class="hint">Expression evaluated on the trigger event. Duplicate keys within the policy window are dropped.</div></div></form>`, footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" type="submit" form="fs-f">Save to draft</button>' });
};
A.fbSettingsGo = () => { const r = +$('#fs-r').value, t = +$('#fs-t').value, c = +$('#fs-c').value, i = $('#fs-i').value.trim(); if (!(r >= 0 && r <= 10) || !(t >= 1) || !(c >= 1) || !i) { toast('Check the values', 'Retries 0 to 10, timeout and concurrency at least 1, and an idempotency key.', 'bad'); return; } fbMut(() => { fb().d.settings = { retries: r, timeout: t, concurrency: c, idem: i }; }, { noCanvas: true }); closeDialog(); toast('Settings saved to draft', '', 'ok'); };

/* SDK code generation */
const camel = s => { const w = String(s).replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/); return w.map((x, i) => i ? x[0].toUpperCase() + x.slice(1).toLowerCase() : x.toLowerCase()).join('') || 'step'; };
function genCode(d, f) {
  const L = []; const p = (ind, s) => L.push('  '.repeat(ind) + s);
  const t = d.trigger; const trig = t.kind === 'contract' ? `contract("${t.name}")` : t.kind === 'schedule' ? `cron("${t.cron}")` : t.kind === 'webhook' ? `webhook("${t.name}")` : `event("${t.name}")`;
  p(0, 'import { flow, contract, event, webhook, cron } from "@weir/sdk";'); p(0, '');
  p(0, `// ${d.name} · ${f.version ? 'v' + f.version + (fb().dirty ? ' + unpublished changes' : '') : 'draft'}`); if (d.desc) p(0, `// ${d.desc}`);
  p(0, 'export default flow({'); p(1, `id: "${f.id}",`); p(1, `name: "${d.name}",`); p(1, `trigger: ${trig},`); p(1, `retries: ${d.settings.retries},`); p(1, `timeout: "${d.settings.timeout}m",`); p(1, `concurrency: ${d.settings.concurrency},`); p(1, `idempotencyKey: (event) => ${d.settings.idem.replace(/event\./g, 'event.')},`); p(0, '}, async ({ event, step }) => {');
  const tn = d.nodes.find(n => n.type === 'trigger'); const vars = {};
  const gen = (id, ind, path) => {
    if (!id) return; if (path.includes(id)) { p(ind, `// loops back to "${(d.nodes.find(n => n.id === id) || {}).name}"`); return; }
    const n = d.nodes.find(x => x.id === id); if (!n) return; const c = n.cfg || {}; const v = vars[n.id] = camel(n.name); const nm = JSON.stringify(n.name); const np = [...path, id];
    const nextOut = port => (d.edges.find(e => e.from === n.id && e.port === port) || {}).to;
    switch (n.type) {
      case 'record': p(ind, `const ${v} = await step.record(${nm}, { system: "${c.system}", op: "${(c.op || '').toLowerCase()}", object: "${c.object}", key: ${tmplJs(c.key)} });`); break;
      case 'http': p(ind, `const ${v} = await step.http(${nm}, { method: "${c.method}", url: "${c.url}", connection: "${c.conn}" });`); break;
      case 'message': p(ind, `await step.message(${nm}, { channel: "${c.channel}", to: ${tmplJs(c.to)} });`); break;
      case 'code': p(ind, `const ${v} = await step.run(${nm}, async () => {`); String(c.code || '').split('\n').filter(l => !/export default|^\}$/.test(l.trim())).forEach(l => p(ind + 1, l.trim() ? l.replace(/^\s{0,2}/, '') : '')); p(ind, '});'); break;
      case 'agent': p(ind, `const ${v} = await step.agent(${nm}, {`); p(ind + 1, `agent: "${c.agent}", // ${agentName(c.agent)}`); p(ind + 1, `instruction: ${JSON.stringify(c.task || '')},`); p(ind + 1, `decisions: [${(c.outcomes || []).map(o => JSON.stringify(o[0])).join(', ')}],`); p(ind, '});'); break;
      case 'knowledge': p(ind, `const ${v} = await step.retrieve(${nm}, { sources: ${JSON.stringify(c.sources || [])}, query: ${tmplJs(c.query)}, topK: ${c.topK || 3} });`); break;
      case 'delay': p(ind, `await step.sleep(${nm}, "${c.duration}");`); break;
      case 'wait': p(ind, `const ${v} = await step.waitForEvent(${nm}, { event: "${c.event}", match: "${c.match}", timeout: "${c.timeout}" });`); break;
      case 'emit': p(ind, `await step.emit(${nm}, { name: "${c.event}", data: { ...event.data${c.topic ? `, topic: "${c.topic}"` : ''} } });`); break;
      case 'condition': { const s = d.nodes.find(x => x.id === c.src); p(ind, `if (${s ? vars[s.id] || camel(s.name) : 'undefined'}.${c.field} === ${JSON.stringify(c.equals)}) {`); gen(nextOut('true'), ind + 1, np); p(ind, '} else {'); gen(nextOut('false'), ind + 1, np); p(ind, '}'); return; }
      case 'approval': p(ind, `const ${v} = await step.approval(${nm}, { title: ${JSON.stringify(c.title || '')}, role: "${c.role}", sla: "${c.sla}" });`); p(ind, `if (${v}.approved) {`); gen(nextOut('approved'), ind + 1, np); p(ind, '} else {'); const r = nextOut('rejected'); if (r) gen(r, ind + 1, np); else p(ind + 1, 'return step.reject("Rejected by approver");'); p(ind, '}'); return;
    }
    gen(nextOut('out'), ind, np);
  };
  if (tn) gen((d.edges.find(e => e.from === tn.id) || {}).to, 1, [tn.id]);
  p(0, '});'); return L.join('\n');
}
const tmplJs = s => { const m = String(s || '').match(/^\{\{\s*(.+?)\s*\}\}$/); return m ? m[1] : JSON.stringify(s || ''); };
function hlCode(s) { return esc(s).replace(/(\/\/[^\n]*)|(&quot;(?:[^&]|&(?!quot;))*?&quot;)|\b(import|from|export|default|const|await|async|if|else|return)\b|\b(step|flow|contract|event|webhook|cron)\b(?=\.|\()/g, (m, cm, str, kw, fn) => cm ? `<span class="cc">${cm}</span>` : str ? `<span class="cs">${str}</span>` : kw ? `<span class="ck">${kw}</span>` : `<span class="cf">${fn}</span>`); }
