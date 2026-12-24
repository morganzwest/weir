// Profile (D-280, D-281, D-282): the signed-in member's own settings for this organisation, as
// tabs (`/profile/[tab]`, CONVENTIONS §9). Notifications: which approval alerts they get by email
// and in the browser, and the browsers they turned alerts on in. Out of office: their away days
// and cover, and whom they cover for. Sign-in and security stay in /account (outside any org).

import { type AlertsActor, getAlertSettings, getOutOfOffice } from '@weir/core';
import { PageHeader } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { isProfileTab, PROFILE_TABS, workspaceBase } from '../../../../../lib/console-nav';
import { getTenantContext } from '../../../../../server/tenant-context';
import { SectionTabs } from '../../_components/section-tabs';
import { NotificationsTab } from './notifications-tab';
import { OutOfOfficeTab } from './out-of-office-tab';

export const metadata: Metadata = { title: 'Profile' };

export default async function ProfilePage({ params }: PageProps<'/[org]/[ws]/profile/[tab]'>) {
  const { tab, org, ws } = await params;
  if (!isProfileTab(tab)) notFound();
  const ctx = await getTenantContext(params);
  const actor: AlertsActor = {
    tenant: ctx.tenant,
    role: ctx.role,
    user: { id: ctx.user.id, name: ctx.user.name },
  };
  const base = `${workspaceBase(ctx.org.slug, ctx.workspace.id)}/profile`;
  return (
    <>
      <PageHeader
        title="Profile"
        description={
          <>
            Your alerts and out-of-office cover in {ctx.org.name}. Password, two-factor and passkeys
            are in{' '}
            <Link
              href="/account"
              className="rounded-sm text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Profile and security
            </Link>
            .
          </>
        }
      />
      <SectionTabs
        label="Profile"
        tabs={PROFILE_TABS.map((item) => ({ ...item, href: `${base}/${item.key}` }))}
        current={tab}
      />
      {tab === 'notifications' ? (
        <NotificationsTab
          params={{ org, ws }}
          initial={await getAlertSettings(actor)}
          email={ctx.user.email}
          timeZone={ctx.org.timeZone}
        />
      ) : (
        <OutOfOfficeTab params={{ org, ws }} initial={await getOutOfOffice(actor)} />
      )}
    </>
  );
}
