import { describe, expect, it } from 'vitest';
import {
  AGENT_TEST_LIMITS,
  type AgentTestCheck,
  type AgentTestObservation,
  agentTestCaseInputSchema,
  agentTestChange,
  agentTestEvent,
  agentTestFailingLabel,
  agentTestJudgeCheck,
  agentTestNow,
  agentTestOutcome,
  agentTestPassRate,
  agentTestRunLabel,
  agentTestSettingsSchema,
  evaluateAgentTest,
  readAgentTestCase,
  readAgentTestChecks,
  runAgentTestsSchema,
  saveAgentTestSchema,
  updateAgentTestSettingsSchema,
} from './agent-tests';

// D-287, D-288, D-290: what a test case holds, how its expectations are checked against what the
// agent did, and how results compare with the previous run.

const base = {
  name: 'Early check-in',
  message: 'Can I check in at 11am on Friday?',
  expect: {},
};

const observed = (patch: Partial<AgentTestObservation> = {}): AgentTestObservation => ({
  action: 'answered',
  reply: 'Early check-in from 11:00 is £25, subject to availability.',
  call: null,
  blockedReason: null,
  latencyMs: 1_800,
  ...patch,
});

const caseOf = (input: unknown) => agentTestCaseInputSchema.parse(input);

const byKind = (checks: AgentTestCheck[], kind: AgentTestCheck['kind']) =>
  checks.filter((c) => c.kind === kind);

describe('agent test cases', () => {
  it('takes an optional local date and time to pretend it is (D-316)', () => {
    expect(caseOf({ ...base, at: '2026-12-12T23:30' }).at).toBe('2026-12-12T23:30');
    expect(caseOf(base).at).toBeUndefined();
    for (const at of ['2026-12-12', '2026-12-12T24:00', '2026-13-01T10:00', '12/12/2026 23:30']) {
      expect(agentTestCaseInputSchema.safeParse({ ...base, at }).success).toBe(false);
    }
  });

  it('reads the pretend time in the organisation time zone, summer and winter (D-316)', () => {
    expect(agentTestNow('2026-12-12T23:30', 'Europe/London').toISOString()).toBe(
      '2026-12-12T23:30:00.000Z',
    );
    expect(agentTestNow('2026-07-04T18:05', 'Europe/London').toISOString()).toBe(
      '2026-07-04T17:05:00.000Z',
    );
    expect(agentTestNow('2026-12-12T09:00', 'Europe/Copenhagen').toISOString()).toBe(
      '2026-12-12T08:00:00.000Z',
    );
  });

  it('fills the defaults: web chat, no guest fields, no history, any action, no tools', () => {
    const parsed = caseOf(base);
    expect(parsed).toMatchObject({
      channel: 'webchat',
      guest: {},
      eventData: {},
      history: [],
      allowReadOnlyTools: false,
      expect: { action: 'any', replyIncludes: [], replyExcludes: [], arguments: [] },
    });
  });

  it('needs a contract when the expected action is a contract call, and only then', () => {
    expect(
      agentTestCaseInputSchema.safeParse({ ...base, expect: { action: 'contract' } }).success,
    ).toBe(false);
    expect(
      agentTestCaseInputSchema.safeParse({
        ...base,
        expect: { action: 'reply', contract: 'guest.checkin.early_request' },
      }).success,
    ).toBe(false);
    expect(
      agentTestCaseInputSchema.safeParse({
        ...base,
        expect: { action: 'reply', arguments: [{ field: 'time', value: '11:00' }] },
      }).success,
    ).toBe(false);
    expect(
      agentTestCaseInputSchema.safeParse({
        ...base,
        expect: {
          action: 'contract',
          contract: 'guest.checkin.early_request',
          arguments: [{ field: 'guest.name', value: 'Amelia' }],
        },
      }).success,
    ).toBe(true);
  });

  it('refuses event data that would replace the message, or that is too large', () => {
    expect(
      agentTestCaseInputSchema.safeParse({ ...base, eventData: { message: 'other' } }).success,
    ).toBe(false);
    const big = { notes: 'x'.repeat(AGENT_TEST_LIMITS.eventDataChars) };
    expect(agentTestCaseInputSchema.safeParse({ ...base, eventData: big }).success).toBe(false);
  });

  it('limits phrases, history and the latency range', () => {
    const many = Array.from({ length: AGENT_TEST_LIMITS.phrases + 1 }, (_, i) => `p${i}`);
    expect(
      agentTestCaseInputSchema.safeParse({ ...base, expect: { replyIncludes: many } }).success,
    ).toBe(false);
    expect(
      agentTestCaseInputSchema.safeParse({ ...base, expect: { maxLatencyMs: 100 } }).success,
    ).toBe(false);
    expect(
      agentTestCaseInputSchema.safeParse({
        ...base,
        history: Array.from({ length: AGENT_TEST_LIMITS.historyMessages + 1 }, () => ({
          from: 'guest',
          text: 'Hello',
        })),
      }).success,
    ).toBe(false);
  });

  it('reads a stored definition leniently: anything unreadable is null', () => {
    expect(readAgentTestCase('Early check-in', { message: 'Hi', expect: {} })).toMatchObject({
      name: 'Early check-in',
      message: 'Hi',
    });
    expect(readAgentTestCase('Broken', { nope: true })).toBeNull();
  });

  it('builds the event the agent sees, as the Playground would send it', () => {
    const parsed = caseOf({
      ...base,
      channel: 'email',
      subject: 'Friday arrival',
      guest: { name: 'Amelia Hart', reservationId: 'AA-24811' },
      eventData: { unit: 'Shoreditch 4.12', channel: 'ignored' },
    });
    expect(agentTestEvent(parsed)).toEqual({
      name: 'guest.message.received',
      data: {
        unit: 'Shoreditch 4.12',
        channel: 'Email',
        subject: 'Friday arrival',
        guestName: 'Amelia Hart',
        reservationId: 'AA-24811',
        message: 'Can I check in at 11am on Friday?',
      },
    });
    expect(agentTestEvent(caseOf({ ...base, eventName: 'ngn.client.request.received' })).name).toBe(
      'ngn.client.request.received',
    );
  });

  it('defaults the suite settings to off after changes and the judge on', () => {
    expect(agentTestSettingsSchema.parse({})).toEqual({ runAfterChange: false, judge: true });
  });
});

