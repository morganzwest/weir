// Delegating approvals (D-279): a member who may decide a pending approval (by role, or covering
// for an away member, D-280) hands it to another active member who may decide it too. The delegate
// is told at once (bell, and email or browser alerts if they want them); everyone who could decide
// still can, and the first decision still wins (FR-82). Recorded as `approval.delegated` with
// user IDs only (D-95).

import { authorize, roleCan } from '@weir/auth/authz';
import {
  type ApprovalId,
  defaultNotifier,
  isId,
  type Notifier,
  schema,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  APPROVAL_COPY,
  APPROVAL_SUMMARY,
  type ApprovalRole,
  approvalRoleAllows,
  Conflict,
  type DelegateApprovalInput,
  delegateApprovalSchema,
  Forbidden,
  isApprovalRole,
  type MemberOption,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { coveredMembers, coverFor } from '../alerts/covered';
import { parseInput } from '../flows/access';
import type { ApprovalActor } from './actor';
import type { ApprovalReader } from './inbox';

const { approvals, flows, members, runs, users } = schema;

export interface DelegateApprovalDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
  /** Defaults to @weir/db's notifier. */
  notifier?: Notifier;
}

export interface DelegatedApproval {
  approvalId: ApprovalId;
  delegatedTo: string;
  delegatedToName: string;
  delegatedAt: string;
}

const DECIDER_ROLES = ['owner', 'admin', 'approver'];

/** Roles that may decide an approval needing `required` (and decide approvals at all). */
const eligibleRoles = (required: ApprovalRole) =>
  DECIDER_ROLES.filter((role) => approvalRoleAllows(role, required));

/** The person acting: a member signed in to the console. */
function personOf(tenant: ApprovalActor['tenant']): UserId {
  const { actor } = tenant;
  if ((actor.kind === 'user' || actor.kind === 'human') && isId('usr', actor.id)) {
    return actor.id as UserId;
  }
  throw new Forbidden('Only a member can delegate an approval.');
}

/**
 * Whether `userId` with `role` may decide an approval needing `required` now: by their own role,
 * else through a member they cover (D-280). Returns the covered member's ID in the second case.
 */
export async function decideRight(
  tx: Tx,
  orgId: ApprovalActor['tenant']['orgId'],
  userId: string,
  role: string,
  required: string,
  now: Date,
): Promise<{ allowed: boolean; coveringFor: { userId: UserId; name: string } | null }> {
  if (!roleCan(role, 'approvals:decide')) return { allowed: false, coveringFor: null };
  if (isApprovalRole(required) && approvalRoleAllows(role, required)) {
    return { allowed: true, coveringFor: null };
  }
  const via = coverFor(await coveredMembers(tx, orgId, userId, now), required);
  return via
    ? { allowed: true, coveringFor: { userId: via.userId, name: via.name } }
    : { allowed: false, coveringFor: null };
}

