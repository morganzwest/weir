import { describe, expect, it } from 'vitest';
import { notificationWakeOf, touchForNotification } from './live';
import {
  APPROVAL_ALERT_KINDS,
  isApprovalAlertKind,
  isNotificationHref,
  markNotificationReadSchema,
  NOTIFICATION_COPY,
  NOTIFICATION_LIMITS,
  notificationAge,
  notificationAudience,
  notificationContent,
  notificationRecipientRoles,
} from './notification';

const APR = 'apr_01jf0000000000000000000000';
const RUN = 'run_01jf0000000000000000000000';
const EVT = 'evt_01jf0000000000000000000000';
const USR = 'usr_01jf0000000000000000000000';
const SPA = 'spa_01jf0000000000000000000000';

const spendNotice = (
  over: Partial<Extract<Parameters<typeof notificationContent>[0], { kind: 'spend_alert' }>> = {},
) =>
  ({
    kind: 'spend_alert',
    ruleId: SPA,
    period: '2026-12-08',
    scopeName: 'Guest Experience',
    ruleKind: 'daily',
    spentPence: 5210,
    limitPence: 5000,
    percent: null,
    test: false,
    ...over,
  }) as const;

describe('notificationRecipientRoles (D-29)', () => {
  it('sends approval needed to the members who may decide it', () => {
    const base = {
      kind: 'approval_needed',
      approvalId: APR,
      title: 'T',
      flowName: 'F',
      test: false,
    } as const;
    expect(notificationRecipientRoles({ ...base, role: 'approver' })).toEqual([
      'owner',
      'admin',
      'approver',
    ]);
    expect(notificationRecipientRoles({ ...base, role: 'admin' })).toEqual(['owner', 'admin']);
    expect(notificationRecipientRoles({ ...base, role: 'owner' })).toEqual(['owner']);
  });

  it('sends run failed to owners, admins and builders; blocks and SLA breaches to owners and admins', () => {
    expect(
      notificationRecipientRoles({
        kind: 'run_failed',
        runId: RUN,
        flowName: 'F',
        error: 'x',
        test: false,
      }),
    ).toEqual(['owner', 'admin', 'builder']);
    expect(
      notificationRecipientRoles({
        kind: 'event_blocked',
        eventId: EVT,
        eventName: 'a.b',
        reason: 'r',
        check: 'Schema',
        test: false,
      }),
    ).toEqual(['owner', 'admin']);
    expect(
      notificationRecipientRoles({
        kind: 'approval_sla_breached',
        approvalId: APR,
        title: 'T',
        flowName: 'F',
        test: false,
      }),
    ).toEqual(['owner', 'admin']);
  });
});

