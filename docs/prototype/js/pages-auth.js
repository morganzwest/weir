/* Auth and onboarding */
'use strict';
function authArt() {
  return `<div class="auth-art" aria-hidden="false">
  <svg class="bg" viewBox="0 0 600 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs><pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#27272a"/></pattern></defs>
    <rect width="600" height="800" fill="url(#dots)"/>
    <g fill="none" stroke="#3f3f46" stroke-width="1.5">
      <path id="p1" d="M90 250 C 200 250, 220 400, 300 400"/><path id="p2" d="M90 400 L 300 400"/><path id="p3" d="M90 550 C 200 550, 220 400, 300 400"/>
      <path id="p4" d="M300 400 C 380 400, 400 300, 500 300"/><path id="p5" d="M300 400 C 380 400, 400 500, 500 500"/>
      <path id="p6" d="M500 500 C 560 560, 380 640, 300 600 C 230 565, 230 470, 300 400" stroke-dasharray="4 6"/>
    </g>
    <g>${[['p1', 0], ['p2', .8], ['p3', 1.6], ['p4', .4], ['p5', 1.2], ['p6', .2]].map(([p, d]) => `<circle r="4" fill="${p === 'p6' ? '#60a5fa' : '#fafafa'}"><animateMotion dur="${p === 'p6' ? 4 : 2.4}s" begin="${d}s" repeatCount="indefinite"><mpath href="#${p}"/></animateMotion></circle>`).join('')}</g>
    <g font-family="Geist, sans-serif" font-size="13" fill="#a1a1aa">
      <rect x="40" y="226" width="100" height="48" rx="10" fill="#18181b" stroke="#3f3f46"/><text x="90" y="255" text-anchor="middle" fill="#93c5fd">Agent</text>
      <rect x="40" y="376" width="100" height="48" rx="10" fill="#18181b" stroke="#3f3f46"/><text x="90" y="405" text-anchor="middle">Webhook</text>
      <rect x="40" y="526" width="100" height="48" rx="10" fill="#18181b" stroke="#3f3f46"/><text x="90" y="555" text-anchor="middle">Schedule</text>
      <rect x="240" y="370" width="120" height="60" rx="12" fill="#fafafa"/><text x="300" y="405" text-anchor="middle" fill="#09090b" font-weight="600">Gateway</text>
      <rect x="450" y="276" width="110" height="48" rx="10" fill="#18181b" stroke="#3f3f46"/><text x="505" y="305" text-anchor="middle">Flow</text>
      <rect x="450" y="476" width="110" height="48" rx="10" fill="#18181b" stroke="#3f3f46"/><text x="505" y="505" text-anchor="middle">Flow</text>
      <text x="395" y="580" text-anchor="middle" fill="#60a5fa">emits back to the bus</text>
    </g>
  </svg>
  <div class="brand">${ic('workflow', 'lg')} Weir</div>
  <blockquote>Agents trigger processes. Processes run durably. Every step lands on an append-only ledger you can verify.<footer>Event-driven automation for agentic teams</footer></blockquote>
  </div>`;
}
const authWrap = inner => `<div class="auth">${authArt()}<div class="auth-form">${inner}</div></div>`;

