import { describe, expect, it } from 'vitest';
import {
  AUTH_COPY,
  isReservedSlug,
  ORG_PLANS,
  ORG_ROLES,
  orgPlanLabel,
  orgSlugCandidates,
  passwordIssue,
  RESERVED_SLUGS,
  resetPasswordSchema,
  signInSchema,
  signUpSchema,
  slugifyOrgName,
  twoFactorChallengeSchema,
  twoFactorVerifySchema,
} from './auth';

describe('slugifyOrgName (D-02)', () => {
  it('lower-cases and joins words with hyphens', () => {
    expect(slugifyOrgName('Northquay Group')).toBe('northquay-group');
  });

  it('collapses runs of other characters and trims hyphens', () => {
    expect(slugifyOrgName('  --Acme & Sons, Ltd.!! ')).toBe('acme-sons-ltd');
  });

  it('drops accents rather than splitting words on them', () => {
    expect(slugifyOrgName('Café Zürich')).toBe('cafe-zurich');
  });

  it('cuts to 40 characters without leaving a trailing hyphen', () => {
    const slug = slugifyOrgName(`${'a'.repeat(39)} b`);
    expect(slug).toBe('a'.repeat(39));
    expect(slugifyOrgName('x'.repeat(60))).toHaveLength(40);
  });

  it('returns an empty string when nothing usable is left', () => {
    expect(slugifyOrgName('!!!')).toBe('');
    expect(slugifyOrgName('日本')).toBe('');
  });
});

describe('orgSlugCandidates (D-02)', () => {
  it('starts with the base slug and then appends -2, -3 and so on', () => {
    const candidates = [...orgSlugCandidates('Acme', 4)];
    expect(candidates).toEqual(['acme', 'acme-2', 'acme-3', 'acme-4']);
  });

  it('skips reserved slugs and keeps suffixed forms of them', () => {
    expect([...orgSlugCandidates('Admin', 2)]).toEqual(['admin-2', 'admin-3']);
  });

  it('pads names that are too short for the slug pattern', () => {
    expect([...orgSlugCandidates('Q', 2)]).toEqual(['q-org', 'q-org-2']);
    expect([...orgSlugCandidates('!!!', 1)]).toEqual(['org']);
  });

  it('shortens the base so the suffix still fits in 40 characters', () => {
    const [, second] = [...orgSlugCandidates('y'.repeat(60), 2)];
    expect(second).toBe(`${'y'.repeat(38)}-2`);
    expect(second).toHaveLength(40);
  });

  it('only yields slugs that match the D-02 pattern', () => {
    const pattern = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
    for (const name of ['A', 'Acme', '---x---', 'z'.repeat(80), 'Sign in', 'v1']) {
      for (const slug of orgSlugCandidates(name, 12)) {
        expect(slug).toMatch(pattern);
        expect(isReservedSlug(slug)).toBe(false);
      }
    }
  });
});

describe('reserved slugs', () => {
  it('contains the D-02 list', () => {
    expect(RESERVED_SLUGS).toContain('sign-in');
    expect(RESERVED_SLUGS).toContain('setup');
    expect(RESERVED_SLUGS).toContain('_ui');
    expect(isReservedSlug('api')).toBe(true);
    expect(isReservedSlug('acme')).toBe(false);
  });
});

describe('password rules (D-04)', () => {
  it('accepts 12 to 128 characters with no composition rules', () => {
    expect(passwordIssue('a'.repeat(12), 'x@example.com')).toBeUndefined();
    expect(passwordIssue('a'.repeat(128), 'x@example.com')).toBeUndefined();
  });

  it('rejects short and overlong passwords', () => {
    expect(passwordIssue('a'.repeat(11), 'x@example.com')).toBe(AUTH_COPY.passwordTooShort);
    expect(passwordIssue('a'.repeat(129), 'x@example.com')).toBe(AUTH_COPY.passwordTooLong);
  });

  it('rejects a password equal to the email, ignoring case and spaces', () => {
    expect(passwordIssue('Morgan.West@NQG.example', ' morgan.west@nqg.example ')).toBe(
      AUTH_COPY.passwordIsEmail,
    );
  });
});