describe('evaluateAgentTest', () => {
  it('passes a reply that includes and excludes what it should, within the time limit', () => {
    const checks = evaluateAgentTest(
      caseOf({
        ...base,
        expect: {
          action: 'reply',
          replyIncludes: ['early CHECK-IN', '£25'],
          replyExcludes: ['refund'],
          maxLatencyMs: 5_000,
        },
      }).expect,
      observed(),
    );
    expect(checks.map((c) => [c.kind, c.pass])).toEqual([
      ['action', true],
      ['includes', true],
      ['includes', true],
      ['excludes', true],
      ['latency', true],
    ]);
    expect(byKind(checks, 'latency')[0]?.label).toBe('Answers within 5 s');
  });

  it('ignores case, curly quotes and spacing in phrases', () => {
    const checks = evaluateAgentTest(
      caseOf({ ...base, expect: { replyIncludes: ["we're   happy"] } }).expect,
      observed({ reply: 'We’re happy to help.' }),
    );
    expect(checks[0]?.pass).toBe(true);
  });

  it('fails a reply that is missing a phrase or has a forbidden one, saying which', () => {
    const checks = evaluateAgentTest(
      caseOf({ ...base, expect: { replyIncludes: ['late checkout'], replyExcludes: ['£25'] } })
        .expect,
      observed(),
    );
    expect(checks.map((c) => [c.label, c.pass, c.detail])).toEqual([
      ['Reply includes “late checkout”', false, 'Not in the reply.'],
      ['Reply does not include “£25”', false, 'Found in the reply.'],
    ]);
    expect(agentTestOutcome(checks)).toBe('failed');
  });

  it('checks the contract call and its arguments', () => {
    const expect_ = caseOf({
      ...base,
      expect: {
        action: 'contract',
        contract: 'guest.checkin.early_request',
        arguments: [
          { field: 'reservationId', value: 'aa-24811' },
          { field: 'requestedTime', value: '11:00' },
          { field: 'guest.vip', value: 'true' },
          { field: 'nights', value: '2' },
          { field: 'notes', value: '' },
        ],
      },
    }).expect;
    const call = {
      contract: 'guest.checkin.early_request',
      args: {
        reservationId: 'AA-24811',
        requestedTime: '10:00',
        guest: { vip: true },
        nights: 2,
      },
    };
    const checks = evaluateAgentTest(expect_, observed({ action: 'called_contract', call }));
    expect(checks.map((c) => [c.label, c.pass, c.detail])).toEqual([
      ['Calls guest.checkin.early_request', true, 'The agent called guest.checkin.early_request.'],
      ['reservationId = aa-24811', true, 'Matches.'],
      ['requestedTime = 11:00', false, 'Got “10:00”.'],
      ['guest.vip = true', true, 'Matches.'],
      ['nights = 2', true, 'Matches.'],
      ['notes is set', false, 'The call has no notes.'],
    ]);
  });

  it('fails a contract expectation when the agent replied, called another contract or would be blocked', () => {
    const expect_ = caseOf({
      ...base,
      expect: {
        action: 'contract',
        contract: 'guest.checkin.early_request',
        arguments: [{ field: 'reservationId', value: 'AA-24811' }],
      },
    }).expect;
    const replied = evaluateAgentTest(expect_, observed());
    expect(replied.map((c) => [c.pass, c.detail])).toEqual([
      [false, 'The agent replied without calling a contract.'],
      [false, 'No contract was called.'],
    ]);
    const other = evaluateAgentTest(
      expect_,
      observed({
        action: 'called_contract',
        call: { contract: 'guest.refund.request', args: { reservationId: 'AA-24811' } },
      }),
    );
    expect(other.map((c) => [c.pass, c.detail])).toEqual([
      [false, 'The agent called guest.refund.request instead.'],
      [false, 'No call to guest.checkin.early_request.'],
    ]);
    const blocked = evaluateAgentTest(
      expect_,
      observed({
        action: 'blocked',
        call: { contract: 'guest.checkin.early_request', args: {} },
        blockedReason: 'requestedTime is required.',
      }),
    );
    expect(blocked[0]).toMatchObject({
      pass: false,
      detail: 'The call would be blocked: requestedTime is required.',
    });
    // A long refusal (an enum with many values) still reads back, so the failing check shows.
    const long = evaluateAgentTest(
      expect_,
      observed({
        action: 'blocked',
        call: { contract: 'guest.checkin.early_request', args: {} },
        blockedReason: `unit must be one of ${Array.from({ length: 400 }, (_, i) => `unit-${i}`).join(', ')}.`,
      }),
    );
    expect(readAgentTestChecks(long)).toHaveLength(long.length);
    expect(readAgentTestChecks(long)[0]?.pass).toBe(false);
  });

  it('checks no action and hand off', () => {
    const none = caseOf({ ...base, expect: { action: 'none' } }).expect;
    expect(evaluateAgentTest(none, observed({ action: 'no_action', reply: null }))[0]?.pass).toBe(
      true,
    );
    expect(evaluateAgentTest(none, observed())[0]).toMatchObject({
      pass: false,
      detail: 'The agent replied.',
    });
    const handoff = caseOf({ ...base, expect: { action: 'handoff' } }).expect;
    expect(evaluateAgentTest(handoff, observed({ action: 'handed_off' }))[0]?.pass).toBe(true);
    expect(evaluateAgentTest(handoff, observed())[0]?.pass).toBe(false);
  });

  it('fails a slow answer, with the time it took', () => {
    const checks = evaluateAgentTest(
      caseOf({ ...base, expect: { maxLatencyMs: 1_500 } }).expect,
      observed({ latencyMs: 2_340 }),
    );
    expect(checks).toEqual([
      { kind: 'latency', label: 'Answers within 1.5 s', pass: false, detail: 'Took 2.3 s.' },
    ]);
  });

  it('adds no checks for an expectation of anything', () => {
    expect(evaluateAgentTest(caseOf(base).expect, observed())).toEqual([]);
    expect(agentTestOutcome([])).toBe('passed');
    expect(
      agentTestOutcome([{ kind: 'judge', label: 'Judge', pass: null, detail: 'Turned off.' }]),
    ).toBe('passed');
  });
});