P.login = {
  title: 'Sign in',
  render() {
    const f = ui('login', () => ({ email: store('email') || 'morgan.west@nqg.example', pw: '', remember: true, show: false, err: {}, busy: false }));
    return authWrap(`<div class="auth-box"><h1>Sign in to Weir</h1><p class="sub">Use your work account to continue.</p>
      <form data-submit="login" novalidate>
        <div class="field"><label class="label" for="l-email">Work email</label><input class="input" id="l-email" type="email" autocomplete="email" value="${esc(f.email)}" aria-invalid="${!!f.err.email}" ${f.err.email ? 'aria-describedby="l-email-e"' : ''}>${f.err.email ? `<div class="err" id="l-email-e">${esc(f.err.email)}</div>` : ''}</div>
        <div class="field"><div class="row between"><label class="label" for="l-pw">Password</label><a href="#forgot" class="small muted" style="margin-bottom:6px">Forgot password?</a></div>
          <div style="position:relative"><input class="input" id="l-pw" type="${f.show ? 'text' : 'password'}" autocomplete="current-password" placeholder="At least 8 characters" aria-invalid="${!!f.err.pw}" style="padding-right:40px"><button type="button" class="btn ghost icon xs" style="position:absolute;right:5px;top:5px" data-a="togglePw" aria-label="${f.show ? 'Hide' : 'Show'} password">${ic(f.show ? 'eye-off' : 'eye', 'sm')}</button></div>
          ${f.err.pw ? `<div class="err">${esc(f.err.pw)}</div>` : ''}</div>
        <label class="check mb16"><input type="checkbox" id="l-rem" ${f.remember ? 'checked' : ''}> Keep me signed in on this device</label>
        <button class="btn block lg" type="submit" ${f.busy ? 'disabled' : ''}>${f.busy ? ic('loader-circle', 'spin') + ' Signing in…' : 'Sign in'}</button>
      </form>
      <div class="or">or continue with</div>
      <div class="grid g2"><button class="btn outline" data-a="ssoLogin">${ic('building-2')} SAML SSO</button><button class="btn outline" data-a="passkeyLogin">${ic('fingerprint')} Passkey</button></div>
      <p class="small muted mt24" style="text-align:center">New to Weir? <a href="#signup" class="link">Create an organisation</a></p>
      <div class="alert info mt24">${ic('info')}<div><div class="alert-t">Prototype sign-in</div><p>Any email and a password of 8 or more characters works. The next screen accepts any 6 digits.</p></div></div>
    </div>`);
  },
  mount() { setTimeout(() => $('#l-pw')?.focus(), 30); }
};
A.togglePw = () => { const f = S.ui.login; f.email = $('#l-email').value; const pw = $('#l-pw').value; f.show = !f.show; render(); $('#l-pw').value = pw; $('#l-pw').focus(); };
A.login = () => {
  const f = S.ui.login; f.email = $('#l-email').value.trim(); const pw = $('#l-pw').value; f.remember = $('#l-rem').checked; f.err = {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) f.err.email = 'Enter a valid work email address.';
  if (pw.length < 8) f.err.pw = 'Password must be at least 8 characters.';
  if (Object.keys(f.err).length) { render(); $(f.err.email ? '#l-email' : '#l-pw').focus(); if (!f.err.email) $('#l-pw').value = pw; return; }
  f.busy = true; render();
  setTimeout(() => { f.busy = false; if (f.remember) store('email', f.email); S.ui.pendingUser = f.email; go('mfa'); }, 700);
};
A.ssoLogin = () => openDialog({ title: 'Sign in with SAML SSO', desc: 'Enter your organisation’s domain. We’ll redirect you to your identity provider.', body: `<form data-submit="ssoGo" id="sso-f"><div class="field"><label class="label" for="sso-d">Organisation domain</label><input class="input" id="sso-d" placeholder="nqg.example" value="nqg.example"></div><div class="hint">Configured providers: Microsoft Entra ID (nqg.example).</div></form>`, footer: '<button class="btn outline" data-a="closeDialog">Cancel</button><button class="btn" form="sso-f" type="submit">Continue</button>' });
A.ssoGo = () => { const d = $('#sso-d').value.trim(); if (!d.includes('.')) { toast('Enter a domain', 'For example nqg.example', 'bad'); return; } closeDialog(); toast('Redirected to Microsoft Entra ID', 'Identity confirmed for ' + d, 'ok'); S.ui.pendingUser = 'morgan.west@' + d; setTimeout(() => finishLogin(), 500); };
A.passkeyLogin = () => { toast('Passkey verified', 'Signed in with the passkey on this device.', 'ok'); S.ui.pendingUser = store('email') || 'morgan.west@nqg.example'; setTimeout(() => finishLogin(), 400); };