describe('notificationContent (prototype copy)', () => {
  it('words approval needed as the prototype does and links to the approval', () => {
    const content = notificationContent({
      kind: 'approval_needed',
      approvalId: APR,
      title: 'Refund £420 for booking NQG-1042',
      flowName: 'Refund approvals',
      role: 'approver',
      test: false,
    });
    expect(content).toEqual({
      kind: 'approval_needed',
      title: 'Approval needed',
      body: 'Refund £420 for booking NQG-1042 · Refund approvals',
      href: `approvals?approval=${APR}`,
      subjectId: APR,
      dedupeKey: `approval_needed:${APR}`,
    });
    expect(isNotificationHref(content.href)).toBe(true);
  });

  it('words run failed, SLA breach and blocks', () => {
    const failed = notificationContent({
      kind: 'run_failed',
      runId: RUN,
      flowName: 'Early check-in',
      error: 'Create booking note: HTTP 503',
      test: false,
    });
    expect(failed.title).toBe('Run failed: Early check-in');
    expect(failed.body).toBe('Create booking note: HTTP 503');
    expect(failed.href).toBe(`runs/${RUN}`);

    const sla = notificationContent({
      kind: 'approval_sla_breached',
      approvalId: APR,
      title: 'Refund',
      flowName: 'Refunds',
      test: false,
    });
    expect(sla.title).toBe('Approval past SLA');
    expect(sla.body).toBe('Refund · Refunds');
    expect(sla.dedupeKey).toBe(`approval_sla_breached:${APR}`);

    const blocked = notificationContent({
      kind: 'event_blocked',
      eventId: EVT,
      eventName: 'guest.refund.requested',
      reason: 'Rate limit reached: 60 events per minute',
      check: 'Rate limit',
      test: false,
    });
    expect(blocked.title).toBe('Guardrail blocked an event');
    expect(blocked.body).toBe('guest.refund.requested: Rate limit reached: 60 events per minute');
    expect(blocked.href).toBe(`events?event=${EVT}`);
    // Repeats of the same check and name coalesce while unread (D-133).
    expect(blocked.dedupeKey).toBe('event_blocked:Rate limit:guest.refund.requested');
  });

  it('collapses whitespace and clips long text with an ellipsis', () => {
    const content = notificationContent({
      kind: 'run_failed',
      runId: RUN,
      flowName: `A\n\n${'b'.repeat(400)}`,
      error: 'e '.repeat(600),
      test: false,
    });
    expect(content.title.length).toBe(NOTIFICATION_LIMITS.titleMax);
    expect(content.title.startsWith('Run failed: A b')).toBe(true);
    expect(content.title.endsWith('…')).toBe(true);
    expect(content.body.length).toBeLessThanOrEqual(NOTIFICATION_LIMITS.bodyMax);
    expect(content.body).not.toMatch(/\s{2}/);
  });

  it('falls back when a run failed without an error', () => {
    expect(
      notificationContent({ kind: 'run_failed', runId: RUN, flowName: 'F', error: '', test: false })
        .body,
    ).toBe('The run failed.');
  });
});

describe('spend alert notices (D-284)', () => {
  it('go to owners and admins, linking to the rule on the Billing tab', () => {
    expect(notificationRecipientRoles(spendNotice())).toEqual(['owner', 'admin']);
    const content = notificationContent(spendNotice());
    expect(content).toEqual({
      kind: 'spend_alert',
      title: 'Spend alert: Guest Experience',
      body: 'Spend today reached £52.10. The alert is set at £50.00 a day.',
      href: `settings/billing?alert=${SPA}`,
      subjectId: SPA,
      dedupeKey: `spend_alert:${SPA}:2026-12-08`,
    });
    expect(isNotificationHref(content.href)).toBe(true);
  });

  it('word monthly amounts and budget shares', () => {
    expect(
      notificationContent(
        spendNotice({
          ruleKind: 'monthly',
          period: '2026-12',
          spentPence: 82_000,
          limitPence: 80_000,
        }),
      ),
    ).toMatchObject({
      body: 'Spend this month reached £820.00. The alert is set at £800.00 a month.',
      dedupeKey: `spend_alert:${SPA}:2026-12`,
    });
    expect(
      notificationContent(
        spendNotice({ ruleKind: 'budget_percent', spentPence: 815, limitPence: 1000, percent: 80 }),
      ).body,
    ).toBe('Spend today reached £8.15, 81% of the £10.00 daily budget. The alert is set at 80%.');
  });
});

describe('isNotificationHref', () => {
  it('accepts only the workspace-relative shapes', () => {
    expect(isNotificationHref(`settings/billing?alert=${SPA}`)).toBe(true);
    expect(isNotificationHref(`settings/billing?alert=${RUN}`)).toBe(false);
    expect(isNotificationHref(`settings/members?alert=${SPA}`)).toBe(false);
    expect(isNotificationHref(`runs/${RUN}`)).toBe(true);
    expect(isNotificationHref(`events?event=${EVT}`)).toBe(true);
    expect(isNotificationHref(`/runs/${RUN}`)).toBe(false);
    expect(isNotificationHref(`https://evil.example/runs/${RUN}`)).toBe(false);
    expect(isNotificationHref(`runs/${RUN}?x=1`)).toBe(false);
    expect(isNotificationHref(`runs/${EVT}`)).toBe(false);
    expect(isNotificationHref(42)).toBe(false);
  });
});

