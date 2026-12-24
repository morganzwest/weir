import { describe, expect, it } from 'vitest';
import { CREATE_KEY_USAGE, parseCreateKeyArgs } from './admin-script';

describe('parseCreateKeyArgs', () => {
  it('reads the options, lower-cases the email and applies the defaults', () => {
    expect(
      parseCreateKeyArgs(['--', '--email', ' Morgan@NQG.example ', '--name', 'Demo key']),
    ).toEqual({
      ok: true,
      args: {
        email: 'morgan@nqg.example',
        orgSlug: undefined,
        workspace: undefined,
        input: { name: 'Demo key', scopes: ['events:write'], expiresInDays: 90 },
      },
    });
  });

  it('splits scopes and maps expiry choices', () => {
    const parsed = parseCreateKeyArgs([
      '--email=a@b.example',
      '--name=Relay',
      '--org=nqg',
      '--workspace=Production',
      '--scopes=events:write, contracts:call',
      '--expires=never',
    ]);
    expect(parsed).toEqual({
      ok: true,
      args: {
        email: 'a@b.example',
        orgSlug: 'nqg',
        workspace: 'Production',
        input: { name: 'Relay', scopes: ['events:write', 'contracts:call'], expiresInDays: null },
      },
    });
    for (const [flag, days] of [
      ['30', 30],
      ['365', 365],
    ] as const) {
      const result = parseCreateKeyArgs(['--email=a@b.example', '--name=R', `--expires=${flag}`]);
      expect(result.ok && result.args.input.expiresInDays).toBe(days);
    }
  });

  it('explains what is wrong', () => {
    expect(parseCreateKeyArgs(['--name', 'x'])).toMatchObject({ ok: false, help: false });
    expect(parseCreateKeyArgs(['--email=a@b.example', '--name=x', '--expires=7'])).toEqual({
      ok: false,
      message: '--expires must be 30, 90, 365 or never.',
      help: false,
    });
    expect(parseCreateKeyArgs(['--bogus'])).toMatchObject({ ok: false, help: false });
    expect(parseCreateKeyArgs(['--help'])).toEqual({
      ok: false,
      message: CREATE_KEY_USAGE,
      help: true,
    });
  });
});
