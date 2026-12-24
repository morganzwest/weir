// Out-of-office cover (D-280): a member who decides approvals sets the days they are away and a
// colleague who covers for them; while the cover is active, approval notices that reach them also
// reach the cover, and the cover may decide what they could decide. Profile > Out of office sets
// and ends one's own cover; Owners and Admins (`members:manage`) see every active and upcoming
// cover in Settings > Members and may end one.
//
// Every database access goes through withTenant(). Covers are organisation-wide, so their ledger
// entries go to the primary workspace's chain (D-09) and carry IDs and dates only (D-95).

import { authorize, roleCan } from '@weir/auth/authz';
import {
  isId,
  type MemberCoverId,
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  COVER_COPY,
  type CoverInput,
  type CoverView,
  coverInputSchema,
  coverState,
  dayInZone,
  Forbidden,
  type MemberOption,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { aliasedTable, and, asc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { organisationScope } from '../members/members';

const { memberCovers, members, organisations, users } = schema;

/** A person acting on their own covers, or an admin on everyone's: the console request (D-88). */
export interface AlertsActor {
  tenant: TenantCtx;
  role: string;
  user: { id: string; name: string };
}

export interface CoverDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
}

/** What Profile > Out of office shows. */
export interface OutOfOfficeView {
  /** False for roles that do not decide approvals: there is nothing to cover. */
  canCover: boolean;
  /** The person's own open cover, active or upcoming; null when none. */
  cover: CoverView | null;
  /** Covers where the person is the cover, active or upcoming. */
  covering: CoverView[];
  /** Members who may cover for the person. */
  options: MemberOption[];
  /** Today in the organisation's time zone (`YYYY-MM-DD`). */
  today: string;
  timeZone: string;
}

/** Roles that may decide approvals, and so may be away or cover (SPEC §2.1). */
const DECIDER_ROLES = ['owner', 'admin', 'approver'];

function personOf(actor: AlertsActor): UserId {
  const id = actor.user.id;
  if (!isId('usr', id)) throw new Forbidden(COVER_COPY.cannotDecide);
  return id;
}

const coverUsers = aliasedTable(users, 'cover_users');

const viewColumns = {
  id: memberCovers.id,
  userId: memberCovers.userId,
  userName: users.name,
  coverUserId: memberCovers.coverUserId,
  coverName: coverUsers.name,
  startsOn: memberCovers.startsOn,
  endsOn: memberCovers.endsOn,
};

type ViewRow = Omit<CoverView, 'state'>;

const toView = (row: ViewRow, today: string): CoverView => ({
  ...row,
  state: coverState(row, today),
});

/** Open covers that have not passed, with both names. */
function openCovers(tx: Tx, orgId: OrgId, today: string) {
  return tx
    .select(viewColumns)
    .from(memberCovers)
    .innerJoin(users, eq(users.id, memberCovers.userId))
    .innerJoin(coverUsers, eq(coverUsers.id, memberCovers.coverUserId))
    .where(
      and(
        eq(memberCovers.orgId, orgId),
        isNull(memberCovers.endedAt),
        gte(memberCovers.endsOn, today),
      ),
    )
    .orderBy(asc(memberCovers.startsOn), asc(memberCovers.id));
}

async function todayOf(tx: Tx, orgId: OrgId, now: Date) {
  const [org] = await tx
    .select({ timeZone: organisations.timeZone })
    .from(organisations)
    .where(eq(organisations.id, orgId));
  const timeZone = org?.timeZone ?? 'Europe/London';
  return { timeZone, today: dayInZone(now, timeZone) };
}

/** Active members who may decide approvals, other than `except`, by name. */
async function coverOptions(tx: Tx, orgId: OrgId, except: string): Promise<MemberOption[]> {
  const rows = await tx
    .select({ userId: members.userId, name: users.name, role: members.role })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(
      and(
        eq(members.orgId, orgId),
        eq(members.status, 'active'),
        inArray(members.role, DECIDER_ROLES),
      ),
    )
    .orderBy(asc(users.name), asc(members.userId));
  return rows.filter((row) => row.userId !== except);
}

/** Profile > Out of office: the person's cover, who they cover and who may cover them. */
export async function getOutOfOffice(
  actor: AlertsActor,
  deps: CoverDeps = {},
): Promise<OutOfOfficeView> {
  const userId = personOf(actor);
  const now = (deps.now ?? (() => new Date()))();
  const orgId = actor.tenant.orgId;
  return span('covers.get', { orgId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const { today, timeZone } = await todayOf(tx, orgId, now);
      const open = await openCovers(tx, orgId, today);
      const own = open.find((row) => row.userId === userId) ?? null;
      const canCover = roleCan(actor.role, 'approvals:decide');
      return {
        canCover,
        cover: own ? toView(own, today) : null,
        covering: open.filter((row) => row.coverUserId === userId).map((row) => toView(row, today)),
        options: canCover ? await coverOptions(tx, orgId, userId) : [],
        today,
        timeZone,
      };
    }),
  );
}

const coverPayload = (row: {
  id: string;
  userId: string;
  coverUserId: string;
  startsOn: string;
  endsOn: string;
}) => ({
  coverId: row.id,
  userId: row.userId,
  coverUserId: row.coverUserId,
  startsOn: row.startsOn,
  endsOn: row.endsOn,
});

/**
 * Saves the person's away dates and cover (replacing their open cover, if any) and writes
 * `member.cover_set`. ValidationFailed for dates or a cover that do not qualify.
 */