describe('notificationAge', () => {
  const now = new Date('2026-12-05T12:00:00.000Z');
  it.each([
    ['2026-12-05T12:00:00.000Z', 'just now'],
    ['2026-12-05T11:59:58.000Z', 'just now'],
    ['2026-12-05T11:59:30.000Z', '30s ago'],
    ['2026-12-05T11:55:00.000Z', '5m ago'],
    ['2026-12-05T09:00:00.000Z', '3h ago'],
    ['2026-12-01T12:00:00.000Z', '4d ago'],
    ['2026-12-05T12:01:00.000Z', 'just now'],
  ])('%s is %s', (createdAt, label) => {
    expect(notificationAge(createdAt, now)).toBe(label);
  });
});

describe('NOTIFICATION_COPY', () => {
  it('labels the bell with the unread count', () => {
    expect(NOTIFICATION_COPY.label(0)).toBe('Notifications');
    expect(NOTIFICATION_COPY.label(3)).toBe('Notifications, 3 unread');
  });
});

describe('markNotificationReadSchema', () => {
  it('accepts a notification ID only', () => {
    expect(
      markNotificationReadSchema.safeParse({ id: 'ntf_01jf0000000000000000000000' }).success,
    ).toBe(true);
    expect(markNotificationReadSchema.safeParse({ id: RUN }).success).toBe(false);
    expect(
      markNotificationReadSchema.safeParse({ id: 'ntf_01jf0000000000000000000000', x: 1 }).success,
    ).toBe(false);
  });
});

describe('notification wake-ups (D-133)', () => {
  it('reads the member a wake-up is for, as a subject-less notifications touch', () => {
    expect(notificationWakeOf(JSON.stringify({ t: 'notification', u: USR }))).toEqual({
      userId: USR,
      touch: { topic: 'notifications', subject: null },
    });
  });

  it('ignores anything else, and run touches ignore notification wake-ups', () => {
    expect(notificationWakeOf('not json')).toBeNull();
    expect(notificationWakeOf(JSON.stringify({ t: 'notification', u: 'someone' }))).toBeNull();
    expect(notificationWakeOf(JSON.stringify({ t: 'run', id: RUN }))).toBeNull();
    expect(touchForNotification(JSON.stringify({ t: 'notification', u: USR }))).toBeNull();
  });
});

describe('approval delegated (D-279)', () => {
  const notice = {
    kind: 'approval_delegated',
    approvalId: APR,
    title: 'Refund £40',
    flowName: 'Refunds',
    toUserId: USR,
    byName: 'Sam Lee',
    test: false,
  } as const;

  it('goes to the delegate only, not to roles', () => {
    expect(notificationRecipientRoles(notice)).toEqual([]);
    expect(notificationAudience(notice)).toEqual({ kind: 'members', userIds: [USR] });
  });

  it('says who handed it over and links to the approval', () => {
    expect(notificationContent(notice)).toMatchObject({
      kind: 'approval_delegated',
      title: 'Approval delegated to you',
      body: 'Refund £40 · Refunds · from Sam Lee',
      href: `approvals?approval=${APR}`,
      subjectId: APR,
      dedupeKey: `approval_delegated:${APR}`,
    });
  });

  it('counts the approval kinds as alert kinds, and nothing else', () => {
    expect(APPROVAL_ALERT_KINDS).toEqual([
      'approval_needed',
      'approval_sla_breached',
      'approval_delegated',
    ]);
    expect(isApprovalAlertKind('approval_delegated')).toBe(true);
    expect(isApprovalAlertKind('run_failed')).toBe(false);
    expect(isApprovalAlertKind('approval_decided')).toBe(false);
  });

  it('keeps role audiences, and none for kinds only external channels hear', () => {
    expect(
      notificationAudience({
        kind: 'approval_decided',
        approvalId: APR,
        title: 'T',
        flowName: 'F',
        decision: 'approved',
        decidedBy: null,
        test: false,
      }),
    ).toEqual({ kind: 'none' });
    expect(
      notificationAudience({
        kind: 'approval_sla_breached',
        approvalId: APR,
        title: 'T',
        flowName: 'F',
        test: false,
      }),
    ).toEqual({ kind: 'roles', roles: ['owner', 'admin'] });
  });
});
