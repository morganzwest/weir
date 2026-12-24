// Profile and security (prototype gov-pages §5 "Profile and security", T7.2, FR-10, FR-11, D-36,
// D-37, D-160): name and email, the authenticator app (set up, regenerate recovery codes, turn
// off) and passkeys (add, remove). Signed in only; reached from the account menu. Links to the
// per-organisation Profile tabs (D-281).

import { defaultWorkspace, listOwnCliSessions, organisationsRequiringTwoFactor } from '@weir/core';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { CliSessionsCard } from '../../components/cli-sessions/cli-sessions-card';
import { workspaceBase } from '../../lib/console-nav';
import { overviewPath } from '../../lib/tenant-paths';
import { getIdentity } from '../../server/identity';
import { getSession } from '../../server/session';
import { AccountSecurity, type PasskeyRow } from './account-security';

export const metadata: Metadata = { title: 'Profile and security' };
export const dynamic = 'force-dynamic';

export default async function AccountPage() {
  const session = await getSession();
  if (!session) redirect('/sign-in?next=/account');
  const user = { id: session.user.id, name: session.user.name };
  const [passkeys, requiring, home, cliSessions] = await Promise.all([
    getIdentity().auth.api.listPasskeys({ headers: await headers() }),
    organisationsRequiringTwoFactor(user),
    defaultWorkspace(user),
    listOwnCliSessions(user),
  ]);
  const rows: PasskeyRow[] = passkeys
    .map((key) => ({
      id: key.id,
      name: key.name?.trim() || 'Passkey',
      createdAt: new Date(key.createdAt).toISOString(),
      synced: key.backedUp,
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <div className="space-y-6">
      <AccountSecurity
        name={session.user.name}
        email={session.user.email}
        totpEnabled={
          (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true
        }
        passkeys={rows}
        requiredBy={requiring.map((org) => org.name)}
        home={home ? overviewPath(home.orgSlug, home.workspaceId) : '/'}
        profileHref={home ? `${workspaceBase(home.orgSlug, home.workspaceId)}/profile` : null}
      />
      {/* D-345: where you are signed in to the Weir CLI, in every organisation. */}
      <CliSessionsCard
        description="Where you are signed in to the Weir CLI. A session ends 90 days after you sign in, or when you run weir logout."
        sessions={cliSessions.map((row) => ({
          grantId: row.grantId,
          where: `${row.orgName} / ${row.workspaceName}`,
          os: row.os,
          cliVersion: row.cliVersion,
          createdAt: row.createdAt,
          lastUsedAt: row.lastUsedAt,
          endsAt: row.endsAt,
        }))}
      />
    </div>
  );
}
