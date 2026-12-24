import { createECDH, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  alertPreferencesSchema,
  COVER_COPY,
  coverInputSchema,
  coverState,
  DEFAULT_ALERT_PREFERENCES,
  dayInZone,
  daysBetween,
  formatDay,
  formatDueAt,
  isIsoDay,
  normaliseAlertKinds,
  notificationEmailJobSchema,
  notificationPushJobSchema,
  PUSH_COPY,
  parsePushEndpoint,
  pushAlertTitle,
  pushSubscriptionInputSchema,
  readAlertPreferences,
  removePushDeviceSchema,
  slaLine,
  slaWords,
  vapidKeysFromEnv,
} from './alerts';

const USR = 'usr_01jf0000000000000000000000';
const ORG = 'org_01jf0000000000000000000000';
const WS = 'ws_01jf0000000000000000000000';
const APR = 'apr_01jf0000000000000000000000';
const PSH = 'psh_01jf0000000000000000000000';

function browserKeys() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return {
    p256dh: ua.getPublicKey().toString('base64url'),
    auth: Buffer.alloc(16, 1).toString('base64url'),
  };
}

describe('alert preferences (D-281)', () => {
  it('defaults to no email and browser alerts for every kind', () => {
    expect(DEFAULT_ALERT_PREFERENCES).toEqual({
      email: [],
      push: ['approval_needed', 'approval_sla_breached', 'approval_delegated'],
    });
    expect(readAlertPreferences(null)).toEqual(DEFAULT_ALERT_PREFERENCES);
  });

  it('keeps known kinds once, in a fixed order', () => {
    expect(
      normaliseAlertKinds([
        'approval_delegated',
        'run_failed',
        'approval_needed',
        'approval_needed',
      ]),
    ).toEqual(['approval_needed', 'approval_delegated']);
    expect(
      readAlertPreferences({ emailKinds: ['approval_sla_breached', 'x'], pushKinds: [] }),
    ).toEqual({ email: ['approval_sla_breached'], push: [] });
  });

  it('accepts only the listed kinds', () => {
    expect(
      alertPreferencesSchema.parse({ email: ['approval_delegated', 'approval_needed'], push: [] }),
    ).toEqual({ email: ['approval_needed', 'approval_delegated'], push: [] });
    expect(alertPreferencesSchema.safeParse({ email: ['run_failed'], push: [] }).success).toBe(
      false,
    );
    expect(alertPreferencesSchema.safeParse({ email: [] }).success).toBe(false);
  });
});

