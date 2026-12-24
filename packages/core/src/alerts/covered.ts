// Who a member covers today (D-280), for the decision check, delegation and the inbox. Runs inside
// the caller's withTenant() transaction. A cover is active when it was not ended, the day in the
// organisation's time zone is within its dates, and the away member is still active.

import { roleCan } from '@weir/auth/authz';
import { type OrgId, schema, type Tx, type UserId } from '@weir/db';
import { type ApprovalRole, approvalRoleAllows, isApprovalRole } from '@weir/schemas';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

const { memberCovers, members, organisations, users } = schema;

export interface CoveredMember {
  userId: UserId;
  name: string;
  role: string;
  endsOn: string;
}

/** The active members `coverUserId` covers on `now`, oldest cover first. */
export async function coveredMembers(
  tx: Tx,
  orgId: OrgId,
  coverUserId: string,
  now: Date,
): Promise<CoveredMember[]> {
  const today = sql`((${now.toISOString()}::timestamptz) at time zone ${organisations.timeZone})::date`;
  const rows = await tx
    .select({
      userId: memberCovers.userId,
      name: users.name,
      role: members.role,
      endsOn: memberCovers.endsOn,
    })
    .from(memberCovers)
    .innerJoin(organisations, eq(organisations.id, memberCovers.orgId))
    .innerJoin(
      members,
      and(eq(members.orgId, memberCovers.orgId), eq(members.userId, memberCovers.userId)),
    )
    .innerJoin(users, eq(users.id, memberCovers.userId))
    .where(
      and(
        eq(memberCovers.orgId, orgId),
        eq(memberCovers.coverUserId, coverUserId as UserId),
        isNull(memberCovers.endedAt),
        sql`${memberCovers.startsOn} <= ${today}`,
        sql`${memberCovers.endsOn} >= ${today}`,
        eq(members.status, 'active'),
      ),
    )
    .orderBy(asc(memberCovers.createdAt), asc(memberCovers.id));
  return rows;
}

/** The covered member through whom an approval needing `required` may be decided, or null. */
export function coverFor(
  covered: readonly CoveredMember[],
  required: string,
): CoveredMember | null {
  if (!isApprovalRole(required)) return null;
  return (
    covered.find(
      (m) =>
        roleCan(m.role, 'approvals:decide') && approvalRoleAllows(m.role, required as ApprovalRole),
    ) ?? null
  );
}
