// The home page hero's live console demo (D-335): a scripted run of the early check-in flow that
// pauses for approval. Time is counted in frames of 100 ms; everything shown is derived from the
// frame and the decision, so the component only keeps { f, d, decision, by, run }.

export type Decision = 'approved' | 'declined';
type StepState = 'queued' | 'running' | 'waiting' | 'done';

export interface DemoState {
  /** Frames since this run started. */
  f: number;
  /** Frame the approval was decided at, or null while it waits. */
  d: number | null;
  decision: Decision | null;
  /** Who decided: the visitor or the scripted approver. */
  by: 'visitor' | 'approver' | null;
  /** Runs completed so far, which varies the run ID and ledger numbers. */
  run: number;
}

export const FRAME_MS = 100;
/** Frame the approval request arrives at. */
export const APPROVAL_AT = 46;
/** Frames the scripted approver waits before approving on the visitor's behalf. */
export const AUTO_APPROVE_AFTER = 34;
/** Frames after the decision that the run takes to finish. */
const FINISH_AFTER = 38;
/** Frames after the decision before the next run starts. */
const RESTART_AFTER = 70;

export const APPROVER = 'S. Taylor';

export const initialState: DemoState = { f: 0, d: null, decision: null, by: null, run: 0 };

/** The state one frame later: the scripted approver decides if nobody has, and runs repeat. */
export function tick(s: DemoState): DemoState {
  const f = s.f + 1;
  if (s.d === null && f >= APPROVAL_AT + AUTO_APPROVE_AFTER) {
    return { ...s, f, d: f, decision: 'approved', by: 'approver' };
  }
  if (s.d !== null && f >= s.d + RESTART_AFTER) return { ...initialState, run: s.run + 1 };
  return { ...s, f };
}

/** The visitor's decision; ignored unless the approval is waiting. */
export function decide(s: DemoState, decision: Decision): DemoState {
  if (s.d !== null || s.f < APPROVAL_AT) return s;
  return { ...s, d: s.f, decision, by: 'visitor' };
}

/** A finished run, for visitors who prefer reduced motion. */
export function finishedState(): DemoState {
  const d = APPROVAL_AT + 12;
  return { f: d + FINISH_AFTER, d, decision: 'approved', by: 'approver', run: 0 };
}

interface StepView {
  key: string;
  text: string;
  agent: boolean;
  state: StepState;
  label: string;
  time: string;
  fields: readonly string[];
}

export interface DemoView {
  runId: string;
  steps: readonly StepView[];
  waiting: boolean;
  done: boolean;
  elapsed: string;
  status: string;
  waitFor: string;
  decidedText: string | null;
  cursor: 'hidden' | 'start' | 'moved' | 'pressed';
  ledger: readonly { n: number; key: string; hash: string }[];
  runsToday: number;
  events: number;
  agents: readonly { name: string; state: 'working' | 'paused' | 'idle' }[];
}

const RUN_IDS = ['run_01JH8QK3', 'run_01JH8RB7', 'run_01JH8S2M'] as const;
const FIELDS = ['newTime 11:00', 'fee £25', 'room 4B'] as const;

/** A short, stable stand-in for a ledger hash (FNV-1a), so the demo shows real-looking values. */
function demoHash(n: number): string {
  let h = 2166136261;
  for (let i = 0; i < 5; i++) h = Math.imul(h ^ (n * 131 + i), 16777619) >>> 0;
  return h.toString(16).padStart(8, '0');
}

const seconds = (frames: number) => `${(frames / 10).toFixed(1)} s`;
const clock = (frame: number) =>
  `14:09:${String(Math.floor(12 + frame / 10) % 60).padStart(2, '0')}`;

