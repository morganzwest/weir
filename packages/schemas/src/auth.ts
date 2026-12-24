// Identity and access shapes shared by the console forms, server actions and services
// (FR-01, FR-10, FR-16, D-02, D-04). One schema per form, used on both sides of the wire, so the
// client shows the same messages the server enforces (CONVENTIONS §9).

import * as z from 'zod';

/** Organisation roles from SPEC §2, most to least privileged. Stored lower case in `members.role`. */
export const ORG_ROLES = ['owner', 'admin', 'builder', 'approver', 'viewer'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** Display labels for roles (sentence case, CONVENTIONS §10.3). */
export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  builder: 'Builder',
  approver: 'Approver',
  viewer: 'Viewer',
};

/** Organisation plans (D-42, `organisations.plan`). */
export const ORG_PLANS = ['trial', 'team', 'business', 'enterprise'] as const;
export type OrgPlan = (typeof ORG_PLANS)[number];

/** Display labels for plans, as the workspace switcher shows them (prototype shell §2.1). */
export const ORG_PLAN_LABELS: Record<OrgPlan, string> = {
  trial: 'Trial',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
};

/** The plan's label; an unknown value (not allowed by the check constraint) shows as-is. */
export function orgPlanLabel(plan: string): string {
  return (ORG_PLANS as readonly string[]).includes(plan) ? ORG_PLAN_LABELS[plan as OrgPlan] : plan;
}

/** Membership states (SPEC §10 `members.status`). Invites arrive in T7.5. */
export const MEMBER_STATUSES = ['active', 'invited', 'suspended'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

/** Validation and failure copy shared by client and server (prototype notes auth.md, D-04). */
export const AUTH_COPY = {
  nameRequired: 'Enter your full name.',
  signUpEmailInvalid: 'Enter a valid work email.',
  signInEmailInvalid: 'Enter a valid work email address.',
  resetEmailInvalid: 'Enter a valid email address.',
  passwordRequired: 'Enter your password.',
  passwordTooShort: 'Use at least 12 characters.',
  passwordTooLong: 'Use 128 characters or fewer.',
  passwordIsEmail: 'Choose a password that is different from your email address.',
  passwordBreached: 'This password has appeared in a data breach. Choose a different one.',
  organisationRequired: 'Enter your organisation name.',
  termsRequired: 'You need to accept the terms to continue.',
  signInFailed: 'Email or password is incorrect.',
  tooManyAttempts: 'Too many attempts. Try again in 15 minutes.',
  signUpClosed:
    'This Weir install already has an organisation. Ask its owner or an admin for an invitation.',
  signUpLimited: 'Too many sign-ups from your network. Try again in an hour.',
  resetLinkInvalid: 'This link has expired or has already been used.',
  somethingWentWrong: 'Something went wrong. Try again in a moment.',
  // Two-factor (D-04, D-36, D-137; prototype auth.md §4).
  otpIncomplete: 'Enter all 6 digits.',
  otpInvalid: 'That code is not valid. Try again.',
  recoveryCodeLength: 'Recovery codes have 10 characters.',
  recoveryCodeInvalid: 'That recovery code is not valid or has been used.',
  twoFactorExpired: 'Your sign-in has expired. Sign in again.',
  twoFactorTooManyCodes: 'Too many wrong codes. Sign in again.',
  twoFactorLocked: 'Too many wrong codes. Try again in 15 minutes.',
  confirmPasswordFailed: 'That password is not correct.',
  savedCodesRequired: 'Confirm you have saved your recovery codes.',
  // T7.2, D-160: passkeys, the profile page and the organisation's "Require two-factor".
  passkeyCancelled: 'Passkey sign-in was cancelled or timed out. Try again.',
  passkeyUnknown: 'This passkey is not registered with Weir. Sign in with your password.',
  passkeyUnsupported: 'This browser does not support passkeys.',
  passkeyFailed: 'The passkey could not be verified. Try again.',
  passkeyNameInvalid: 'Use up to 60 characters.',
  passkeyAlreadyRegistered: 'This passkey is already registered.',
  twoFactorRequiredByOrg:
    'Your organisation requires two-factor authentication, so it cannot be turned off.',
} as const;

/** Password length limits (D-04). */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Prototype email pattern (auth.md §3): something@something.tld, no spaces. */
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** RFC 5321 path limit. */
const EMAIL_MAX_LENGTH = 254;

const emailField = (message: string) =>
  z
    .string()
    .trim()
    .max(EMAIL_MAX_LENGTH, { message })
    .regex(EMAIL_PATTERN, { message })
    .transform((value) => value.toLowerCase());

const normaliseForCompare = (value: string) => value.trim().toLowerCase();

/**
 * The D-04 rule for a new password, as a message, or undefined when the password is acceptable.
 * The breached-password check is asynchronous and lives in @weir/auth.
 */
export function passwordIssue(password: string, email: string): string | undefined {
  if (password.length < PASSWORD_MIN_LENGTH) return AUTH_COPY.passwordTooShort;
  if (password.length > PASSWORD_MAX_LENGTH) return AUTH_COPY.passwordTooLong;
  if (email && normaliseForCompare(password) === normaliseForCompare(email)) {
    return AUTH_COPY.passwordIsEmail;
  }
  return undefined;
}

/** A new password on its own (reset form). Length only; the email rule needs the account email. */
export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, { message: AUTH_COPY.passwordTooShort })
  .max(PASSWORD_MAX_LENGTH, { message: AUTH_COPY.passwordTooLong });

