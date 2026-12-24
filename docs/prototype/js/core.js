/* Weir core: utilities, state, router, overlays, delegation */
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (n, c = '') => `<svg class="ic ${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${(window.ICONS || {})[n] || ''}</svg>`;
let _seq = 1000;
const uid = (p) => `${p}_${(++_seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const rnd = (a, b) => a + Math.random() * (b - a);
const rint = (a, b) => Math.floor(rnd(a, b + 1));
const pick = a => a[Math.floor(Math.random() * a.length)];
const wpick = a => { const t = a.reduce((s, x) => s + (x.w ?? 1), 0); let r = Math.random() * t; for (const x of a) { r -= (x.w ?? 1); if (r <= 0) return x; } return a[a.length - 1]; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pad = n => String(n).padStart(2, '0');
const fmtTime = t => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const fmtDate = t => { const d = new Date(t); return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
const fmtDT = t => `${fmtDate(t)}, ${fmtTime(t)}`;
const fmtAgo = t => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); if (s < 5) return 'just now'; if (s < 60) return `${s}s ago`; const m = Math.round(s / 60); if (m < 60) return `${m}m ago`; const h = Math.round(m / 60); if (h < 24) return `${h}h ago`; return `${Math.round(h / 24)}d ago`; };
const fmtDur = ms => { if (ms == null) return '–'; if (ms < 1000) return `${Math.round(ms)}ms`; const s = ms / 1000; if (s < 60) return `${s.toFixed(1)}s`; const m = Math.floor(s / 60); return `${m}m ${Math.round(s % 60)}s`; };
const fmtNum = n => Number(n || 0).toLocaleString('en-GB');
const gbp = n => '£' + Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gbp4 = n => '£' + Number(n || 0).toFixed(4);
const plural = (n, w, p) => `${fmtNum(n)} ${n === 1 ? w : (p || w + 's')}`;
const initials = n => String(n || '?').split(/\s+/).map(x => x[0]).join('').slice(0, 2).toUpperCase();
function hash(str) { // cyrb53, hex
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
function jsonHtml(v) {
  const s = JSON.stringify(v, null, 2) ?? 'null';
  return esc(s).replace(/(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g, (m, str, colon, bool, num) => {
    if (str) return colon ? `<span class="j-k">${str}</span>${colon}` : `<span class="j-s">${str}</span>`;
    if (bool) return `<span class="j-b">${bool}</span>`;
    if (num) return `<span class="j-n">${num}</span>`;
    return m;
  });
}
function tryJSON(s) { try { return { ok: true, v: JSON.parse(s) }; } catch (e) { return { ok: false, err: e.message }; } }
function store(k, v) { try { if (v === undefined) return JSON.parse(localStorage.getItem('weir.' + k)); localStorage.setItem('weir.' + k, JSON.stringify(v)); } catch (e) { return null; } }

/* ---------- State ---------- */
const S = {
  session: null, org: 'nqg', ws: 'arvel', live: true, collapsed: false,
  route: { name: 'login', id: null }, ui: {},
  d: null // data, filled by data.js
};
const P = {}; // pages
const A = {}; // actions
const inWs = arr => arr.filter(x => x.ws === S.ws);
const provs = () => S.d.providers.filter(p => p.org === S.org);
const mems = () => S.d.members.filter(m => m.org === S.org);
function seedTenant(orgId, keys = {}) { ['anthropic', 'openai', 'google', 'mistral', 'azure'].forEach(id => { const t = S.d.providers.find(p => p.id === id); const k = keys[id]; S.d.providers.push({ ...t, org: orgId, status: k ? 'connected' : 'disconnected', keyHint: k ? k.slice(0, 6) + '…' + k.slice(-4) : '', region: k ? 'EU data processing' : '', added: k ? Date.now() : null }); }); }
const ui = (k, def) => (S.ui[k] === undefined ? (S.ui[k] = typeof def === 'function' ? def() : def) : S.ui[k]);

/* ---------- Router ---------- */
const AUTH = ['login', 'signup', 'forgot', 'mfa'];
function parseHash() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (!h) return { name: S.session ? 'overview' : 'login', id: null };
  for (const k of ['run', 'flow', 'agent', 'contract']) if (h.startsWith(k + '-')) return { name: k, id: h.slice(k.length + 1) };
  return { name: h, id: null };
}
function go(h) { if (location.hash.slice(1) === h) route(); else location.hash = h; }
function route() {
  const r = parseHash();
  if (!S.session && !AUTH.includes(r.name)) { go('login'); return; }
  if (S.session && AUTH.includes(r.name) && r.name !== 'mfa') { go('overview'); return; }
  if (!P[r.name] && !AUTH.includes(r.name)) { r.name = 'notfound'; }
  S.route = r; closeAll();
  render(true);
}
window.addEventListener('hashchange', route);

/* ---------- Render ---------- */
let shellMounted = false;
function render(scrollTop) {
  const r = S.route, page = P[r.name];
  if (AUTH.includes(r.name)) { shellMounted = false; $('#app').innerHTML = page.render(r); page.mount && page.mount(r); document.title = page.title + ' · Weir'; return; }
  if (!shellMounted) { $('#app').innerHTML = shellHtml(); shellMounted = true; }
  renderChrome();
  const view = $('#view');
  view.className = 'view' + (page.full ? ' full' : '');
  $('#vs').style.overflow = page.full ? 'hidden' : 'auto';
  view.innerHTML = page.render(r);
  if (scrollTop) $('#vs').scrollTop = 0;
  page.mount && page.mount(r);
  document.title = (typeof page.title === 'function' ? page.title(r) : page.title) + ' · Weir';
}
function rerender() { const vs = $('#vs'); const t = vs ? vs.scrollTop : 0; render(false); if (vs) vs.scrollTop = t; }
function region(name) {
  const el = document.getElementById('r-' + name); const page = P[S.route.name];
  if (!el || !page || !page.regions || !page.regions[name]) return;
  el.innerHTML = page.regions[name](S.route);
}
const R = (name, r) => `<div id="r-${name}">${P[S.route.name].regions[name](r)}</div>`;

/* ---------- Shell ---------- */
const NAV = [
  { g: 'Monitor', items: [['overview', 'layout-dashboard', 'Overview'], ['events', 'zap', 'Events'], ['runs', 'play', 'Runs'], ['approvals', 'inbox', 'Approvals']] },
  { g: 'Build', items: [['flows', 'workflow', 'Flows'], ['agents', 'bot', 'Agents'], ['contracts', 'scroll-text', 'Contracts'], ['knowledge', 'book-open', 'Knowledge']] },
  { g: 'Govern', items: [['ledger', 'book-lock', 'Audit ledger'], ['guardrails', 'shield', 'Guardrails']] },
  { g: 'Platform', items: [['developers', 'code-xml', 'Developers'], ['settings', 'settings', 'Settings']] }
];
const NAV_PARENT = { run: 'runs', flow: 'flows', agent: 'agents', contract: 'contracts' };
function shellHtml() {
  return `<div class="shell${S.collapsed ? ' collapsed' : ''}" id="shell">
  <aside class="sidebar" id="sidebar" aria-label="Main navigation"></aside>
  <div class="main"><header class="topbar" id="topbar"></header>
  <div class="view-scroll" id="vs"><main id="view" class="view" tabindex="-1"></main></div></div></div>`;
}
function renderChrome() { renderSidebar(); renderTopbar(); }
function renderSidebar() {
  const sb = $('#sidebar'); if (!sb) return;
  const org = S.d.orgs.find(o => o.id === S.org), ws = S.d.workspaces.find(w => w.id === S.ws);
  const cur = NAV_PARENT[S.route.name] || S.route.name;
  const pend = inWs(S.d.approvals).filter(a => a.status === 'pending').length;
  const running = inWs(S.d.runs).filter(r => r.status === 'running' || r.status === 'waiting').length;
  const badge = { approvals: pend ? `<span class="sb-badge">${pend}</span>` : '', runs: running ? `<span class="sb-badge soft">${running}</span>` : '' };
  sb.innerHTML = `<div class="sb-top"><button class="org-btn" data-a="orgMenu" aria-label="Switch workspace or organisation">
    <span class="org-logo">${esc(initials(ws ? ws.name : org.name))}</span>
    <span class="org-meta grow" style="overflow:hidden"><span class="trunc" style="display:block;font-weight:600;font-size:14px">${esc(ws ? ws.name : 'No workspace')}</span><span class="trunc muted xs" style="display:block">${esc(org.name)} · ${esc(org.plan)}</span></span>
    <span class="org-meta">${ic('chevrons-up-down', 'muted')}</span></button></div>
  <nav class="sb-nav">${NAV.map(g => `<div class="sb-group"><div class="sb-label">${g.g}</div>${g.items.map(([k, i, l]) => `<a class="sb-item" href="#${k}" ${cur === k ? 'aria-current="page"' : ''} title="${l}">${ic(i)}<span class="sb-text">${l}</span>${badge[k] || ''}</a>`).join('')}</div>`).join('')}</nav>
  <div class="sb-foot"><button class="org-btn" data-a="userMenu" aria-label="Account menu"><span class="avatar">${esc(initials(S.session.name))}</span><span class="sb-text org-meta grow" style="overflow:hidden"><span class="trunc" style="display:block;font-weight:500;font-size:13.5px">${esc(S.session.name)}</span><span class="trunc muted xs" style="display:block">${esc(S.session.email)}</span></span><span class="org-meta">${ic('chevrons-up-down', 'muted')}</span></button></div>`;
}
function crumbs() {
  const p = P[S.route.name]; const c = p.crumbs ? p.crumbs(S.route) : [[null, typeof p.title === 'function' ? p.title(S.route) : p.title]];
  const ws = S.d.workspaces.find(w => w.id === S.ws);
  return `<nav class="crumbs" aria-label="Breadcrumb"><span class="hide-sm">${esc(ws ? ws.name : '')}</span>${c.map(([h, l], i) => `<span class="hide-sm" aria-hidden="true">/</span>${h && i < c.length - 1 ? `<a href="#${h}">${esc(l)}</a>` : `<span class="${i === c.length - 1 ? 'cur' : ''}">${esc(l)}</span>`}`).join('')}</nav>`;
}
function renderTopbar() {
  const tb = $('#topbar'); if (!tb) return;
  const unread = S.d.notifications.filter(n => !n.read && n.ws === S.ws).length;
  tb.innerHTML = `<button class="btn ghost icon sm" data-a="toggleSidebar" aria-label="Toggle sidebar">${ic('panel-left')}</button>
  <div style="width:1px;height:18px;background:var(--border)"></div>
  ${crumbs()}<div class="grow"></div>
  <button class="search-btn" data-a="cmdk" aria-label="Search and run commands">${ic('search')}<span class="sb-text">Search or jump to…</span><span class="kbd">⌘K</span></button>
  <button class="live-pill${S.live ? '' : ' off'}" data-a="toggleLive" aria-pressed="${S.live}" title="${S.live ? 'Live event simulation is running. Click to pause.' : 'Simulation paused. Click to resume.'}"><span class="dot ${S.live ? 'pulse' : ''}"></span><span class="sb-text">${S.live ? 'Live' : 'Paused'}</span></button>
  <button class="btn ghost icon sm" data-a="notifMenu" aria-label="Notifications${unread ? `, ${unread} unread` : ''}" style="position:relative">${ic('bell')}${unread ? `<span style="position:absolute;top:4px;right:5px;width:8px;height:8px;border-radius:50%;background:var(--destructive);border:2px solid var(--background)"></span>` : ''}</button>`;
}
A.toggleSidebar = () => {
  const sh = $('#shell');
  if (window.innerWidth <= 900) { sh.classList.toggle('mobile-open'); if (sh.classList.contains('mobile-open')) { const s = document.createElement('div'); s.className = 'scrim'; s.id = 'scrim'; s.onclick = () => { sh.classList.remove('mobile-open'); s.remove(); }; document.body.appendChild(s); } else $('#scrim')?.remove(); return; }
  S.collapsed = !S.collapsed; sh.classList.toggle('collapsed', S.collapsed); store('collapsed', S.collapsed);
};
window.addEventListener('hashchange', () => { $('#shell')?.classList.remove('mobile-open'); $('#scrim')?.remove(); });
A.toggleLive = () => { S.live = !S.live; renderTopbar(); toast(S.live ? 'Simulation resumed' : 'Simulation paused', S.live ? 'New events will flow in again.' : 'No new events will arrive until you resume. In-flight runs are frozen too.', 'inf'); };

/* ---------- Overlays ---------- */
let menuFns = [];
function closeMenu() { $('#menu')?.remove(); menuFns = []; }
function closeAll() { closeMenu(); closeDialog(); closeSheet(); closeCmdk(); }
function openMenu(anchor, items, opts = {}) {
  closeMenu(); menuFns = [];
  const html = items.map(it => {
    if (it.sep) return '<div class="menu-sep" role="separator"></div>';
    if (it.header) return `<div class="menu-label">${esc(it.header)}</div>`;
    if (it.html) return it.html;
    const i = menuFns.push(it.fn) - 1;
    return `<button class="menu-item${it.danger ? ' danger' : ''}" role="menuitem" data-mi="${i}">${it.icon ? ic(it.icon, 'muted') : ''}<span class="grow trunc">${esc(it.label)}</span>${it.check ? ic('check') : ''}${it.end ? `<span class="end muted xs">${esc(it.end)}</span>` : ''}</button>`;
  }).join('');
  const m = document.createElement('div'); m.className = 'menu'; m.id = 'menu'; m.setAttribute('role', 'menu'); m.innerHTML = html;
  if (opts.width) m.style.width = opts.width + 'px';
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
  let left = opts.alignRight ? r.right - mw : r.left, top = r.bottom + 4;
  if (left + mw > innerWidth - 8) left = innerWidth - mw - 8; if (left < 8) left = 8;
  if (top + mh > innerHeight - 8) top = Math.max(8, r.top - mh - 4);
  m.style.left = left + 'px'; m.style.top = top + 'px';
  m.querySelector('.menu-item')?.focus();
}
document.addEventListener('click', e => {
  const mi = e.target.closest('[data-mi]');
  if (mi) { const f = menuFns[+mi.dataset.mi]; closeMenu(); f && f(); return; }
  if (!e.target.closest('#menu')) closeMenu();
}, true);

let dialogOnClose = null;
function openDialog({ title, desc, body, footer, wide, onMount, onClose }) {
  closeDialog(); closeMenu();
  const ov = document.createElement('div'); ov.id = 'dlg';
  ov.innerHTML = `<div class="overlay" data-a="closeDialog"></div><div class="dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="dlg-t">
    <button class="btn ghost icon sm x-btn" data-a="closeDialog" aria-label="Close">${ic('x')}</button>
    <div class="dialog-h"><h2 id="dlg-t">${esc(title)}</h2>${desc ? `<p>${desc}</p>` : ''}</div>
    <div id="dlg-b">${body || ''}</div>${footer ? `<div class="dialog-f">${footer}</div>` : ''}</div>`;
  document.body.appendChild(ov); dialogOnClose = onClose || null;
  onMount && onMount($('#dlg .dialog'));
  setTimeout(() => { const f = $('#dlg .dialog [autofocus]') || $('#dlg .dialog input, #dlg .dialog textarea, #dlg .dialog select'); f && f.focus(); }, 30);
}
function closeDialog() { const d = $('#dlg'); if (d) { d.remove(); const f = dialogOnClose; dialogOnClose = null; f && f(); } }
A.closeDialog = closeDialog;
function confirmDialog({ title, desc, confirm = 'Confirm', danger, onConfirm, body = '' }) {
  openDialog({ title, desc, body, footer: `<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn ${danger ? 'destructive' : ''}" id="dlg-ok">${esc(confirm)}</button>`, onMount: d => { $('#dlg-ok', d).onclick = () => { const keep = onConfirm(); if (keep !== false) closeDialog(); }; } });
}
function openSheet({ title, sub, body, actions = '' }) {
  closeSheet(); closeMenu();
  const el = document.createElement('div'); el.id = 'sheet';
  el.innerHTML = `<div class="overlay" data-a="closeSheet"></div><aside class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-t">
    <div class="sheet-h"><button class="btn ghost icon sm x-btn" data-a="closeSheet" aria-label="Close">${ic('x')}</button>
    <h2 id="sheet-t" style="font-size:17px;padding-right:36px;overflow-wrap:anywhere">${title}</h2>${sub ? `<div class="muted small mt8">${sub}</div>` : ''}${actions ? `<div class="row wrap mt16">${actions}</div>` : ''}</div>
    <div class="sheet-b" id="sheet-b">${body}</div></aside>`;
  document.body.appendChild(el);
}
function closeSheet() { $('#sheet')?.remove(); S.ui.sheetFor = null; }
A.closeSheet = closeSheet;