describe('browser alerts (D-282)', () => {
  it('accepts https endpoints on the known push services only', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-db5p.notify.windows.com/w/?token=abc',
      'https://web.push.apple.com/QGx',
    ]) {
      expect(parsePushEndpoint(endpoint)?.toString()).toBe(endpoint);
    }
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://push.services.mozilla.com.evil.example/x',
      'https://.push.apple.com/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://127.0.0.1/x',
      'not a url',
      `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
    ]) {
      expect(parsePushEndpoint(endpoint)).toBeNull();
    }
  });

  it('checks the browser subscription and the device name', () => {
    const keys = browserKeys();
    const ok = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys,
      deviceLabel: ' Chrome on Windows ',
    };
    expect(pushSubscriptionInputSchema.parse(ok).deviceLabel).toBe('Chrome on Windows');
    const fail = (patch: Record<string, unknown>) =>
      pushSubscriptionInputSchema.safeParse({ ...ok, ...patch }).error?.issues[0]?.message;
    expect(fail({ endpoint: 'https://example.com/push' })).toBe(PUSH_COPY.endpoint);
    expect(fail({ keys: { ...keys, auth: 'short' } })).toBe(PUSH_COPY.keys);
    expect(fail({ deviceLabel: '  ' })).toBe(PUSH_COPY.label);
    expect(fail({ expirationTime: null })).toBeDefined();
  });

  it('reads VAPID keys only when both are well formed', () => {
    const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'jwk',
    });
    const raw = (value: string | undefined) => Buffer.from(value ?? '', 'base64url');
    const publicKey = Buffer.concat([Buffer.from([4]), raw(jwk.x), raw(jwk.y)]).toString(
      'base64url',
    );
    const privateKey = jwk.d ?? '';
    expect(
      vapidKeysFromEnv({ WEIR_VAPID_PUBLIC_KEY: publicKey, WEIR_VAPID_PRIVATE_KEY: privateKey }),
    ).toEqual({ publicKey, privateKey });
    expect(vapidKeysFromEnv({ WEIR_VAPID_PUBLIC_KEY: publicKey })).toBeNull();
    expect(
      vapidKeysFromEnv({ WEIR_VAPID_PUBLIC_KEY: 'abc', WEIR_VAPID_PRIVATE_KEY: privateKey }),
    ).toBeNull();
    expect(vapidKeysFromEnv({})).toBeNull();
  });

  it('removes a device by ID or by its endpoint', () => {
    expect(removePushDeviceSchema.safeParse({ id: PSH }).success).toBe(true);
    expect(
      removePushDeviceSchema.safeParse({ endpoint: 'https://fcm.googleapis.com/x' }).success,
    ).toBe(true);
    expect(removePushDeviceSchema.safeParse({ id: 'apr_x' }).success).toBe(false);
    expect(removePushDeviceSchema.safeParse({}).success).toBe(false);
  });

  it('titles an alert with the heading and the flow only', () => {
    expect(pushAlertTitle('approval_needed', ' Early   check-in ')).toBe(
      'Approval needed: Early check-in',
    );
    expect(pushAlertTitle('approval_delegated', 'x'.repeat(200))).toHaveLength(120);
  });
});

describe('out-of-office cover (D-280)', () => {
  it('knows real calendar days and counts between them', () => {
    expect(isIsoDay('2028-02-29')).toBe(true);
    expect(isIsoDay('2026-02-29')).toBe(false);
    expect(isIsoDay('2026-1-01')).toBe(false);
    expect(daysBetween('2026-12-30', '2027-01-02')).toBe(3);
    expect(formatDay('2026-12-12')).toBe('12 Dec 2026');
  });

  it('takes today in the organisation’s time zone', () => {
    const now = new Date('2026-12-08T13:00:00.000Z');
    expect(dayInZone(now, 'Europe/London')).toBe('2026-12-08');
    expect(dayInZone(now, 'Pacific/Auckland')).toBe('2026-12-09');
  });

  it('checks the dates and the cover', () => {
    const ok = { coverUserId: USR, startsOn: '2026-12-10', endsOn: '2026-12-12' };
    expect(coverInputSchema.parse(ok)).toEqual(ok);
    const message = (patch: Record<string, unknown>) =>
      coverInputSchema.safeParse({ ...ok, ...patch }).error?.issues[0]?.message;
    expect(message({ endsOn: '2026-12-09' })).toBe(COVER_COPY.order);
    expect(message({ endsOn: '2027-12-10' })).toBe(COVER_COPY.tooLong);
    expect(message({ startsOn: '2026-13-01' })).toBe(COVER_COPY.day);
    expect(message({ coverUserId: 'someone' })).toBe(COVER_COPY.chooseCover);
    // 365 days, first and last included, is the most.
    expect(
      coverInputSchema.safeParse({ ...ok, startsOn: '2026-01-01', endsOn: '2026-12-31' }).success,
    ).toBe(true);
  });

  it('says whether a cover is upcoming, active or ended', () => {
    const cover = { startsOn: '2026-12-10', endsOn: '2026-12-12' };
    expect(coverState(cover, '2026-12-09')).toBe('upcoming');
    expect(coverState(cover, '2026-12-10')).toBe('active');
    expect(coverState(cover, '2026-12-12')).toBe('active');
    expect(coverState(cover, '2026-12-13')).toBe('ended');
    expect(COVER_COPY.coveringFor('Sam Lee')).toBe('Covering for Sam Lee');
  });
});

describe('alert delivery (D-281, D-282)', () => {
  it('carries IDs only in jobs', () => {
    const email = {
      orgId: ORG,
      workspaceId: WS,
      userId: USR,
      kind: 'approval_needed',
      approvalId: APR,
    };
    expect(notificationEmailJobSchema.parse(email)).toEqual(email);
    expect(notificationEmailJobSchema.safeParse({ ...email, title: 'Refund' }).success).toBe(false);
    expect(notificationPushJobSchema.safeParse({ ...email, subscriptionId: PSH }).success).toBe(
      true,
    );
    expect(notificationPushJobSchema.safeParse(email).success).toBe(false);
  });

  it('words the SLA for an email', () => {
    expect(slaWords('PT15M')).toBe('15 minutes');
    expect(slaWords('PT1H30M')).toBe('1 hour 30 minutes');
    expect(slaWords('P1D')).toBe('1 day');
    expect(formatDueAt('2026-12-08T14:05:00.000Z', 'Europe/London')).toBe('14:05 on 8 Dec 2026');
    expect(formatDueAt('2026-07-08T14:05:00.000Z', 'Europe/London')).toBe('15:05 on 8 Jul 2026');
    expect(slaLine('PT4H', '2026-12-08T14:05:00.000Z', 'Europe/London')).toBe(
      '4 hours, due 14:05 on 8 Dec 2026 (Europe/London)',
    );
  });
});