describe('signUpSchema', () => {
  const valid = {
    name: 'Morgan West',
    email: 'Morgan.West@NQG.example',
    password: 'correct horse battery',
    organisationName: 'Northquay Group',
    terms: true,
  };

  it('normalises email and trims text', () => {
    const parsed = signUpSchema.parse({
      ...valid,
      name: '  Morgan West ',
      organisationName: ' Q IG ',
    });
    expect(parsed.email).toBe('morgan.west@nqg.example');
    expect(parsed.name).toBe('Morgan West');
    expect(parsed.organisationName).toBe('Q IG');
  });

  it('reports each field with the prototype copy', () => {
    const result = signUpSchema.safeParse({
      name: 'M',
      email: 'not-an-email',
      password: 'short',
      organisationName: 'Q',
      terms: false,
    });
    expect(result.success).toBe(false);
    const messages = Object.fromEntries(
      (result.error?.issues ?? []).map((issue) => [issue.path.join('.'), issue.message]),
    );
    expect(messages).toEqual({
      name: 'Enter your full name.',
      email: 'Enter a valid work email.',
      password: 'Use at least 12 characters.',
      organisationName: 'Enter your organisation name.',
      terms: 'You need to accept the terms to continue.',
    });
  });

  it('rejects a password equal to the email', () => {
    const result = signUpSchema.safeParse({ ...valid, password: 'morgan.west@nqg.example' });
    expect(result.error?.issues[0]?.path).toEqual(['password']);
  });
});

describe('signInSchema', () => {
  it('uses the sign-in copy', () => {
    const result = signInSchema.safeParse({ email: 'x', password: '' });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'Enter a valid work email address.',
      'Enter your password.',
    ]);
  });
});

describe('resetPasswordSchema', () => {
  it('requires a token and a valid new password', () => {
    expect(resetPasswordSchema.safeParse({ token: 'abc', password: 'a'.repeat(12) }).success).toBe(
      true,
    );
    expect(resetPasswordSchema.safeParse({ token: '', password: 'a'.repeat(12) }).success).toBe(
      false,
    );
  });
});

describe('ORG_ROLES', () => {
  it('lists the SPEC §2 roles from most to least privileged', () => {
    expect(ORG_ROLES).toEqual(['owner', 'admin', 'builder', 'approver', 'viewer']);
  });
});

describe('organisation plans (D-42)', () => {
  it('matches the organisations.plan check constraint', () => {
    expect(ORG_PLANS).toEqual(['trial', 'team', 'business', 'enterprise']);
  });

  it('labels each plan in sentence case and passes unknown values through', () => {
    expect(ORG_PLANS.map(orgPlanLabel)).toEqual(['Trial', 'Team', 'Business', 'Enterprise']);
    expect(orgPlanLabel('legacy')).toBe('legacy');
  });
});

describe('two-factor forms (D-36, D-137)', () => {
  it('accepts six digits, ignoring spaces, and asks for all six otherwise', () => {
    expect(twoFactorVerifySchema.parse({ code: '123 456' })).toEqual({ code: '123456' });
    const short = twoFactorVerifySchema.safeParse({ code: '12345' });
    expect(short.success).toBe(false);
    expect(short.error?.issues[0]?.message).toBe(AUTH_COPY.otpIncomplete);
  });

  it('checks the mode: six digits for the app, ten characters for a recovery code', () => {
    expect(
      twoFactorChallengeSchema.parse({ mode: 'totp', code: '000111', trustDevice: true }),
    ).toEqual({ mode: 'totp', code: '000111', trustDevice: true });
    expect(
      twoFactorChallengeSchema.parse({ mode: 'recovery', code: 'abcde-fghjk', trustDevice: false })
        .code,
    ).toBe('abcde-fghjk');
    const short = twoFactorChallengeSchema.safeParse({
      mode: 'recovery',
      code: 'abc-def',
      trustDevice: false,
    });
    expect(short.error?.issues[0]?.message).toBe(AUTH_COPY.recoveryCodeLength);
  });
});