P.mfa = {
  title: 'Two-factor authentication',
  render() {
    const m = ui('mfa', () => ({ recovery: false, err: '', busy: false }));
    return authWrap(`<div class="auth-box"><div style="display:grid;place-items:center;margin-bottom:12px"><span class="avatar lg">${ic('lock')}</span></div><h1>Check your authenticator</h1><p class="sub">Enter the 6-digit code for ${esc(S.ui.pendingUser || 'your account')}.</p>
      <form data-submit="mfa" novalidate>${m.recovery ? `<div class="field"><label class="label" for="rc">Recovery code</label><input class="input mono" id="rc" placeholder="xxxx-xxxx-xxxx" autocomplete="one-time-code"></div>` :
      `<div class="otp" style="justify-content:center;margin-bottom:8px" role="group" aria-label="6-digit code">${[0, 1, 2, 3, 4, 5].map(i => `<input class="input otp-i" inputmode="numeric" maxlength="1" aria-label="Digit ${i + 1}" data-i="${i}" autocomplete="${i ? 'off' : 'one-time-code'}">`).join('')}</div>`}
      ${m.err ? `<div class="err" style="text-align:center">${esc(m.err)}</div>` : ''}
      <label class="check mt16 mb16"><input type="checkbox" checked id="trust"> Trust this device for 30 days</label>
      <button class="btn block lg" type="submit" ${m.busy ? 'disabled' : ''}>${m.busy ? ic('loader-circle', 'spin') + ' Verifying…' : 'Verify'}</button></form>
      <div class="row between mt16 small"><button class="link muted" data-a="mfaToggle">${m.recovery ? 'Use authenticator code' : 'Use a recovery code'}</button><a href="#login" class="link muted" data-a="backToLogin">Back to sign in</a></div></div>`);
  },
  mount() {
    if (!S.ui.pendingUser) { go('login'); return; }
    const ins = $$('.otp-i'); ins[0] && ins[0].focus();
    ins.forEach((el, i) => {
      el.addEventListener('input', () => { el.value = el.value.replace(/\D/g, '').slice(-1); if (el.value && ins[i + 1]) ins[i + 1].focus(); if (ins.every(x => x.value)) A.mfa(); });
      el.addEventListener('keydown', e => { if (e.key === 'Backspace' && !el.value && ins[i - 1]) { ins[i - 1].focus(); ins[i - 1].value = ''; } });
      el.addEventListener('paste', e => { const t = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6); if (t.length) { e.preventDefault(); t.split('').forEach((c, j) => { if (ins[j]) ins[j].value = c; }); (ins[t.length] || ins[5]).focus(); if (t.length === 6) A.mfa(); } });
    });
    $('#rc')?.focus();
  }
};
A.mfaToggle = () => { S.ui.mfa.recovery = !S.ui.mfa.recovery; S.ui.mfa.err = ''; render(); };
A.backToLogin = () => { S.ui.pendingUser = null; go('login'); };
A.mfa = () => {
  const m = S.ui.mfa; if (m.busy) return;
  const code = m.recovery ? ($('#rc').value || '').trim() : $$('.otp-i').map(x => x.value).join('');
  if (m.recovery ? code.replace(/-/g, '').length < 12 : !/^\d{6}$/.test(code)) { m.err = m.recovery ? 'Recovery codes have 12 characters.' : 'Enter all 6 digits.'; render(); return; }
  m.busy = true; render(); setTimeout(() => { m.busy = false; finishLogin(); }, 600);
};
function finishLogin() {
  const email = S.ui.pendingUser || 'morgan.west@nqg.example';
  const mem = S.d.members.find(x => x.email === email);
  S.session = { name: mem ? mem.name : (S.ui.newName || email.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase())), email, role: mem ? mem.role : 'Owner' };
  S.ui.login = undefined; S.ui.mfa = undefined;
  if (!S.ui.newName) toast(`Welcome back, ${first(S.session.name)}`, 'Live events are streaming in from all three workspaces.', 'ok');
  go(S.ui.afterLogin || 'overview'); S.ui.afterLogin = null;
}
A.signOut = () => confirmDialog({ title: 'Sign out?', desc: 'You will need your password and authenticator code to sign back in.', confirm: 'Sign out', onConfirm: () => { S.session = null; S.ui.pendingUser = null; closeAll(); go('login'); } });

