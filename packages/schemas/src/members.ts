// Members and invitations (T7.5, FR-01, FR-14, D-03, D-36, D-163; prototype gov-pages §4.3 and
// auth.md §7): the invite dialog, role changes, the invitation acceptance form and the sign-up
// wizard's provider and invite steps. One schema per form, used on both sides of the wire.

import * as z from 'zod';
import { AUTH_COPY, ORG_ROLES, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './auth';

/** Roles an invitation may grant (prototype order of the dialog's select). Never Owner. */
export const INVITE_ROLES = ['builder', 'approver', 'viewer', 'admin'] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

/** How long an invitation link works (D-163). */
export const INVITATION_TTL_DAYS = 7;
/** People one invite dialog (or the sign-up wizard) may invite at once (D-163). */
export const MAX_INVITES_PER_REQUEST = 50;
/** A resend is refused within this many seconds of the last email (D-163). */
export const INVITE_RESEND_COOLDOWN_SECONDS = 60;

/** Providers offered by the sign-up wizard (auth.md §7 step 3; Azure OpenAI only in Settings). */
export const SIGN_UP_PROVIDERS = ['anthropic', 'openai', 'google', 'mistral'] as const;
export type SignUpProvider = (typeof SIGN_UP_PROVIDERS)[number];

export const MEMBERS_COPY = {
  emailsRequired: 'Add at least one email.',
  tooManyEmails: `Invite up to ${MAX_INVITES_PER_REQUEST} people at a time.`,
  lastOwner: 'An organisation needs at least one owner. Make someone else an owner first.',
  ownerOnly: 'Only an owner can change, remove or reset another owner, or make someone an owner.',
  notYourself: 'You cannot do this to your own membership.',
  memberNotFound: 'This member is no longer in the organisation.',
  invitationNotFound: 'This invitation no longer exists.',
  resendTooSoon: 'An invite was sent less than a minute ago. Try again shortly.',
  invitationExpired:
    'This invitation has expired. Ask an admin of the organisation to send a new one.',
  invitationUsed: 'This invitation has already been used or was revoked.',
  /** The invitation page for a link that is unknown, used or revoked (indistinguishable). */
  invitationLinkInvalid:
    'This invitation link is not valid. It may have been used, revoked or copied incorrectly. Ask an admin of the organisation to send a new one.',
  invitationWrongUser:
    'This invitation was sent to a different email address. Sign out, then sign in with that address.',
  invitationHasAccount: 'This email already has a Weir account. Sign in to accept the invitation.',
  alreadyMember: 'You are already a member of this organisation.',
} as const;

/** Prototype email pattern (auth.md §3, as `AUTH_COPY` uses it). */
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const EMAIL_MAX_LENGTH = 254;

export interface ParsedEmailList {
  /** Valid addresses, lower case, first occurrence order, no duplicates. */
  emails: string[];
  /** Tokens that are not email addresses, as typed. */
  invalid: string[];
}

/** Splits a textarea on whitespace, commas and semicolons (prototype: whitespace and commas). */
export function parseEmailList(raw: string): ParsedEmailList {
  const emails: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(/[\s,;]+/)) {
    if (!token) continue;
    if (token.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(token)) {
      if (!invalid.includes(token)) invalid.push(token);
      continue;
    }
    const email = token.toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    emails.push(email);
  }
  return { emails, invalid };
}

/** "Check a, b" (prototype), at most five tokens shown. */
export function invalidEmailsMessage(invalid: readonly string[]): string {
  const shown = invalid.slice(0, 5).join(', ');
  return `Check ${shown}${invalid.length > 5 ? ` and ${invalid.length - 5} more` : ''}`;
}

/** An email list field: at least one, all valid, at most MAX_INVITES_PER_REQUEST. */
function emailListField(options: { required: boolean }) {
  return z
    .string()
    .max(20_000, { message: MEMBERS_COPY.tooManyEmails })
    .transform((raw, ctx) => {
      const { emails, invalid } = parseEmailList(raw);
      if (invalid.length > 0) {
        ctx.addIssue({ code: 'custom', message: invalidEmailsMessage(invalid) });
        return z.NEVER;
      }
      if (options.required && emails.length === 0) {
        ctx.addIssue({ code: 'custom', message: MEMBERS_COPY.emailsRequired });
        return z.NEVER;
      }
      if (emails.length > MAX_INVITES_PER_REQUEST) {
        ctx.addIssue({ code: 'custom', message: MEMBERS_COPY.tooManyEmails });
        return z.NEVER;
      }
      return emails;
    });
}

/** Invite dialog: "Email addresses" and "Role" (Builder by default). */
export const inviteMembersSchema = z.strictObject({
  emails: emailListField({ required: true }),
  role: z.enum(INVITE_ROLES, { message: 'Choose a role.' }).default('builder'),
});
export type InviteMembersInput = z.input<typeof inviteMembersSchema>;

const memberIdField = z
  .string()
  .regex(/^mem_[0-7][0-9a-hjkmnp-tv-z]{25}$/, { message: MEMBERS_COPY.memberNotFound });
const invitationIdField = z
  .string()
  .regex(/^inv_[0-7][0-9a-hjkmnp-tv-z]{25}$/, { message: MEMBERS_COPY.invitationNotFound });

export const changeMemberRoleSchema = z.strictObject({
  memberId: memberIdField,
  role: z.enum(ORG_ROLES, { message: 'Choose a role.' }),
});

export const memberRefSchema = z.strictObject({ memberId: memberIdField });
export const invitationRefSchema = z.strictObject({ invitationId: invitationIdField });

/** The link's secret: 32 random bytes, base64url (43 characters). */
export const invitationTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, { message: MEMBERS_COPY.invitationUsed });

/** Accepting as a new person: full name and a password (D-04 rules; the email is the invite's). */
export const acceptInvitationNewSchema = z.strictObject({
  token: invitationTokenSchema,
  name: z
    .string()
    .trim()
    .min(2, { message: AUTH_COPY.nameRequired })
    .max(120, { message: AUTH_COPY.nameRequired }),
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, { message: AUTH_COPY.passwordTooShort })
    .max(PASSWORD_MAX_LENGTH, { message: AUTH_COPY.passwordTooLong }),
});
export type AcceptInvitationNewInput = z.input<typeof acceptInvitationNewSchema>;

/**
 * The sign-up wizard's steps 3 and 4 (auth.md §7): providers ticked, each with an optional key,
 * and teammates to invite as Builders. Step 1 and 2 fields are `signUpSchema`'s.
 */
export const signUpExtrasSchema = z.strictObject({
  providers: z
    .array(
      z.strictObject({
        provider: z.enum(SIGN_UP_PROVIDERS),
        apiKey: z.string().trim().max(512, { message: 'Check the key.' }).default(''),
      }),
    )
    .max(SIGN_UP_PROVIDERS.length)
    .default([]),
  invites: emailListField({ required: false }).default([]),
});
export type SignUpExtrasInput = z.input<typeof signUpExtrasSchema>;
export type SignUpExtras = z.output<typeof signUpExtrasSchema>;

/** A display name for an invited address (prototype: the local part). */
export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
