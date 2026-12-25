// Settings > Members view helpers (T7.5): the prototype's member order and the invite toast copy.

import type { InvitationLink, MemberRow } from '@weir/core';
import type { OrgRole } from '@weir/schemas';

/** Prototype member order: by role rank (Owner first), then by name. */
const ROLE_RANK: Record<OrgRole, number> = {
  owner: 0,
  admin: 1,
  builder: 2,
  approver: 3,
  viewer: 4,
};

export function sortMembers(members: readonly MemberRow[]): MemberRow[] {
  return [...members].sort(
    (a, b) =>
      (ROLE_RANK[a.role] ?? 9) - (ROLE_RANK[b.role] ?? 9) || a.name.localeCompare(b.name, 'en-GB'),
  );
}

/** "Copy all": one line per person, their address and then their link. */
export function linksText(links: readonly InvitationLink[]): string {
  return links.map((link) => `${link.email}: ${link.url}`).join('\n');
}

/** "No invites sent" / "2 invites sent" with "1 already a member." or "2 already members." */
export function inviteToast(sent: number, alreadyMembers: number) {
  const already =
    alreadyMembers === 1 ? '1 already a member.' : `${alreadyMembers} already members.`;
  if (sent === 0) {
    return { tone: 'neutral' as const, title: 'No invites sent', description: already };
  }
  return {
    tone: 'success' as const,
    title: `${sent} invite${sent === 1 ? '' : 's'} sent`,
    description: alreadyMembers > 0 ? already : 'They will receive an email to join.',
  };
}