/** Sign-up form (D-02: one form; FR-01). */
export const signUpSchema = z
  .object({
    name: z.string().trim().min(2, { message: AUTH_COPY.nameRequired }).max(120, {
      message: AUTH_COPY.nameRequired,
    }),
    email: emailField(AUTH_COPY.signUpEmailInvalid),
    password: newPasswordSchema,
    organisationName: z
      .string()
      .trim()
      .min(2, { message: AUTH_COPY.organisationRequired })
      .max(120, { message: AUTH_COPY.organisationRequired }),
    terms: z.literal(true, { message: AUTH_COPY.termsRequired }),
  })
  // Runs once the fields above are valid: the password must not be the email (D-04).
  .superRefine((value, ctx) => {
    const issue = passwordIssue(value.password, value.email);
    if (issue) ctx.addIssue({ code: 'custom', path: ['password'], message: issue });
  });
export type SignUpInput = z.input<typeof signUpSchema>;
export type SignUp = z.output<typeof signUpSchema>;

/** Sign-in form. Only presence is checked for the password: rules apply when it is set. */
export const signInSchema = z.object({
  email: emailField(AUTH_COPY.signInEmailInvalid),
  password: z
    .string()
    .min(1, { message: AUTH_COPY.passwordRequired })
    .max(PASSWORD_MAX_LENGTH, { message: AUTH_COPY.signInFailed }),
});
export type SignIn = z.output<typeof signInSchema>;

/** The 6-digit authenticator code (auth.md §4, D-137). Spaces are ignored. */
export const totpCodeSchema = z
  .string()
  .transform((value) => value.replace(/\s+/g, ''))
  .pipe(z.string().regex(/^\d{6}$/, { message: AUTH_COPY.otpIncomplete }));

/** A recovery code (D-36: `xxxxx-xxxxx`); hyphens and spaces are ignored when counting. */
export const recoveryCodeSchema = z
  .string()
  .trim()
  .refine((value) => value.replace(/[\s-]+/g, '').length === 10, {
    message: AUTH_COPY.recoveryCodeLength,
  });

/** The two-factor screen at sign-in (auth.md §4, D-137). */
export const twoFactorChallengeSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('totp'), code: totpCodeSchema, trustDevice: z.boolean() }),
  z.object({ mode: z.literal('recovery'), code: recoveryCodeSchema, trustDevice: z.boolean() }),
]);
export type TwoFactorChallenge = z.output<typeof twoFactorChallengeSchema>;

