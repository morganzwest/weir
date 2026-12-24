import { describe, expect, it } from 'vitest';
import { createPiiMasker } from './pii-mask';
import { buildStepPrompt, STEP_PROMPT_LIMITS, STEP_RULES } from './step-prompt';

const event = {
  name: 'guest.checkin.early_request',
  data: { guestName: 'Amelia Hart', reservationId: 'AA-24811', requestedTime: '11:00' },
};

function prompt(options: { steps?: Record<string, unknown>; redact?: boolean } = {}) {
  const masker = createPiiMasker({
    enabled: options.redact ?? true,
    fields: ['guestName'],
    data: { event: event.data, steps: options.steps ?? {} },
  });
  return buildStepPrompt({
    agent: { name: 'Operations', systemPrompt: 'You are the operations agent.' },
    flowName: 'Early check-in',
    step: {
      name: 'Apply early check-in policy',
      instruction: 'Decide the request for Amelia Hart using the policy.',
      decisions: ['approve_free', 'approve_with_fee', 'needs_review'],
      extraFields: ['fee'],
    },
    event,
    steps: options.steps ?? {},
    chunks: [{ title: 'Check-in policy §2.1', text: 'Early check-in from 12:00 is free.' }],
    live: [{ label: 'Reservation record', record: { unit: '4B', guestName: 'Amelia Hart' } }],
    masker,
  });
}

describe('agent step prompt (FR-44, D-125)', () => {
  it('puts the agent prompt, rules, numbered knowledge, records, event and steps in the system', () => {
    const { system } = prompt({ steps: { 'Look up reservation': { unit: '4B' } } });
    expect(system.startsWith('You are the operations agent.')).toBe(true);
    expect(system).toContain(STEP_RULES);
    expect(system).toContain('[1] Check-in policy §2.1');
    expect(system).toContain('## Reservation record');
    expect(system).toContain('Event: guest.checkin.early_request');
    expect(system).toContain('"Look up reservation"');
  });

  it('asks for the task, the allowed decisions and the extra fields as JSON', () => {
    const { messages } = prompt();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('user');
    const task = messages[0]?.content ?? '';
    expect(task).toContain('Step: Apply early check-in policy');
    expect(task).toContain('Allowed decisions: approve_free, approve_with_fee, needs_review');
    expect(task).toContain('Also include these fields: fee');
  });

  it('masks personal values in every part when the policy says so (FR-45)', () => {
    const masked = prompt();
    const all = masked.system + masked.messages.map((m) => m.content).join('');
    expect(all).not.toContain('Amelia');
    expect(all).toContain('[guestName]');
    const open = prompt({ redact: false });
    expect(open.messages[0]?.content).toContain('Amelia Hart');
  });

  it('says it is the first step when nothing ran before', () => {
    expect(prompt().system).toContain('This is the first step.');
  });

  it('keeps the newest steps when the earlier steps are too long', () => {
    const big = 'x'.repeat(STEP_PROMPT_LIMITS.stepsChars);
    const { system } = prompt({ steps: { Oldest: { big }, Newest: { ok: true } } });
    expect(system).not.toContain('"Oldest"');
    expect(system).toContain('"Newest"');
  });

  it('writes text for guests in the agent’s style, as the channel asks (D-222)', () => {
    const { system } = prompt();
    expect(system).toContain('## How to write text');
    expect(system).toContain('Tone: friendly and helpful, like a good front desk.');
    expect(system).toContain('Write it as a chat message');
  });

  it('names guest attachments by name and type only, never their IDs or links (D-239)', () => {
    const data = {
      conversationId: 'hubspot-1001-77',
      message: 'See the photo',
      attachments: [
        {
          name: 'leak.jpg',
          type: 'image/jpeg',
          size: 20480,
          fileId: '9001',
          url: 'https://files.example/f?token=secret',
        },
      ],
    };
    const { system } = buildStepPrompt({
      agent: { name: 'Operations', systemPrompt: 'You are the operations agent.' },
      flowName: 'Leak triage',
      step: { name: 'Triage', instruction: 'Decide.', decisions: ['ok'], extraFields: [] },
      event: { name: 'guest.message.received', data },
      steps: {},
      chunks: [],
      live: [],
      masker: createPiiMasker({ enabled: false, fields: [], data: { event: data, steps: {} } }),
    });
    expect(system).toContain('"name": "leak.jpg"');
    expect(system).toContain('"type": "image/jpeg"');
    expect(system).not.toContain('9001');
    expect(system).not.toContain('files.example');
  });
});
