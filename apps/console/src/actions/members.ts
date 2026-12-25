'use server';

// Settings > Members server actions (T7.5, SPEC FR-14, D-36, D-163). Each re-reads the tenant
// context from the session (D-88) and calls the @weir/core members service, which authorises
// (`members:manage`), applies the owner rules, validates and runs in withTenant(). Domain errors
// become `{ ok: false, code, error }`; nothing else about them reaches the browser, and no
// address or name is logged.

import {
  changeMemberRole,
  type InvitationLink,
  type InviteResult,
  inviteMembers,
  type MembersActor,
  removeMember,
  resendInvitation,
  resetMemberTwoFactor,
  revokeInvitation,
} from '@weir/core';
import { isWeirError, type OrgRole, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { membersDeps } from '../server/members';
import { getTenantContext, type TenantParams } from '../server/tenant-context';

export type MembersActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'members-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: TenantParams,
  fn: (actor: MembersActor) => Promise<T>,
): Promise<MembersActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  const actor: MembersActor = {
    tenant: ctx.tenant,
    role: ctx.role,
    user: { id: ctx.user.id, name: ctx.user.name },
  };
  try {
    return { ok: true, value: await fn(actor) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of error.issues) {
        const key = issue.path || 'form';
        if (!(key in fieldErrors)) fieldErrors[key] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fieldErrors };
    }
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'members action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

/** "Send invites". */
export async function inviteMembersAction(
  params: TenantParams,
  input: unknown,
): Promise<MembersActionResult<InviteResult>> {
  return run('invite', params, (actor) => inviteMembers(actor, input, membersDeps()));
}

/** "Resend invite", or "New link" when the install cannot send email. */
export async function resendInvitationAction(
  params: TenantParams,
  invitationId: string,
): Promise<MembersActionResult<{ email: string; link: InvitationLink | null }>> {
  return run('resend', params, async (actor) => {
    const { email, link } = await resendInvitation(actor, { invitationId }, membersDeps());
    return { email, link };
  });
}

/** "Revoke invite". */
export async function revokeInvitationAction(
  params: TenantParams,
  invitationId: string,
): Promise<MembersActionResult<{ email: string }>> {
  return run('revoke', params, (actor) => revokeInvitation(actor, { invitationId }));
}

/** The row's role select. */
export async function changeMemberRoleAction(
  params: TenantParams,
  memberId: string,
  role: string,
): Promise<MembersActionResult<{ name: string; role: OrgRole; changed: boolean }>> {
  return run('role', params, (actor) => changeMemberRole(actor, { memberId, role }));
}

/** "Remove from organisation". */
export async function removeMemberAction(
  params: TenantParams,
  memberId: string,
): Promise<MembersActionResult<{ name: string }>> {
  return run('remove', params, (actor) => removeMember(actor, { memberId }));
}

/** "Reset two-factor". */
export async function resetMemberTwoFactorAction(
  params: TenantParams,
  memberId: string,
): Promise<MembersActionResult<{ name: string }>> {
  return run('reset-2fa', params, (actor) => resetMemberTwoFactor(actor, { memberId }));
}