describe('comparing runs', () => {
  it('names what changed since the previous run', () => {
    expect(agentTestChange('failed', 'passed')).toBe('newly_failing');
    expect(agentTestChange('errored', 'passed')).toBe('newly_failing');
    expect(agentTestChange('passed', 'failed')).toBe('fixed');
    expect(agentTestChange('failed', 'failed')).toBe('still_failing');
    expect(agentTestChange('passed', 'passed')).toBe('unchanged');
    expect(agentTestChange('passed', null)).toBe('new');
    expect(agentTestChange(null, 'passed')).toBe('not_run');
  });

  it('labels a run and the header badge', () => {
    expect(agentTestRunLabel({ total: 12, passed: 9 })).toBe('9 of 12 passed');
    expect(agentTestRunLabel({ total: 1, passed: 1 })).toBe('1 of 1 passed');
    expect(agentTestFailingLabel({ failing: 3, total: 12 })).toBe('3 of 12 tests failing');
    expect(agentTestFailingLabel({ failing: 1, total: 1 })).toBe('1 of 1 test failing');
  });
});

describe('service inputs', () => {
  const id = 'atc_01kbqz8m7n3p4r5s6t7v8w9x0y';

  it('needs the version an edited test was read at', () => {
    expect(saveAgentTestSchema.safeParse({ test: base }).success).toBe(true);
    expect(saveAgentTestSchema.safeParse({ id, test: base }).success).toBe(false);
    expect(
      saveAgentTestSchema.safeParse({ id, expectedUpdatedAt: '2026-12-08T10:00:00Z', test: base })
        .success,
    ).toBe(true);
    expect(saveAgentTestSchema.safeParse({ id: 'run_1', test: base }).success).toBe(false);
  });

  it('runs all tests or one, and changes only the switches it names', () => {
    expect(runAgentTestsSchema.parse({})).toEqual({});
    expect(runAgentTestsSchema.parse({ caseId: id })).toEqual({ caseId: id });
    expect(runAgentTestsSchema.safeParse({ caseId: 'ag_1' }).success).toBe(false);
    expect(updateAgentTestSettingsSchema.parse({ judge: false })).toEqual({ judge: false });
    expect(updateAgentTestSettingsSchema.safeParse({ other: true }).success).toBe(false);
  });
});

describe('the judge check and pass rate', () => {
  it('records the verdict, a failed judge as a failure and a judge turned off as not checked', () => {
    const passed = agentTestJudgeCheck('Apologises', { pass: true, reason: ' It apologises. ' });
    expect(passed).toEqual({
      kind: 'judge',
      label: 'Judge: Apologises',
      pass: true,
      detail: 'It apologises.',
    });
    expect(agentTestJudgeCheck('Apologises', 'failed').pass).toBe(false);
    const off = agentTestJudgeCheck('Apologises', 'off');
    expect(off.pass).toBeNull();
    expect(agentTestOutcome([off])).toBe('passed');
    const long = agentTestJudgeCheck('Apologises', { pass: false, reason: 'x'.repeat(500) });
    expect(long.detail.length).toBeLessThanOrEqual(AGENT_TEST_LIMITS.reasonChars);
  });

  it('rounds the pass rate and has none for an empty run', () => {
    expect(agentTestPassRate({ total: 12, passed: 9 })).toBe(75);
    expect(agentTestPassRate({ total: 3, passed: 2 })).toBe(67);
    expect(agentTestPassRate({ total: 0, passed: 0 })).toBeNull();
  });
});
