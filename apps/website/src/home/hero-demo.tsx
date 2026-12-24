'use client';

// The home page hero's live console demo (D-335). It ticks only while on screen, and shows a
// finished run without motion for visitors who prefer reduced motion.

import { useEffect, useRef, useState } from 'react';
import {
  APPROVAL_AT,
  APPROVER,
  type DemoState,
  decide,
  FRAME_MS,
  finishedState,
  initialState,
  tick,
  view,
} from './hero-demo-model';

const NAV: readonly { label: string; items: readonly string[] }[] = [
  { label: 'Monitor', items: ['Overview', 'Events', 'Runs', 'Approvals', 'Hand-offs'] },
  { label: 'Build', items: ['Flows', 'Agents', 'Contracts', 'Knowledge'] },
  { label: 'Govern', items: ['Audit ledger', 'Guardrails'] },
];

const fmt = (n: number) => n.toLocaleString('en-GB');

function Tick({ colour }: { colour: string }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 8.5L6.5 12L13 4.5"
        stroke={colour}
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function Clock() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="#A33A1F" strokeWidth="1.8" />
      <path d="M8 5V8L10 9.3" stroke="#A33A1F" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function HeroDemo() {
  const [state, setState] = useState<DemoState>(initialState);
  const [still, setStill] = useState(false);
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (reduce.matches) {
      setStill(true);
      setState(finishedState());
      return;
    }
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer === undefined) timer = setInterval(() => setState(tick), FRAME_MS);
    };
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const el = root.current;
    if (el === null || typeof IntersectionObserver === 'undefined') {
      start();
      return stop;
    }
    const seen = new IntersectionObserver(([entry]) => (entry?.isIntersecting ? start() : stop()));
    seen.observe(el);
    return () => {
      seen.disconnect();
      stop();
    };
  }, []);

  const v = view(state);
  const approval = state.f >= APPROVAL_AT || state.d !== null;
  const declined = state.decision === 'declined';
  const counts: Record<string, string> = { Events: fmt(v.events), Runs: fmt(v.runsToday) };

  return (
    <section
      className="wh-demo"
      ref={root}
      aria-label="Demo of a Weir run that pauses for approval"
    >
      <div className="wh-chrome" aria-hidden="true">
        <i />
        <i />
        <i />
        <span className="wh-url wh-mono">app.weir/larkspur-stays/runs/{v.runId}</span>
      </div>
      <div className="wh-body">
        <aside className="wh-side" aria-hidden="true">
          <div className="wh-ws">
            <b>L</b>Larkspur Stays
          </div>
          {NAV.map((g) => (
            <div className="wh-group" key={g.label}>
              <span>{g.label}</span>
              {g.items.map((item) => (
                <span className="wh-nav" key={item} data-active={item === 'Runs' ? '' : undefined}>
                  {item}
                  {item === 'Approvals' && v.waiting ? <span className="wh-badge">1</span> : null}
                  {counts[item] !== undefined ? (
                    <span className="wh-count">{counts[item]}</span>
                  ) : null}
                </span>
              ))}
            </div>
          ))}
          <div className="wh-agents">
            <span>Agents online</span>
            {v.agents.map((a) => (
              <span className="wh-agent" key={a.name}>
                <span className="wh-dot" data-state={a.state} />
                {a.name}
                <em>{a.state}</em>
              </span>
            ))}
          </div>
        </aside>

        <div className="wh-main">
          <div className="wh-head">
            <div>
              <div className="wh-crumb">
                Runs / <span className="wh-mono">{v.runId}</span> · flow{' '}
                <span className="wh-mono">early-check-in</span> v4
              </div>
              <div className="wh-title">Early check-in · Flat 4B</div>
            </div>
            <div className="wh-meta">
              <span>
                Elapsed <span className="wh-mono">{v.elapsed}</span>
              </span>
              <span
                className="wh-pill"
                data-state={v.done ? 'done' : v.waiting ? 'waiting' : 'running'}
              >
                {v.status}
              </span>
            </div>
          </div>

          <div className="wh-cols">
            <ol className="wh-steps" aria-label="Run steps">
              {v.steps.map((s, i) => (
                <li className="wh-step" key={s.key} data-state={s.state}>
                  {i < v.steps.length - 1 ? <span className="wh-rail" aria-hidden="true" /> : null}
                  <span className="wh-icon" aria-hidden="true">
                    {s.state === 'done' ? <Tick colour="#FFFFFF" /> : null}
                    {s.state === 'running' ? <i /> : null}
                    {s.state === 'waiting' ? <Clock /> : null}
                  </span>
                  <div className="wh-step-body">
                    <div className="wh-key">
                      {s.key}
                      {s.agent ? <span className="wh-tag">Agent</span> : null}
                    </div>
                    <div className="wh-text">
                      {s.text === '' ? null : <span className="wh-text-in">{s.text}</span>}
                    </div>
                    {s.fields.length > 0 ? (
                      <div className="wh-fields">
                        {s.fields.map((field) => (
                          <span className="wh-field" key={field}>
                            <Tick colour="#5C7A00" />
                            {field}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="wh-label">
                    {s.label}
                    <small>{s.time}</small>
                  </div>
                </li>
              ))}
            </ol>

            <div className="wh-aside">
              <div className="wh-card" data-waiting={v.waiting ? '' : undefined}>
                <div className="wh-card-top">
                  <span
                    className="wh-card-state"
                    data-state={
                      !approval
                        ? 'idle'
                        : v.waiting
                          ? 'waiting'
                          : declined
                            ? 'declined'
                            : 'approved'
                    }
                  >
                    {!approval
                      ? 'Approvals'
                      : v.waiting
                        ? 'Approval waiting'
                        : declined
                          ? 'Declined'
                          : 'Approved'}
                  </span>
                  {approval ? <span className="wh-mono">apr_7Q2K</span> : null}
                </div>
                {approval ? (
                  <div className="wh-req">
                    <div className="wh-who">Guest desk agent wants to</div>
                    <div className="wh-what">Move check-in to 11:00 for a £25 fee</div>
                    <dl className="wh-facts">
                      <dt>Contract</dt>
                      <dd className="wh-mono">checkin.adjust</dd>
                      <dt>Policy</dt>
                      <dd>Fees need a person</dd>
                      <dt>Room</dt>
                      <dd>Cleaned at 10:40</dd>
                    </dl>
                  </div>
                ) : (
                  <p>
                    Nothing needs you yet. A request appears here when a policy says a person should
                    decide.
                  </p>
                )}
                {v.waiting && !still ? (
                  <>
                    <div className="wh-actions">
                      <button
                        type="button"
                        data-pressed={v.cursor === 'pressed' ? '' : undefined}
                        onClick={() => setState((s) => decide(s, 'approved'))}
                      >
                        Approve
                      </button>
                      <button type="button" onClick={() => setState((s) => decide(s, 'declined'))}>
                        Decline
                      </button>
                    </div>
                    <div className="wh-waitline">
                      Waiting <span className="wh-mono">{v.waitFor}</span> · front of house notified
                    </div>
                  </>
                ) : null}
                {v.decidedText !== null ? (
                  <div className="wh-decided" data-declined={declined ? '' : undefined}>
                    {v.decidedText}
                  </div>
                ) : null}
                {v.cursor !== 'hidden' ? (
                  <div className="wh-cursor" data-pos={v.cursor} aria-hidden="true">
                    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        d="M5 3L19 12L12.5 13.5L9.5 20L5 3Z"
                        fill="#16181D"
                        stroke="#FFFFFF"
                        strokeWidth="1.6"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span className="wh-cursor-name">{APPROVER}</span>
                  </div>
                ) : null}
              </div>

              <div className="wh-ledger">
                <div className="wh-ledger-top">
                  Audit ledger<span className="wh-ledger-ok">Chain verified</span>
                </div>
                {v.ledger.length === 0 ? (
                  <p className="wh-ledger-empty">Waiting for the first event.</p>
                ) : (
                  v.ledger.map((l) => (
                    <div className="wh-entry" key={l.n}>
                      <span>#{l.n}</span>
                      <span>{l.key}</span>
                      <span>{l.hash}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