P.forgot = {
  title: 'Reset password',
  render() {
    const f = ui('forgot', () => ({ sent: false, email: '' }));
    return authWrap(`<div class="auth-box">${f.sent ? `<div style="display:grid;place-items:center;margin-bottom:12px"><span class="avatar lg">${ic('mail-check')}</span></div><h1>Check your email</h1><p class="sub">If an account exists for ${esc(f.email)}, a reset link is on its way. It expires in 30 minutes.</p><a class="btn block outline" href="#login" data-a="forgotBack">Back to sign in</a>`
      : `<h1>Reset your password</h1><p class="sub">We’ll email you a link to set a new password.</p><form data-submit="forgot" novalidate><div class="field"><label class="label" for="fg-e">Work email</label><input class="input" id="fg-e" type="email" autocomplete="email" value="${esc(store('email') || '')}">${f.err ? `<div class="err">${esc(f.err)}</div>` : ''}</div><button class="btn block lg" type="submit">Send reset link</button></form><p class="small muted mt16" style="text-align:center"><a class="link" href="#login">Back to sign in</a></p>`}</div>`);
  }
};
A.forgot = () => { const f = S.ui.forgot; const e = $('#fg-e').value.trim(); if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) { f.err = 'Enter a valid email address.'; render(); return; } f.email = e; f.sent = true; f.err = ''; render(); };
A.forgotBack = () => { S.ui.forgot = undefined; go('login'); };

