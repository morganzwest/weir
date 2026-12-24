/* Boot */
'use strict';
(function boot() {
  try { const th = store('theme'); if (th) document.documentElement.dataset.theme = th; } catch (e) { /* ignore */ }
  S.collapsed = !!store('collapsed');
  S.d = seedData();
  seedHistory();
  S.d.approvals.filter(a => a.status === 'pending').slice(-3).forEach(a => S.d.notifications.push({ id: uid('ntf'), ws: a.ws, ts: a.createdAt, title: 'Approval needed', desc: `${a.title} · ${a.flowName}`, href: 'approvals', icon: 'user-check', read: false }));
  S.d.events.filter(e => e.status === 'blocked').slice(-2).forEach(e => S.d.notifications.push({ id: uid('ntf'), ws: e.ws, ts: e.ts, title: 'Guardrail blocked an event', desc: `${e.name}: ${e.reason}`, href: 'events', icon: 'shield-alert', read: false }));
  S.d.notifications.sort((a, b) => b.ts - a.ts);
  route();
  setInterval(loop, 400);
  let sig = '';
  setInterval(() => {
    if (!S.session || AUTH.includes(S.route.name) || !SIM.dirty) return;
    SIM.dirty = false;
    const p = P[S.route.name];
    try { p && p.live && p.live(S.route); } catch (err) { console.error(err); }
    const s = [inWs(S.d.approvals).filter(a => a.status === 'pending').length, inWs(S.d.runs).filter(r => r.status === 'running' || r.status === 'waiting').length, S.d.notifications.filter(n => !n.read && n.ws === S.ws).length, S.live].join('|');
    if (s !== sig) { sig = s; if (!$('#sidebar')?.contains(document.activeElement)) renderSidebar(); if (!$('#topbar')?.contains(document.activeElement)) renderTopbar(); }
  }, 1000);
})();
