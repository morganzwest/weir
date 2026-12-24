// What the console layout hands the app shell (T1.3): plain, serialisable values only. Built on
// the server from the request's tenant context, so the client never decides what it may see.

import type { NotificationMenu } from '@weir/schemas';
import type { PaletteAbilities } from '../../lib/palette';

interface ShellOrganisation {
  slug: string;
  name: string;
  /** Display label, for example "Trial" (D-42). */
  plan: string;
}

interface ShellWorkspace {
  id: string;
  name: string;
}

export interface ShellData {
  /** `twoFactorEnabled` words the sign-out confirmation (D-188). */
  user: { name: string; email: string; twoFactorEnabled?: boolean };
  org: ShellOrganisation;
  workspace: ShellWorkspace;
  /** The user's active memberships (D-02: memberships only). */
  organisations: ShellOrganisation[];
  /** Workspaces of the current organisation (D-56). */
  workspaces: ShellWorkspace[];
  /** Show ⌘ rather than Ctrl in shortcuts (DECISIONS shell#6). */
  isMac: boolean;
  /** Pending approvals of the workspace when the page was rendered: the sidebar badge (T4.2). */
  pendingApprovals?: number;
  /** Runs running or waiting when the page was rendered: the Runs badge; absent without runs:read. */
  activeRuns?: number;
  /** Open hand-offs (D-354): the side panel count and the Operate badge; absent without runs:read. */
  openHandoffs?: number;
  /** Production runs failed in the last 24 hours (D-354); absent without runs:read. */
  failedRuns?: number;
  /** May create workspaces (`workspaces:manage`): "New workspace" in the switcher. */
  canCreateWorkspace?: boolean;
  /** The member's unread notifications and newest items, so the bell is right on first paint. */
  notifications?: NotificationMenu;
  /** Command palette actions this member's role allows (T6.5, SPEC §2.1); none when absent. */
  palette?: PaletteAbilities;
}
