import { describe, expect, it } from 'vitest';
import { EXIT } from './errors';
import { fakeFetch, ME, runCli } from './test-helpers';

const KEY_ENV = { WEIR_API_KEY: 'cdt_x', WEIR_API_URL: 'https://api.weir.example.test' };

describe('weir', () => {
  it('prints both versions', async () => {
    const r = await runCli(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^weir \d+\.\d+\.\d+ \(sdk \d+\.\d+\.\d+, node /);
  });

  it('prints help for everything, a group and a command', async () => {
    expect((await runCli(['--help'])).stdout).toMatch(/flows push/);
    expect((await runCli(['runs'])).stdout).toMatch(/runs wait/);
    const one = await runCli(['runs', 'wait', '--help']);
    expect(one.code).toBe(0);
    expect(one.stdout).toMatch(/--timeout <dur>/);
  });

  it('exits 2 for an unknown command', async () => {
    const r = await runCli(['nope']);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toMatch(/Unknown command "nope"/);
  });

  it('exits 3 with a clear message when not signed in', async () => {
    const r = await runCli(['whoami']);
    expect(r.code).toBe(EXIT.notSignedIn);
    expect(r.stderr).toMatch(
      /Not signed in\. Run weir login --host .*WEIR_API_KEY and WEIR_API_URL/,
    );
    expect(r.stdout).toBe('');
  });

  it('refuses device sign-in for now', async () => {
    const r = await runCli(['login', '--device']);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toMatch(/WEIR_API_KEY/);
  });

  it('runs whoami with an API key, in JSON unchanged', async () => {
    const fetch = fakeFetch({ 'GET /v1/me': () => Response.json(ME) });
    const r = await runCli(['whoami', '--json'], { env: KEY_ENV, fetch });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(ME);
  });

  it('maps API errors to exit codes and prints the trace ID', async () => {
    const fetch = fakeFetch({
      'GET /v1/runs/run_1': () =>
        Response.json(
          {
            type: 'about:blank',
            title: 'Not found',
            status: 404,
            detail: 'Run not found.',
            traceId: 't1',
          },
          { status: 404 },
        ),
    });
    const r = await runCli(['runs', 'get', 'run_1'], { env: KEY_ENV, fetch });
    expect(r.code).toBe(EXIT.notFound);
    expect(r.stderr).toMatch(/Run not found\./);
    expect(r.stderr).toMatch(/Trace ID t1/);
  });

  it('asks for --yes instead of prompting without a terminal', async () => {
    const fetch = fakeFetch({
      'GET /v1/runs/run_1': () =>
        Response.json({ id: 'run_1', flowName: 'Late checkout', steps: [] }),
    });
    const r = await runCli(['runs', 'cancel', 'run_1'], { env: KEY_ENV, fetch });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toMatch(/Pass --yes/);
    expect(fetch.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('exits 6 when the gateway blocks an event, listing the failed checks', async () => {
    const fetch = fakeFetch({
      'POST /v1/events': () =>
        Response.json(
          {
            type: 'about:blank',
            title: 'Blocked',
            status: 422,
            detail: 'A gateway check blocked the event.',
            checks: [{ k: 'schema', ok: false, d: 'data.reservationId is required' }],
          },
          { status: 422 },
        ),
    });
    const r = await runCli(['events', 'publish', 'guest.checkin.early_request', '--data', '{}'], {
      env: KEY_ENV,
      fetch,
    });
    expect(r.code).toBe(EXIT.invalid);
    expect(r.stderr).toMatch(/schema: data\.reservationId is required/);
  });

  it('exits 8 from runs wait when the run failed', async () => {
    const fetch = fakeFetch({
      'GET /v1/runs/run_1': () =>
        Response.json({
          id: 'run_1',
          flowName: 'F',
          status: 'failed',
          steps: [],
          startedAt: null,
          endedAt: null,
        }),
    });
    const r = await runCli(['runs', 'wait', 'run_1', '--json'], {
      env: KEY_ENV,
      fetch,
    });
    expect(r.code).toBe(EXIT.runFailed);
    expect(JSON.parse(r.stdout).status).toBe('failed');
  });
});
