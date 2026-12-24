import type { AircallConnectionView } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  aircallChanges,
  aircallEventLabels,
  aircallStatusBadge,
  toggleAircallEvent,
} from './aircall';

const connection: AircallConnectionView = {
  id: 'acn_01kbqz3t5ee8j9w0r5w1y2z3a4',
  name: 'Reservations',
  companyName: 'Arvel',
  status: 'active',
  triggers: ['aircall.call.missed', 'aircall.voicemail.left'],
  webhook: true,
  webhookSetup: 'weir',
  lastWebhookAt: null,
  lastError: null,
  actionPrefix: null,
  actions: [],
  createdAt: '2026-12-13T10:00:00.000Z',
};

describe('Aircall card helpers (D-351)', () => {
  it('lists events as words in the canonical order', () => {
    expect(aircallEventLabels(['aircall.voicemail.left', 'aircall.call.missed'])).toEqual([
      'Missed call',
      'Voicemail left',
    ]);
  });

  it('toggles an event and keeps the order', () => {
    expect(toggleAircallEvent(['aircall.voicemail.left'], 'aircall.call.missed', true)).toEqual([
      'aircall.call.missed',
      'aircall.voicemail.left',
    ]);
    expect(toggleAircallEvent(['aircall.call.missed'], 'aircall.call.missed', false)).toEqual([]);
  });

  it('sends only what changed, and the key only when both parts are given', () => {
    expect(
      aircallChanges(connection, {
        name: ' Reservations ',
        triggers: ['aircall.voicemail.left', 'aircall.call.missed'],
      }),
    ).toEqual({});
    expect(
      aircallChanges(connection, {
        name: 'Front desk',
        triggers: ['aircall.call.missed'],
        apiId: ' id ',
        apiToken: ' token ',
      }),
    ).toEqual({
      name: 'Front desk',
      triggers: ['aircall.call.missed'],
      apiId: 'id',
      apiToken: 'token',
    });
  });

  it('shows paused, no webhook or active', () => {
    expect(aircallStatusBadge({ ...connection, status: 'paused' }).label).toBe('Paused');
    expect(aircallStatusBadge({ ...connection, webhook: false }).label).toBe('No webhook');
    expect(aircallStatusBadge(connection).label).toBe('Active');
  });
});
