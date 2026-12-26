// Every console page lives under /[org]/[ws] (CONVENTIONS §9). This layout resolves the tenant
// context first: signed-out visitors go to sign-in, and an organisation or workspace the user may
// not see is a 404 before any page renders (T1.2, SEC-01). It then renders the app shell (T1.3)
// with the switcher's lists: the user's own memberships and this organisation's workspaces, inside
// the query and live-update providers (T1.7).

import { can } from '@weir/auth';
import {
  countActiveRuns,
  countApprovals,
  countOpenHandoffs,
  countRecentFailedRuns,
  getNotificationMenu,
  listMemberOrganisations,
  listOrganisationWorkspaces,
  readBackupStatus,
} from '@weir/core';
import { backupProblems } from '@weir/schemas';
import { cookies, headers } from 'next/headers';
import { Suspense } from 'react';
import { ConversationDrawerHost } from '../../../components/conversation/conversation-drawer';
import { LiveProvider } from '../../../components/live/live-provider';
import { QueryProvider } from '../../../components/live/query-provider';
import { ShadowSheetHost } from '../../../components/shadow/shadow-sheet';
import { AppShell } from '../../../components/shell/app-shell';
import { BackupNotice } from '../../../components/shell/backup-notice';
import type { ShellData } from '../../../components/shell/shell-data';
import { workspaceBase } from '../../../lib/console-nav';
import { isApplePlatform, parseSidebarCookie, SIDEBAR_COOKIE } from '../../../lib/shell-prefs';
import { getTenantContext } from '../../../server/tenant-context';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children, params }: LayoutProps<'/[org]/[ws]'>) {
  const ctx = await getTenantContext(params);
  const { org, ws } = await params;
  const readRuns = can(ctx, 'runs:read');
  // D-317: any page can open a conversation over itself with `?conversation=<id>`.
  const readConversations = readRuns && can(ctx, 'events:read');
  // D-320: Shadow runs open over any page with `?shadow=<id>`; they show guest messages.
  const readShadow = can(ctx, 'events:read');
  const [
    organisations,
    workspaces,
    cookieStore,
    requestHeaders,
    approvalCounts,
    activeRuns,
    openHandoffs,
    failedRuns,
    notifications,
    backups,
  ] = await Promise.all([
    listMemberOrganisations({ id: ctx.user.id, name: ctx.user.name }),
    listOrganisationWorkspaces(ctx.tenant),
    cookies(),
    headers(),
    countApprovals(ctx),
    // The sidebar Runs badge (runs_active_idx) and the bell, right on first paint.
    readRuns ? countActiveRuns(ctx) : Promise.resolve(undefined),
    // D-354: the side panel's Hand-offs count and Runs failed marker.
    readRuns
      ? countOpenHandoffs({ tenant: ctx.tenant, role: ctx.role }, ctx.workspace.id)
      : Promise.resolve(undefined),
    readRuns ? countRecentFailedRuns(ctx) : Promise.resolve(undefined),
    // The bell degrades to a client fetch rather than failing the whole console.
    getNotificationMenu(ctx).catch(() => undefined),
    // ADR 0006: null unless weirctl makes this server's backups.
    can(ctx, 'org:update') ? readBackupStatus() : null,
  ]);

  const data: ShellData = {
    user: {
      name: ctx.user.name,
      email: ctx.user.email,
      twoFactorEnabled: ctx.user.twoFactorEnabled === true,
    },
    org: { slug: ctx.org.slug, name: ctx.org.name },
    workspace: { id: ctx.workspace.id, name: ctx.workspace.name },
    organisations: organisations.map((org) => ({
      slug: org.slug,
      name: org.name,
    })),
    workspaces: workspaces.map((ws) => ({ id: ws.id, name: ws.name })),
    isMac: isApplePlatform(
      requestHeaders.get('user-agent'),
      requestHeaders.get('sec-ch-ua-platform'),
    ),
    pendingApprovals: approvalCounts.pending,
    ...(activeRuns === undefined ? {} : { activeRuns }),
    ...(openHandoffs === undefined ? {} : { openHandoffs }),
    ...(failedRuns === undefined ? {} : { failedRuns }),
    ...(notifications === undefined ? {} : { notifications }),
    canCreateWorkspace: can(ctx, 'workspaces:manage'),
    palette: {
      sendEvents: can(ctx, 'events:send'),
      writeFlows: can(ctx, 'flows:write'),
      writeAgents: can(ctx, 'agents:write'),
      readLedger: can(ctx, 'ledger:read'),
      manageMembers: can(ctx, 'members:manage'),
    },
  };

  return (
    <QueryProvider>
      {/* Switching workspace closes this stream and opens that workspace's (D-90). */}
      <LiveProvider workspaceId={ctx.workspace.id}>
        <AppShell
          data={data}
          initialCollapsed={parseSidebarCookie(cookieStore.get(SIDEBAR_COOKIE)?.value)}
        >
          {backups ? (
            <BackupNotice
              problems={backupProblems(backups, new Date())}
              timeZone={ctx.org.timeZone}
            />
          ) : null}
          {children}
        </AppShell>
        {readConversations ? (
          <Suspense fallback={null}>
            <ConversationDrawerHost
              params={{ org, ws }}
              base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
              workspaceId={ctx.workspace.id}
              timeZone={ctx.org.timeZone}
              canShadow={can(ctx, 'agents:write')}
            />
          </Suspense>
        ) : null}
        {readShadow ? (
          <Suspense fallback={null}>
            <ShadowSheetHost
              params={{ org, ws }}
              base={workspaceBase(ctx.org.slug, ctx.workspace.id)}
              workspaceId={ctx.workspace.id}
              timeZone={ctx.org.timeZone}
              canWrite={can(ctx, 'agents:write')}
            />
          </Suspense>
        ) : null}
      </LiveProvider>
    </QueryProvider>
  );
}
