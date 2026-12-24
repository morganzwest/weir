// Loads Settings > Security "Two-factor authentication" (T7.2, D-160) for the request's tenant: the
// organisation's setting, its members without a second factor, and whether the viewer may change
// it (`members:manage`, Owner and Admin).

import { can, parseSignInMethod, sessionSatisfiesTwoFactor } from '@weir/auth';
import { getTwoFactorPolicy } from '@weir/core';
import { getSession } from '../../../../../server/session';
import type { TenantContext } from '../../../../../server/tenant-context';
import { TwoFactorPolicyCard } from './two-factor-policy';

export async function TwoFactorPolicySection({
  ctx,
  params,
}: {
  ctx: TenantContext;
  params: { org: string; ws: string };
}) {
  const [policy, session] = await Promise.all([getTwoFactorPolicy(ctx.tenant), getSession()]);
  const selfNonCompliant = session
    ? !sessionSatisfiesTwoFactor({
        totpEnabled:
          (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true,
        signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
      })
    : false;
  return (
    <TwoFactorPolicyCard
      params={params}
      requireMfa={policy.requireMfa}
      nonCompliant={policy.nonCompliant}
      canManage={can(ctx, 'members:manage')}
      selfNonCompliant={selfNonCompliant}
    />
  );
}