function toast(title, desc = '', kind = 'ok', act) {
  let box = $('#toasts'); if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.id = 'toasts'; box.setAttribute('role', 'status'); box.setAttribute('aria-live', 'polite'); document.body.appendChild(box); }
  const t = document.createElement('div'); t.className = 'toast';
  const icn = { ok: ['circle-check', 'ok'], bad: ['circle-x', 'bad'], inf: ['info', 'inf'], warn: ['triangle-alert', 'bad'] }[kind] || ['info', 'inf'];
  t.innerHTML = `${ic(icn[0], icn[1])}<div class="grow"><div class="t">${esc(title)}</div>${desc ? `<div class="d">${esc(desc)}</div>` : ''}</div>${act ? `<button class="btn outline xs">${esc(act.label)}</button>` : ''}<button class="btn ghost icon xs" aria-label="Dismiss">${ic('x', 'sm')}</button>`;
  const btns = t.querySelectorAll('button');
  if (act) btns[0].onclick = () => { act.fn(); t.remove(); };
  btns[btns.length - 1].onclick = () => t.remove();
  box.appendChild(t); while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => t.remove(), act ? 7000 : 4200);
}
async function copy(text, what = 'Copied to clipboard') {
  try { await navigator.clipboard.writeText(text); toast(what, String(text).length > 60 ? '' : String(text)); }
  catch (e) { openDialog({ title: 'Copy manually', desc: 'Your browser blocked clipboard access in this frame. Select the text below and copy it.', body: `<textarea class="textarea code" rows="6" readonly>${esc(text)}</textarea>`, footer: '<button class="btn" data-a="closeDialog">Done</button>', onMount: d => { const ta = $('textarea', d); ta.focus(); ta.select(); } }); }
}
A.copy = el => copy(el.dataset.v, el.dataset.what || 'Copied to clipboard');