/** Delegates pending approval `approvalId` to `input.toUserId` (D-279). */
export async function delegateApproval(
  actor: ApprovalActor,
  workspaceId: WorkspaceId,
  approvalId: string,
  input: DelegateApprovalInput,
  deps: DelegateApprovalDeps = {},
): Promise<DelegatedApproval> {
  authorize(actor, 'approvals:decide');
  const { tenant } = actor;
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  if (!isId('apr', approvalId)) throw new NotFound(APPROVAL_COPY.notFound);
  const by = personOf(tenant);
  const { toUserId } = parseInput(
    delegateApprovalSchema,
    input,
    APPROVAL_COPY.delegate.chooseMember,
  );
  const invalid = (message: string) =>
    new ValidationFailed(message, [{ path: 'toUserId', message }]);
  if (toUserId === by) throw invalid(APPROVAL_COPY.delegate.self);
  const now = (deps.now ?? (() => new Date()))();

  return span(
    'approval.delegate',
    { orgId: tenant.orgId, workspaceId, 'weir.approval_id': approvalId },
    () =>
      withTenant(tenant, async (tx) => {
        const [approval] = await tx
          .select({
            id: approvals.id,
            status: approvals.status,
            role: approvals.role,
            runId: approvals.runId,
            stepId: approvals.stepId,
            nodeId: approvals.nodeId,
            stepName: approvals.stepName,
            title: approvals.title,
            flowId: approvals.flowId,
            flowName: flows.name,
            correlationId: approvals.correlationId,
            delegatedTo: approvals.delegatedTo,
            test: runs.test,
          })
          .from(approvals)
          .innerJoin(flows, eq(flows.id, approvals.flowId))
          .innerJoin(runs, eq(runs.id, approvals.runId))
          .where(
            and(eq(approvals.id, approvalId as ApprovalId), eq(approvals.workspaceId, workspaceId)),
          )
          .for('update', { of: approvals });
        if (!approval) throw new NotFound(APPROVAL_COPY.notFound);
        if (approval.status === 'withdrawn') throw new Conflict(APPROVAL_COPY.withdrawn);
        if (approval.status !== 'pending') throw new Conflict(APPROVAL_COPY.delegate.notPending);
        const required = isApprovalRole(approval.role) ? approval.role : 'owner';
        const right = await decideRight(tx, tenant.orgId, by, actor.role, required, now);
        if (!right.allowed) throw new Forbidden(APPROVAL_COPY.roleRequired(required));
        if (approval.delegatedTo === toUserId) throw invalid(APPROVAL_COPY.delegate.already);
        const [delegate] = await tx
          .select({ name: users.name })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(
            and(
              eq(members.orgId, tenant.orgId),
              eq(members.userId, toUserId as UserId),
              eq(members.status, 'active'),
              inArray(members.role, eligibleRoles(required)),
            ),
          );
        if (!delegate) throw invalid(APPROVAL_COPY.delegate.notEligible(required));

        const delegatedAt = now.toISOString();
        await tx
          .update(approvals)
          .set({ delegatedTo: toUserId as UserId, delegatedBy: by, delegatedAt })
          .where(eq(approvals.id, approval.id));
        await append(tx, tenant, {
          workspaceId,
          type: 'approval.delegated',
          actor: tenant.actor,
          subject: { kind: 'approval', id: approval.id },
          correlationId: approval.correlationId,
          summary: APPROVAL_SUMMARY.delegated(approval.stepName, approval.flowName),
          payload: {
            approvalId: approval.id,
            runId: approval.runId,
            stepId: approval.stepId,
            nodeId: approval.nodeId,
            flowId: approval.flowId,
            role: approval.role,
            delegatedTo: toUserId,
            delegatedBy: by,
            previousDelegate: approval.delegatedTo,
            coveringFor: right.coveringFor?.userId ?? null,
          },
        });
        await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
          workspaceId,
          now,
          notice: {
            kind: 'approval_delegated',
            approvalId: approval.id,
            title: approval.title,
            flowName: approval.flowName,
            toUserId,
            byName: tenant.actor.label,
            test: approval.test,
          },
        });
        return {
          approvalId: approval.id,
          delegatedTo: toUserId,
          delegatedToName: delegate.name,
          delegatedAt,
        };
      }),
  );
}

/** The members an approval may be delegated to (active, may decide it), other than the reader. */
export async function listApprovalDelegates(
  reader: ApprovalReader,
  approvalId: string,
): Promise<MemberOption[]> {
  authorize(reader, 'approvals:decide');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  if (!isId('apr', approvalId)) throw new NotFound(APPROVAL_COPY.notFound);
  const self = reader.tenant.actor.id;
  return withTenant(reader.tenant, async (tx) => {
    const [approval] = await tx
      .select({ role: approvals.role })
      .from(approvals)
      .where(
        and(eq(approvals.id, approvalId as ApprovalId), eq(approvals.workspaceId, workspaceId)),
      );
    if (!approval) throw new NotFound(APPROVAL_COPY.notFound);
    const required = isApprovalRole(approval.role) ? approval.role : 'owner';
    const rows = await tx
      .select({ userId: members.userId, name: users.name, role: members.role })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(
        and(
          eq(members.orgId, reader.tenant.orgId),
          eq(members.status, 'active'),
          inArray(members.role, eligibleRoles(required)),
        ),
      )
      .orderBy(asc(users.name), asc(members.userId));
    return rows.filter((row) => row.userId !== self);
  });
}
