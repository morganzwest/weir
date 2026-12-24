import { describe, expect, it } from 'vitest';
import { type CommandSpec, commandWords, route } from './command';
import { CliError, EXIT } from './errors';
import { COMMANDS } from './main';

describe('commandWords', () => {
  it('skips flags and the value of --profile', () => {
    expect(
      commandWords(['--profile', 'sandbox', 'runs', 'list', '--json']).map((w) => w.word),
    ).toEqual(['runs', 'list']);
  });

  it('stops at two words', () => {
    expect(commandWords(['runs', 'get', 'run_1']).map((w) => w.word)).toEqual(['runs', 'get']);
  });
});

describe('route', () => {
  it('finds a two-word command and its flags and positionals', () => {
    const r = route(['runs', 'get', 'run_01', '--json'], COMMANDS);
    expect(r.spec?.path).toEqual(['runs', 'get']);
    expect(r.values.json).toBe(true);
    expect(r.positionals).toEqual(['run_01']);
  });

  it('prefers a two-word command over a one-word one', () => {
    expect(route(['profiles', 'rm', 'old'], COMMANDS).spec?.path).toEqual(['profiles', 'rm']);
    expect(route(['profiles'], COMMANDS).spec?.path).toEqual(['profiles']);
  });

  it('keeps a positional after a one-word command', () => {
    const r = route(['switch', 'sandbox'], COMMANDS);
    expect(r.spec?.path).toEqual(['switch']);
    expect(r.positionals).toEqual(['sandbox']);
  });

  it('accepts global flags before the command and short flags', () => {
    const r = route(['--profile', 'ci', 'runs', 'cancel', 'run_1', '-y'], COMMANDS);
    expect(r.values.profile).toBe('ci');
    expect(r.values.yes).toBe(true);
  });

  it('refuses unknown flags as a usage error', () => {
    try {
      route(['runs', 'list', '--nope'], COMMANDS);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.usage);
      expect((error as CliError).message).toMatch(/weir runs list --help/);
    }
  });

  it('checks the number of positionals', () => {
    expect(() => route(['runs', 'get'], COMMANDS)).toThrow(/Usage: weir runs get/);
  });

  it('reports the group when no command matches', () => {
    const r = route(['runs'], COMMANDS);
    expect(r.spec).toBeNull();
    expect(r.group).toBe('runs');
  });

  it('has no duplicate command paths', () => {
    const paths = COMMANDS.map((c: CommandSpec) => c.path.join(' '));
    expect(new Set(paths).size).toBe(paths.length);
  });
});
