import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { pgBossQueueOptions, positionalSql } from './job-queue';

const dialect = new PgDialect();
function render(text: string, values: unknown[] = []) {
  const { sql, params } = dialect.sqlToQuery(positionalSql(text, values));
  return { sql, params };
}

describe('positionalSql (pg-boss statements on a Drizzle transaction, D-103)', () => {
  it('binds each $n to its value, also when a parameter repeats', () => {
    expect(render('select $1::int, $2::text, $1::int', [7, 'x'])).toEqual({
      sql: 'select $1::int, $2::text, $3::int',
      params: [7, 'x', 7],
    });
  });

  it('passes arrays as one parameter', () => {
    expect(render('select * from t where id = any($1)', [['a', 'b']])).toEqual({
      sql: 'select * from t where id = any($1)',
      params: [['a', 'b']],
    });
  });

  it('leaves $n inside quotes, identifiers, dollar quotes and comments alone', () => {
    const text = [
      'select \'$1\' as a, "col$2" as b, $$ $1 $$ as c, $fn$ $2 $fn$ as d -- $1',
      '/* $2 */ , $1 as e',
    ].join('\n');
    const query = render(text, ['v']);
    expect(query.params).toEqual(['v']);
    expect(query.sql).toBe(text);
  });

  it('refuses a statement that uses more values than it has', () => {
    expect(() => positionalSql('select $2', ['only one'])).toThrow(RangeError);
  });

  it('runs statements without parameters unchanged', () => {
    expect(render('select 1; select 2')).toEqual({ sql: 'select 1; select 2', params: [] });
  });
});

describe('pgBossQueueOptions', () => {
  it('maps a queue definition to pg-boss options', () => {
    expect(
      pgBossQueueOptions({
        name: 'run.start',
        retryLimit: 5,
        retryDelaySeconds: 1,
        retryBackoff: true,
        retryDelayMaxSeconds: 300,
        expireInSeconds: 60,
      }),
    ).toEqual({
      retryLimit: 5,
      retryDelay: 1,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 60,
    });
  });

  it('adds the policy, notify and heartbeat of queues that set them (D-104)', () => {
    expect(
      pgBossQueueOptions({
        name: 'run.advance',
        retryLimit: 10,
        retryDelaySeconds: 1,
        retryBackoff: true,
        retryDelayMaxSeconds: 300,
        expireInSeconds: 900,
        policy: 'short',
        notify: true,
        heartbeatSeconds: 30,
      }),
    ).toMatchObject({ policy: 'short', notify: true, heartbeatSeconds: 30, expireInSeconds: 900 });
  });

  it('leaves out the maximum delay of a queue without backoff (pg-boss refuses it)', () => {
    expect(
      pgBossQueueOptions({
        name: 'hubspot.poll',
        retryLimit: 0,
        retryDelaySeconds: 0,
        retryBackoff: false,
        retryDelayMaxSeconds: 0,
        expireInSeconds: 60,
      }),
    ).toEqual({ retryLimit: 0, retryDelay: 0, retryBackoff: false, expireInSeconds: 60 });
  });
});