/* ---------- Command palette ---------- */
let cmdIdx = 0, cmdItems = [];
function cmdSource(q) {
  const out = []; const ql = q.toLowerCase().trim();
  const m = s => !ql || s.toLowerCase().includes(ql);
  NAV.forEach(g => g.items.forEach(([k, i, l]) => m(l) && out.push({ g: 'Pages', icon: i, label: l, fn: () => go(k) })));
  [['Send a test event', 'send', () => A.sendEvent()], ['Create a flow', 'plus', () => A.newFlow()], ['Create an agent', 'bot', () => A.newAgent()], ['Verify ledger integrity', 'shield-check', () => { go('ledger'); setTimeout(() => A.verifyLedger(), 200); }], ['Invite a team member', 'users', () => { S.ui.settingsTab = 'members'; go('settings'); setTimeout(() => A.invite(), 200); }], ['Toggle light/dark theme', 'moon', () => A.toggleTheme()], [S.live ? 'Pause live simulation' : 'Resume live simulation', S.live ? 'pause' : 'play', () => A.toggleLive()]].forEach(([l, i, f]) => m(l) && out.push({ g: 'Actions', icon: i, label: l, fn: f }));
  inWs(S.d.flows).forEach(f => m(f.name + ' ' + f.trigger.name) && out.push({ g: 'Flows', icon: 'workflow', label: f.name, end: 'v' + f.version, fn: () => go('flow-' + f.id) }));
  inWs(S.d.agents).forEach(a => m(a.name) && out.push({ g: 'Agents', icon: 'bot', label: a.name, end: a.model, fn: () => go('agent-' + a.id) }));
  inWs(S.d.contracts).forEach(c => m(c.name) && out.push({ g: 'Contracts', icon: 'scroll-text', label: c.name, end: 'v' + c.version, fn: () => go('contract-' + c.id) }));
  if (ql.length > 1) inWs(S.d.runs).filter(r => r.id.includes(ql) || r.correlationId.includes(ql) || flowName(r.flowId).toLowerCase().includes(ql)).slice(0, 6).forEach(r => out.push({ g: 'Runs', icon: 'play', label: `${flowName(r.flowId)}`, end: r.id, fn: () => go('run-' + r.id) }));
  if (ql.length > 1) inWs(S.d.events).filter(e => e.id.includes(ql) || e.name.includes(ql) || e.correlationId.includes(ql)).slice(0, 6).forEach(e => out.push({ g: 'Events', icon: 'zap', label: e.name, end: e.id, fn: () => { go('events'); setTimeout(() => A.openEvent({ dataset: { id: e.id } }), 150); } }));
  return out.slice(0, 40);
}
function drawCmd() {
  const q = $('#cmd-q').value; cmdItems = cmdSource(q); cmdIdx = clamp(cmdIdx, 0, Math.max(0, cmdItems.length - 1));
  let g = '';
  $('#cmd-list').innerHTML = cmdItems.length ? cmdItems.map((it, i) => { const h = it.g !== g ? `<div class="menu-label">${esc(it.g)}</div>` : ''; g = it.g; return `${h}<button class="cmdk-item" role="option" data-ci="${i}" aria-selected="${i === cmdIdx}">${ic(it.icon, 'muted')}<span class="trunc">${esc(it.label)}</span>${it.end ? `<span class="end mono">${esc(it.end)}</span>` : ''}</button>`; }).join('') : `<div class="muted small" style="padding:24px;text-align:center">No results for “${esc(q)}”.</div>`;
  $('#cmd-list [aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
}
A.cmdk = () => {
  if (!S.session) return; closeAll();
  const el = document.createElement('div'); el.id = 'cmdk';
  el.innerHTML = `<div class="overlay" data-a="closeCmdk"></div><div class="cmdk" role="dialog" aria-label="Command palette"><div class="cmdk-in">${ic('search', 'muted')}<input id="cmd-q" placeholder="Search pages, flows, agents, runs, events…" autocomplete="off" aria-label="Search"><span class="kbd">Esc</span></div><div class="cmdk-list" id="cmd-list" role="listbox"></div></div>`;
  document.body.appendChild(el); cmdIdx = 0; drawCmd();
  const q = $('#cmd-q'); q.focus();
  q.oninput = () => { cmdIdx = 0; drawCmd(); };
  q.onkeydown = e => {
    if (e.key === 'ArrowDown') { cmdIdx = Math.min(cmdIdx + 1, cmdItems.length - 1); drawCmd(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { cmdIdx = Math.max(cmdIdx - 1, 0); drawCmd(); e.preventDefault(); }
    else if (e.key === 'Enter') { const it = cmdItems[cmdIdx]; if (it) { closeCmdk(); it.fn(); } e.preventDefault(); }
  };
  $('#cmd-list').onclick = e => { const b = e.target.closest('[data-ci]'); if (b) { const it = cmdItems[+b.dataset.ci]; closeCmdk(); it.fn(); } };
};
function closeCmdk() { $('#cmdk')?.remove(); }
A.closeCmdk = closeCmdk;

/* ---------- Delegation ---------- */
document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]'); if (!el) return;
  if (el.tagName === 'A' && !el.getAttribute('href')?.startsWith('#')) return;
  const fn = A[el.dataset.a]; if (!fn) { console.warn('No action', el.dataset.a); return; }
  if (el.tagName === 'A' || el.tagName === 'BUTTON') e.preventDefault();
  fn(el, e);
});
document.addEventListener('input', e => { const el = e.target.closest('[data-in]'); if (el && A[el.dataset.in]) A[el.dataset.in](el, e); });
document.addEventListener('change', e => { const el = e.target.closest('[data-ch]'); if (el && A[el.dataset.ch]) A[el.dataset.ch](el, e); });
document.addEventListener('submit', e => { const f = e.target.closest('[data-submit]'); if (f) { e.preventDefault(); A[f.dataset.submit] && A[f.dataset.submit](f, e); } });
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#cmdk') ? closeCmdk() : A.cmdk(); return; }
  if (e.key === 'Escape') { if ($('#menu')) return closeMenu(); if ($('#cmdk')) return closeCmdk(); if ($('#dlg')) return closeDialog(); if ($('#sheet')) return closeSheet(); }
  if (e.target.closest('#menu') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { const items = $$('#menu .menu-item'); const i = items.indexOf(document.activeElement); const n = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]; n && n.focus(); e.preventDefault(); }
  const p = P[S.route.name]; if (p && p.onKey) p.onKey(e);
});
A.go = el => go(el.dataset.h);
A.setUi = el => { S.ui[el.dataset.k] = el.dataset.v; if (el.dataset.r) el.dataset.r.split(',').forEach(region); else rerender(); };