/* Signup wizard */
P.signup = {
  title: 'Create organisation',
  render() {
    const w = ui('signup', () => ({ step: 1, name: '', email: '', pw: '', terms: false, org: '', slug: '', slugEdited: false, region: 'uk', size: '51-200', prov: { anthropic: true, openai: false, google: false, mistral: false }, keys: {}, invites: '', sample: true, err: {} }));
    const st = w.step, e = w.err;
    const fe = k => e[k] ? `<div class="err">${esc(e[k])}</div>` : '';
    const strength = pwStrength(w.pw);
    let body = '';
    if (st === 1) body = `<h1 style="text-align:left">Create your account</h1><p class="sub" style="text-align:left">You’ll be the owner of a new organisation.</p>
      <div class="field"><label class="label" for="su-name">Full name</label><input class="input" id="su-name" data-in="su" data-k="name" value="${esc(w.name)}" autocomplete="name" aria-invalid="${!!e.name}">${fe('name')}</div>
      <div class="field"><label class="label" for="su-email">Work email</label><input class="input" id="su-email" type="email" data-in="su" data-k="email" value="${esc(w.email)}" autocomplete="email" aria-invalid="${!!e.email}">${fe('email')}</div>
      <div class="field"><label class="label" for="su-pw">Password</label><input class="input" id="su-pw" type="password" data-in="su" data-k="pw" value="${esc(w.pw)}" autocomplete="new-password" aria-invalid="${!!e.pw}">
        <div class="row mt8" aria-live="polite"><div class="progress grow ${strength.s < 2 ? 'bad' : strength.s < 3 ? 'warn' : ''}" style="height:6px"><i id="pw-bar" style="width:${strength.s * 25}%"></i></div><span class="xs muted" id="pw-lbl" style="width:90px;text-align:right">${strength.l}</span></div>${fe('pw')}</div>
      <label class="check"><input type="checkbox" id="su-terms" ${w.terms ? 'checked' : ''}> <span>I agree to the <a class="link" href="#signup" data-a="showTerms">terms</a> and the data processing agreement</span></label>${fe('terms')}`;
    if (st === 2) body = `<h1 style="text-align:left">Your organisation</h1><p class="sub" style="text-align:left">Each organisation is an isolated tenant with its own data, keys and billing.</p>
      <div class="field"><label class="label" for="su-org">Organisation name</label><input class="input" id="su-org" data-in="suOrg" value="${esc(w.org)}" aria-invalid="${!!e.org}">${fe('org')}</div>
      <div class="field"><label class="label" for="su-slug">Workspace URL</label><div class="row" style="gap:0"><span class="input" style="width:auto;border-right:0;border-radius:6px 0 0 6px;display:flex;align-items:center;color:var(--muted-foreground);background:var(--muted)">weirlabs.ai/</span><input class="input" id="su-slug" data-in="suSlug" value="${esc(w.slug)}" style="border-radius:0 6px 6px 0" aria-invalid="${!!e.slug}"></div><div id="slug-st">${slugStatus(w.slug)}</div>${fe('slug')}</div>
      <fieldset style="border:0;padding:0;margin:0 0 14px"><legend class="label">Data region</legend>${[['uk', 'United Kingdom', 'London. Data never leaves the UK.'], ['eu', 'European Union', 'Frankfurt, with EU model routing.'], ['us', 'United States', 'Virginia.']].map(([v, l, d]) => `<label class="choice"><input type="radio" name="region" value="${v}" ${w.region === v ? 'checked' : ''} data-ch="suRegion"><span><strong style="font-weight:500">${l}</strong><br><span class="small muted">${d}</span></span></label>`).join('')}</fieldset>
      <div class="field"><label class="label" for="su-size">Company size</label><select class="select" id="su-size" data-ch="suSize">${['1-10', '11-50', '51-200', '201-1000', '1000+'].map(s => `<option ${w.size === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div>`;
    if (st === 3) body = `<h1 style="text-align:left">Connect model providers</h1><p class="sub" style="text-align:left">Bring your own keys. Agents can use any connected provider and you can switch per agent.</p>
      ${[['anthropic', 'Anthropic', 'sk-ant-'], ['openai', 'OpenAI', 'sk-'], ['google', 'Google Gemini', 'AIza'], ['mistral', 'Mistral', '']].map(([k, l, ph]) => `<div class="choice" style="display:block;cursor:default"><label class="check" style="width:100%"><input type="checkbox" data-ch="suProv" data-k="${k}" ${w.prov[k] ? 'checked' : ''}> <strong style="font-weight:500">${l}</strong></label>${w.prov[k] ? `<input class="input sm mt8 mono" placeholder="${ph}… (optional, add later)" data-in="suKey" data-k="${k}" value="${esc(w.keys[k] || '')}" aria-label="${l} API key">` : ''}</div>`).join('')}
      <p class="hint">Keys are encrypted with a per-tenant key and never shown again.</p>`;
    if (st === 4) body = `<h1 style="text-align:left">Invite your team</h1><p class="sub" style="text-align:left">They’ll get an email to join ${esc(w.org || 'your organisation')}.</p>
      <div class="field"><label class="label" for="su-inv">Email addresses</label><textarea class="textarea" id="su-inv" data-in="su" data-k="invites" rows="3" placeholder="name@company.com, another@company.com">${esc(w.invites)}</textarea>${fe('invites')}<div class="hint">Separate with commas or new lines. Everyone joins as Builder; change roles later.</div></div>
      <label class="choice" style="align-items:center"><input type="checkbox" class="switch" id="su-sample" ${w.sample ? 'checked' : ''} data-ch="suSample" style="margin:0"><span><strong style="font-weight:500">Open the sample organisation first</strong><br><span class="small muted">Explore a live hospitality setup with agents, flows and events before building your own.</span></span></label>`;
    return authWrap(`<div class="auth-box" style="max-width:440px"><div class="steps" aria-label="Step ${st} of 4">${[1, 2, 3, 4].map(i => `<i class="${i <= st ? 'on' : ''}"></i>`).join('')}</div><p class="xs muted mb8">Step ${st} of 4</p>
      <form data-submit="suNext" novalidate>${body}<div class="row between mt24">${st > 1 ? '<button type="button" class="btn outline" data-a="suBack">Back</button>' : '<a class="btn ghost" href="#login">Cancel</a>'}<button class="btn" type="submit">${st < 4 ? 'Continue' : 'Create organisation'}</button></div></form></div>`);
  }
};
function pwStrength(p) { let s = 0; if (p.length >= 8) s++; if (p.length >= 12) s++; if (/[A-Z]/.test(p) && /[a-z]/.test(p)) s++; if (/\d/.test(p) && /[^A-Za-z0-9]/.test(p)) s++; return { s, l: p ? ['Too short', 'Weak', 'Fair', 'Good', 'Strong'][s] : '' }; }
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
function slugStatus(s) { if (!s) return ''; if (S.d.orgs.some(o => o.slug === s)) return `<div class="err">${ic('circle-x', 'sm')} weirlabs.ai/${esc(s)} is taken</div>`; if (s.length < 3) return `<div class="err">At least 3 characters</div>`; return `<div class="hint" style="color:var(--success)">${ic('circle-check', 'sm')} Available</div>`; }
A.su = el => { const w = S.ui.signup; w[el.dataset.k] = el.value; if (el.dataset.k === 'pw') { const s = pwStrength(el.value); $('#pw-bar').style.width = s.s * 25 + '%'; $('#pw-lbl').textContent = s.l; $('#pw-bar').parentElement.className = 'progress grow ' + (s.s < 2 ? 'bad' : s.s < 3 ? 'warn' : ''); } };
A.suOrg = el => { const w = S.ui.signup; w.org = el.value; if (!w.slugEdited) { w.slug = slugify(el.value); $('#su-slug').value = w.slug; } $('#slug-st').innerHTML = slugStatus(w.slug); };
A.suSlug = el => { const w = S.ui.signup; w.slugEdited = true; w.slug = slugify(el.value); $('#slug-st').innerHTML = slugStatus(w.slug); };
A.suRegion = el => { S.ui.signup.region = el.value; };
A.suSize = el => { S.ui.signup.size = el.value; };
A.suProv = el => { const w = S.ui.signup; w.prov[el.dataset.k] = el.checked; render(); };
A.suKey = el => { S.ui.signup.keys[el.dataset.k] = el.value; };
A.suSample = el => { S.ui.signup.sample = el.checked; };
A.suBack = () => { S.ui.signup.step--; S.ui.signup.err = {}; render(); };
A.showTerms = () => openDialog({ title: 'Terms and data processing', body: '<p class="small muted">Prototype placeholder. Your organisation’s data, prompts and ledger entries are processed in the region you choose, encrypted at rest with per-tenant keys, and never used to train models. Model providers are your own sub-processors under your keys.</p>', footer: '<button class="btn" data-a="closeDialog">Close</button>' });
A.suNext = () => {
  const w = S.ui.signup; w.err = {}; const e = w.err;
  if (w.step === 1) { w.terms = $('#su-terms').checked; if (w.name.trim().length < 2) e.name = 'Enter your full name.'; if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(w.email)) e.email = 'Enter a valid work email.'; if (pwStrength(w.pw).s < 2) e.pw = 'Use at least 8 characters with a mix of letters, numbers or symbols.'; if (!w.terms) e.terms = 'You need to accept the terms to continue.'; }
  if (w.step === 2) { if (w.org.trim().length < 2) e.org = 'Enter your organisation name.'; if (w.slug.length < 3 || S.d.orgs.some(o => o.slug === w.slug)) e.slug = 'Choose an available URL.'; }
  if (w.step === 4) { const bad = w.invites.split(/[\s,]+/).filter(Boolean).filter(x => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)); if (bad.length) e.invites = `Check ${bad.join(', ')}`; }
  if (Object.keys(e).length) { render(); const firstErr = $('[aria-invalid=true]'); firstErr && firstErr.focus(); return; }
  if (w.step < 4) { w.step++; render(); return; }
  // create tenant
  const id = 'org_' + w.slug, wsId = 'ws_' + w.slug;
  S.d.orgs.push({ id, name: w.org.trim(), plan: 'Trial', region: { uk: 'UK (London)', eu: 'EU (Frankfurt)', us: 'US (Virginia)' }[w.region], slug: w.slug, created: Date.now() });
  S.d.workspaces.push({ id: wsId, org: id, name: 'Production', desc: 'Your first workspace' });
  S.d.policies[wsId] = { ...S.d.policies.arvel, updated: Date.now(), by: w.name };
  seedTenant(id, Object.fromEntries(Object.entries(w.prov).filter(([k, on]) => on && w.keys[k]).map(([k]) => [k, w.keys[k]])));
  S.d.members.push({ id: uid('u'), org: id, name: w.name.trim(), email: w.email, role: 'Owner', status: 'active', last: Date.now(), mfa: true });
  w.invites.split(/[\s,]+/).filter(Boolean).forEach(em => S.d.members.push({ id: uid('u'), org: id, name: em.split('@')[0], email: em, role: 'Builder', status: 'invited', last: null, mfa: false }));
  S.ui.newName = w.name.trim(); S.ui.pendingUser = w.email;
  S.org = w.sample ? 'nqg' : id; S.ws = w.sample ? 'arvel' : wsId; S.ui.signup = undefined;
  finishLogin();
  toast(`${w.org} is ready`, w.sample ? 'You are viewing the sample organisation. Switch to yours from the workspace menu.' : 'Follow the checklist on Overview to build your first automation.', 'ok');
};