export async function saveOutOfOffice(
  actor: AlertsActor,
  input: CoverInput,
  deps: CoverDeps = {},
): Promise<CoverView> {
  const userId = personOf(actor);
  if (!roleCan(actor.role, 'approvals:decide')) throw new Forbidden(COVER_COPY.cannotDecide);
  const parsed = parseInput(
    coverInputSchema,
    input,
    'Check the dates and the cover, then try again.',
  );
  const invalid = (path: string, message: string) =>
    new ValidationFailed(message, [{ path, message }]);
  if (parsed.coverUserId === userId) throw invalid('coverUserId', COVER_COPY.self);
  const now = (deps.now ?? (() => new Date()))();
  const scope = await organisationScope(actor.tenant);
  const orgId = actor.tenant.orgId;
  return span('covers.save', { orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const { today } = await todayOf(tx, orgId, now);
      if (parsed.endsOn < today) throw invalid('endsOn', COVER_COPY.past);
      const [cover] = await tx
        .select({ id: members.id })
        .from(members)
        .where(
          and(
            eq(members.orgId, orgId),
            eq(members.userId, parsed.coverUserId as UserId),
            eq(members.status, 'active'),
            inArray(members.role, DECIDER_ROLES),
          ),
        );
      if (!cover) throw invalid('coverUserId', COVER_COPY.coverRole);
      const [existing] = await tx
        .select({ id: memberCovers.id, endsOn: memberCovers.endsOn })
        .from(memberCovers)
        .where(
          and(
            eq(memberCovers.orgId, orgId),
            eq(memberCovers.userId, userId),
            isNull(memberCovers.endedAt),
          ),
        )
        .for('update');
      let id: MemberCoverId;
      const values = {
        coverUserId: parsed.coverUserId as UserId,
        startsOn: parsed.startsOn,
        endsOn: parsed.endsOn,
      };
      if (existing && existing.endsOn >= today) {
        id = existing.id;
        await tx.update(memberCovers).set(values).where(eq(memberCovers.id, id));
      } else {
        // A cover whose last day passed still holds the open slot: close it first.
        if (existing) {
          await tx
            .update(memberCovers)
            .set({ endedAt: now.toISOString() })
            .where(eq(memberCovers.id, existing.id));
        }
        id = newId('cov');
        await tx.insert(memberCovers).values({ id, orgId, userId, createdBy: userId, ...values });
      }
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.cover_set',
        actor: actor.tenant.actor,
        subject: { kind: 'member_cover', id },
        summary: 'Out-of-office cover set',
        payload: coverPayload({ id, userId, ...values }),
      });
      const [row] = await tx
        .select(viewColumns)
        .from(memberCovers)
        .innerJoin(users, eq(users.id, memberCovers.userId))
        .innerJoin(coverUsers, eq(coverUsers.id, memberCovers.coverUserId))
        .where(eq(memberCovers.id, id));
      if (!row) throw new NotFound(COVER_COPY.notFound);
      return toView(row, today);
    }),
  );
}

/** Ends cover `id` now (sets `ended_at`), writing `member.cover_ended`. */
async function endCoverRow(
  actor: AlertsActor,
  match: (row: { userId: string }) => boolean,
  id: MemberCoverId | null,
  deps: CoverDeps,
): Promise<void> {
  const endedBy = personOf(actor);
  const now = (deps.now ?? (() => new Date()))();
  const scope = await organisationScope(actor.tenant);
  const orgId = actor.tenant.orgId;
  await span('covers.end', { orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const { today } = await todayOf(tx, orgId, now);
      const [row] = await tx
        .select({
          id: memberCovers.id,
          userId: memberCovers.userId,
          coverUserId: memberCovers.coverUserId,
          startsOn: memberCovers.startsOn,
          endsOn: memberCovers.endsOn,
        })
        .from(memberCovers)
        .where(
          and(
            eq(memberCovers.orgId, orgId),
            isNull(memberCovers.endedAt),
            gte(memberCovers.endsOn, today),
            id ? eq(memberCovers.id, id) : eq(memberCovers.userId, endedBy),
          ),
        )
        .for('update');
      if (!row || !match(row)) throw new NotFound(COVER_COPY.notFound);
      await tx
        .update(memberCovers)
        .set({ endedAt: now.toISOString(), endedBy })
        .where(eq(memberCovers.id, row.id));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'member.cover_ended',
        actor: actor.tenant.actor,
        subject: { kind: 'member_cover', id: row.id },
        summary: 'Out-of-office cover ended',
        payload: { ...coverPayload(row), endedBy },
      });
    }),
  );
}

/** Profile > Out of office > End cover: ends the person's own active or upcoming cover. */
export async function endOwnCover(actor: AlertsActor, deps: CoverDeps = {}): Promise<void> {
  const userId = personOf(actor);
  await endCoverRow(actor, (row) => row.userId === userId, null, deps);
}

/** Settings > Members: every active and upcoming cover of the organisation (Owners, Admins). */
export async function listCovers(actor: AlertsActor, deps: CoverDeps = {}): Promise<CoverView[]> {
  authorize(actor, 'members:manage');
  const now = (deps.now ?? (() => new Date()))();
  const orgId = actor.tenant.orgId;
  return span('covers.list', { orgId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const { today } = await todayOf(tx, orgId, now);
      const rows = await openCovers(tx, orgId, today);
      return rows.map((row) => toView(row, today));
    }),
  );
}

/** Settings > Members > End cover (Owners, Admins). NotFound for an unknown or ended cover. */
export async function endCover(
  actor: AlertsActor,
  coverId: unknown,
  deps: CoverDeps = {},
): Promise<void> {
  authorize(actor, 'members:manage');
  if (typeof coverId !== 'string' || !isId('cov', coverId)) throw new NotFound(COVER_COPY.notFound);
  await endCoverRow(actor, () => true, coverId, deps);
}