export function view(s: DemoState): DemoView {
  const { f, d } = s;
  const A = APPROVAL_AT;
  const declined = s.decision === 'declined';
  const who = s.by === 'visitor' ? 'You' : APPROVER;
  const waiting = d === null && f >= A;
  const done = d !== null && f >= d + FINISH_AFTER;
  const seg: readonly (readonly [number, number] | null)[] =
    d === null
      ? [[0, 14], [14, 28], [28, A], [A, Number.POSITIVE_INFINITY], null, null, null]
      : [
          [0, 14],
          [14, 28],
          [28, A],
          [A, d],
          [d, d + 8],
          [d + 8, d + 28],
          [d + 28, d + 38],
        ];
  const script = [
    { key: 'guest.message.received', text: 'Flat 4B: “Any chance we could check in at 11?”' },
    { key: 'booking.read', agent: true, text: 'Read booking bk_4B_1207 and the room status' },
    {
      key: 'checkin.adjust',
      agent: true,
      text: 'Contract call, checked against its schema',
      fields: true,
    },
    { key: 'approval.requested', text: 'Policy “fees need a person” sent it to front of house' },
    declined
      ? { key: 'approval.declined', text: `${who} declined the fee` }
      : { key: 'approval.granted', text: `${who} approved` },
    {
      key: 'guest.reply',
      agent: true,
      text: declined
        ? 'Sent: “Check-in is from 15:00, but we can hold your bags.”'
        : 'Sent: “You can check in from 11:00. See you soon!”',
    },
    { key: 'ledger.sealed', text: 'Run hashed and chained to the audit ledger' },
  ];

  const steps = script.map((step, i): StepView => {
    const range = seg[i] ?? null;
    const started = range !== null && f >= range[0];
    const isDone = started && range !== null && f >= range[1];
    const state: StepState = isDone
      ? 'done'
      : i === 3 && waiting
        ? 'waiting'
        : started
          ? 'running'
          : 'queued';
    const progress =
      range === null || state !== 'running'
        ? isDone
          ? 1
          : 0
        : (f - range[0]) / (range[1] - range[0]);
    return {
      key: step.key,
      text: started ? step.text : '',
      agent: step.agent === true,
      state,
      label:
        state === 'done'
          ? i === 4 && declined
            ? 'Declined'
            : 'Completed'
          : state === 'waiting'
            ? 'Waiting for approval'
            : state === 'running'
              ? 'Running'
              : 'Queued',
      time: started && range !== null ? clock(range[0]) : '',
      fields: step.fields === true ? FIELDS.slice(0, Math.min(3, Math.floor(progress * 3.4))) : [],
    };
  });

  const wf = waiting ? f - A : 0;
  const base = 48225 + s.run * 7;
  const sealed = steps.filter((st) => st.state === 'done').length;
  const busy = !done && !waiting;
  const opsBusy = Math.floor(f / 30) % 2 === 0;

  return {
    runId: RUN_IDS[s.run % RUN_IDS.length] ?? RUN_IDS[0],
    steps,
    waiting,
    done,
    elapsed: seconds(done && d !== null ? d + FINISH_AFTER : f),
    status: done
      ? declined
        ? 'Completed, fee declined'
        : 'Completed'
      : waiting
        ? 'Waiting for approval'
        : 'Running',
    waitFor: seconds(wf),
    decidedText:
      d === null
        ? null
        : declined
          ? `${who} declined. The agent tells the guest why.`
          : `${who} approved in ${seconds(d - A)}. The agent carries on.`,
    cursor: !waiting || wf < 12 ? 'hidden' : wf < 15 ? 'start' : wf < 30 ? 'moved' : 'pressed',
    ledger: script
      .slice(0, sealed)
      .map((st, i) => ({ n: base + i, key: st.key, hash: demoHash(base + i) })),
    runsToday: 1284 + s.run * 3 + Math.floor(f / 25),
    events: 18240 + s.run * 9 + Math.floor(f / 8),
    agents: [
      { name: 'Guest desk', state: busy ? 'working' : waiting ? 'paused' : 'idle' },
      { name: 'Ops', state: opsBusy ? 'working' : 'idle' },
      { name: 'Finance', state: 'idle' },
    ],
  };
}