/* ---------- Shared UI helpers ---------- */
const STATUS = {
  running: ['b-info', 'loader-circle', 'Running', 'spin'], queued: ['b-secondary', 'clock', 'Queued'], waiting: ['b-warning', 'hourglass', 'Waiting'],
  completed: ['b-success', 'circle-check', 'Completed'], failed: ['b-danger', 'circle-x', 'Failed'], rejected: ['b-danger', 'ban', 'Rejected'], cancelled: ['b-secondary', 'ban', 'Cancelled'],
  accepted: ['b-success', 'check', 'Accepted'], blocked: ['b-danger', 'shield-alert', 'Blocked'], pending: ['b-warning', 'hourglass', 'Pending'], approved: ['b-success', 'circle-check', 'Approved'],
  retrying: ['b-warning', 'refresh-cw', 'Retrying', 'spin'], active: ['b-success', 'circle-dot', 'Active'], paused: ['b-secondary', 'pause', 'Paused'], draft: ['b-outline', 'pencil', 'Draft'],
  indexed: ['b-success', 'check', 'Indexed'], indexing: ['b-info', 'loader-circle', 'Indexing', 'spin'], connected: ['b-success', 'plug-zap', 'Connected'], disconnected: ['b-secondary', 'unplug', 'Not connected'],
  expired: ['b-secondary', 'clock', 'Expired'], revoked: ['b-secondary', 'ban', 'Revoked'], invited: ['b-outline', 'mail', 'Invited'], skipped: ['b-secondary', 'corner-down-right', 'Skipped']
};
const badge = (s, label) => { const d = STATUS[s] || ['b-secondary', 'circle', s]; return `<span class="badge ${d[0]}">${ic(d[1], d[3] || '')}${esc(label || d[2])}</span>`; };
const RISK = { low: 'b-success', medium: 'b-warning', high: 'b-danger' };
const riskBadge = r => `<span class="badge ${RISK[r]}">${esc(r[0].toUpperCase() + r.slice(1))} risk</span>`;
const empty = (icon, title, text, action = '') => `<div class="empty">${ic(icon)}<h3>${esc(title)}</h3><p>${text}</p>${action ? `<div class="mt8">${action}</div>` : ''}</div>`;
const pageHead = (title, desc, actions = '') => `<div class="page-h"><div><h1>${esc(title)}</h1>${desc ? `<p>${desc}</p>` : ''}</div><div class="row wrap">${actions}</div></div>`;
const tabsHtml = (key, items, cur, regions) => `<div class="tabs" role="tablist">${items.map(([v, l, n]) => `<button class="tab" role="tab" aria-selected="${cur === v}" data-a="setUi" data-k="${key}" data-v="${v}" ${regions ? `data-r="${regions}"` : ''}>${esc(l)}${n != null ? `<span class="count">${n}</span>` : ''}</button>`).join('')}</div>`;
const utabs = (key, items, cur) => `<div class="utabs" role="tablist">${items.map(([v, l]) => `<button class="utab" role="tab" aria-selected="${cur === v}" data-a="setUi" data-k="${key}" data-v="${v}">${l}</button>`).join('')}</div>`;
function sourceHtml(src) {
  if (!src) return '';
  if (src.kind === 'agent') { const a = S.d.agents.find(x => x.id === src.id); return `<span class="row gap4 nowrap"><span class="avatar sm agent">${ic('bot', 'sm')}</span><span class="trunc">${esc(a ? a.name : src.id)}</span></span>`; }
  const m = { flow: ['workflow', 'Flow'], webhook: ['webhook', 'Webhook'], schedule: ['calendar-clock', 'Schedule'], human: ['user', 'Person'], api: ['code', 'HTTP API'], channel: ['message-square', 'Channel'], mcp: ['plug', 'MCP'] }[src.kind] || ['circle', src.kind];
  return `<span class="row gap4 nowrap"><span class="avatar sm">${ic(m[0], 'sm')}</span><span class="trunc">${esc(src.label || m[1])}</span></span>`;
}
const flowName = id => (S.d.flows.find(f => f.id === id) || {}).name || 'Deleted flow';
const agentName = id => (S.d.agents.find(a => a.id === id) || {}).name || id;
