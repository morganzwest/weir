// The dedicated LISTEN connection (BUILD_PLAN §3.5, risk R6): notifications arrive on the channels
// held, stop after UNLISTEN, and resume after the connection is killed and re-established.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase, ownerDatabase } from './client';
import { createNotificationListener, InvalidChannelError } from './listener';
import { runMigrations } from './migrate';

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const notify = (channel: string, payload: string) =>
  ownerDatabase().execute(sql`select pg_notify(${channel}, ${payload})`);

describe('notification listener', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('delivers notifications on listened channels only, and stops after unlisten', async () => {
    const received: [string, string][] = [];
    const listener = createNotificationListener({
      onNotification: (channel, payload) => received.push([channel, payload]),
    });
    try {
      await listener.listen('ws:ws_a');
      expect(listener.connected).toBe(true);
      await notify('ws:ws_a', '{"t":"event","id":"evt_1"}');
      await notify('ws:ws_b', '{"t":"event","id":"evt_2"}');
      await until(() => received.length >= 1);
      await notify('ws:ws_a', 'second');
      await until(() => received.length >= 2);
      expect(received).toEqual([
        ['ws:ws_a', '{"t":"event","id":"evt_1"}'],
        ['ws:ws_a', 'second'],
      ]);

      await listener.unlisten('ws:ws_a');
      await listener.listen('ws:ws_b');
      await notify('ws:ws_a', 'ignored');
      await notify('ws:ws_b', 'third');
      await until(() => received.length >= 3);
      expect(received.at(-1)).toEqual(['ws:ws_b', 'third']);
      expect(received).toHaveLength(3);
    } finally {
      await listener.close();
    }
  });

  it('refuses channel names that are not plain identifiers', async () => {
    const listener = createNotificationListener({ onNotification: () => undefined });
    try {
      await expect(listener.listen('ws"; drop table x; --')).rejects.toBeInstanceOf(
        InvalidChannelError,
      );
      await expect(listener.listen('')).rejects.toBeInstanceOf(InvalidChannelError);
      await expect(listener.listen(`ws:${'a'.repeat(63)}`)).rejects.toBeInstanceOf(
        InvalidChannelError,
      );
    } finally {
      await listener.close();
    }
  });

  it('reconnects with backoff after the connection is killed and listens again', async () => {
    const received: string[] = [];
    let connects = 0;
    let disconnects = 0;
    const listener = createNotificationListener({
      onNotification: (_channel, payload) => received.push(payload),
      onConnected: () => {
        connects += 1;
      },
      onDisconnected: () => {
        disconnects += 1;
      },
      backoff: { baseMs: 50, maxMs: 200 },
    });
    try {
      await listener.listen('ws:ws_c');
      expect(connects).toBe(1);

      await pg.psql(
        "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'weir-listen'",
      );
      await until(() => disconnects === 1);
      await until(() => connects === 2 && listener.connected);

      await notify('ws:ws_c', 'after reconnect');
      await until(() => received.includes('after reconnect'));
      expect([...listener.channels]).toEqual(['ws:ws_c']);
    } finally {
      await listener.close();
    }
  });
});