/** Two-factor setup, step 0: confirm the password before a secret is issued (D-137). */
export const twoFactorPasswordSchema = z.object({
  password: z
    .string()
    .min(1, { message: AUTH_COPY.passwordRequired })
    .max(PASSWORD_MAX_LENGTH, { message: AUTH_COPY.confirmPasswordFailed }),
});

/** Two-factor setup, step 1: the first code from the app (D-36). */
export const twoFactorVerifySchema = z.object({ code: totpCodeSchema });

/** Naming a passkey (T7.2): optional, up to 60 characters; blank uses the authenticator's name. */
export const passkeyNameSchema = z.object({
  name: z.string().trim().max(60, { message: AUTH_COPY.passkeyNameInvalid }),
});

/** Forgot password form (auth.md §6). */
export const forgotPasswordSchema = z.object({
  email: emailField(AUTH_COPY.resetEmailInvalid),
});

/** Set a new password from an emailed link (FR-16). */
export const resetPasswordSchema = z.object({
  token: z.string().min(1).max(512),
  password: newPasswordSchema,
});

/** Resend the verification email (D-03). */
export const resendVerificationSchema = z.object({
  email: emailField(AUTH_COPY.signUpEmailInvalid),
});

// --- Organisation slugs (D-02) ---------------------------------------------------------------

/** Slugs that would clash with routes, subdomains or support addresses (D-02). */
export const RESERVED_SLUGS = [
  // T7.2, D-160: the person's Profile and security page lives at /account.
  'account',
  'admin',
  'api',
  'app',
  'assets',
  'auth',
  'docs',
  'health',
  'help',
  'hooks',
  'invite',
  'login',
  'logout',
  'mcp',
  'new',
  // D-265: the consent screen of the workspace MCP server's OAuth is /oauth/authorize.
  'oauth',
  'reset-password',
  'scim',
  'settings',
  // ADR 0004: the first-run set-up link is /setup?token=...
  'setup',
  'sign-in',
  'sign-out',
  'sign-up',
  // T7.3, D-158: SAML service provider routes (/sso/saml/{orgId}/acs and /metadata).
  'sso',
  'static',
  'status',
  'support',
  'two-factor',
  'forgot-password',
  'v1',
  'verify-email',
  'www',
  '_ui',
] as const;

const RESERVED = new Set<string>(RESERVED_SLUGS);

export const SLUG_MAX_LENGTH = 40;
/** D-02 slug pattern: 3 to 40 of `[a-z0-9-]`, starting and ending with a letter or digit. */
export const ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

export function isReservedSlug(slug: string): boolean {
  return RESERVED.has(slug);
}

const trimHyphens = (value: string) => value.replace(/^-+|-+$/g, '');

/**
 * D-02 slug of an organisation name: lower case, accents dropped, runs of characters outside
 * `[a-z0-9]` become `-`, trimmed of `-`, at most 40 characters. May be empty or too short; use
 * `orgSlugCandidates` for something that is always valid.
 */
export function slugifyOrgName(name: string): string {
  const ascii = name.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const dashed = trimHyphens(ascii.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  return trimHyphens(dashed.slice(0, SLUG_MAX_LENGTH));
}

/**
 * Slugs to try in order for a new organisation: the base slug, then `-2`, `-3`, … (D-02). Reserved
 * slugs are skipped. Names whose slug is shorter than 3 characters get `-org` appended (an empty
 * slug becomes `org`), so every candidate matches `ORG_SLUG_PATTERN`.
 */
export function* orgSlugCandidates(name: string, limit = 50): Generator<string> {
  let base = slugifyOrgName(name);
  if (base.length === 0) base = 'org';
  else if (base.length < 3) base = `${base}-org`;
  let yielded = 0;
  for (let n = 1; yielded < limit; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const slug = `${trimHyphens(base.slice(0, SLUG_MAX_LENGTH - suffix.length))}${suffix}`;
    if (!isReservedSlug(slug) && ORG_SLUG_PATTERN.test(slug)) {
      yielded += 1;
      yield slug;
    }
  }
}
