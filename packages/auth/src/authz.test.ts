import { Forbidden } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  authorize,
  can,
  FORBIDDEN_DETAIL,
  PERMISSIONS,
  type Permission,
  permissionsOf,
  roleCan,
  roles,
} from './authz';

// SPEC §2.1, row by row. Columns: Owner, Admin, Builder, Approver, Viewer.
const MATRIX: [Permission[], [boolean, boolean, boolean, boolean, boolean]][] = [
  [
    ['events:read', 'runs:read', 'ledger:read'],
    [true, true, true, true, true],
  ],
  [['events:send'], [true, true, true, false, false]],
  [
    ['agents:write', 'contracts:write', 'flows:write', 'knowledge:write'],
    [true, true, true, false, false],
  ],
  [
    ['flows:publish', 'contracts:publish'],
    [true, true, true, false, false],
  ],
  [['approvals:decide'], [true, true, false, true, false]],
  [['runs:operate'], [true, true, true, false, false]],
  [
    ['policies:write', 'retention:write'],
    [true, true, false, false, false],
  ],
  [
    ['dsar:export', 'dsar:redact'],
    [true, true, false, false, false],
  ],
  [
    ['members:manage', 'sso:manage', 'scim:manage'],
    [true, true, false, false, false],
  ],
  [
    ['providers:manage', 'api_keys:manage'],
    [true, true, false, false, false],
  ],
  [
    ['workspaces:manage', 'org:update'],
    [true, true, false, false, false],
  ],
  [
    ['org:delete', 'org:plan', 'org:export'],
    [true, false, false, false, false],
  ],
];

const ROLE_ORDER = ['owner', 'admin', 'builder', 'approver', 'viewer'] as const;

describe('SPEC §2.1 permission matrix', () => {
  it('covers every permission exactly once', () => {
    const listed = MATRIX.flatMap(([permissions]) => permissions).sort();
    expect(listed).toEqual([...PERMISSIONS].sort());
  });

  for (const [permissions, allowed] of MATRIX) {
    for (const permission of permissions) {
      it(`grants ${permission} to ${ROLE_ORDER.filter((_, i) => allowed[i]).join(', ')}`, () => {
        expect(ROLE_ORDER.map((role) => roleCan(role, permission))).toEqual(allowed);
      });
    }
  }

  it('grants nothing to an unknown role', () => {
    expect(roleCan('superuser', 'events:read')).toBe(false);
    expect(roleCan('', 'events:read')).toBe(false);
  });

  it('lets only owners and admins manage members through the organization plugin', () => {
    const canInvite = (role: (typeof ROLE_ORDER)[number]) =>
      roles[role].authorize({ invitation: ['create'] }).success;
    expect(ROLE_ORDER.map(canInvite)).toEqual([true, true, false, false, false]);
    expect(roles.owner.authorize({ organization: ['delete'] }).success).toBe(true);
    expect(roles.admin.authorize({ organization: ['delete'] }).success).toBe(false);
  });
});

describe('authorize(ctx, permission) (SPEC §2.1, T1.2)', () => {
  const ctx = (role: string) => ({ role });

  for (const [permissions, allowed] of MATRIX) {
    for (const permission of permissions) {
      ROLE_ORDER.forEach((role, i) => {
        if (allowed[i]) {
          it(`lets ${role} ${permission}`, () => {
            expect(can(ctx(role), permission)).toBe(true);
            expect(() => authorize(ctx(role), permission)).not.toThrow();
          });
        } else {
          it(`refuses ${permission} to ${role} with Forbidden`, () => {
            expect(can(ctx(role), permission)).toBe(false);
            expect(() => authorize(ctx(role), permission)).toThrow(Forbidden);
          });
        }
      });
    }
  }

  it('refuses everything to unknown, empty or prototype-polluting roles', () => {
    for (const role of [
      'superuser',
      '',
      'Owner',
      'OWNER',
      '__proto__',
      'constructor',
      'toString',
    ]) {
      for (const permission of PERMISSIONS) {
        expect(can(ctx(role), permission), `${role} ${permission}`).toBe(false);
      }
    }
  });

  it('refuses permissions outside the matrix even for owners', () => {
    const bogus = ['events:delete', 'ledger:write', 'organization:delete', 'nope', ''] as never[];
    for (const permission of bogus) {
      expect(can(ctx('owner'), permission)).toBe(false);
      expect(() => authorize(ctx('owner'), permission)).toThrow(Forbidden);
    }
  });

  it('explains the refusal without naming the role or the user', () => {
    try {
      authorize(ctx('viewer'), 'flows:publish');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Forbidden);
      const forbidden = error as Forbidden;
      expect(forbidden.httpStatus).toBe(403);
      expect(forbidden.detail).toBe(FORBIDDEN_DETAIL);
      expect(forbidden.detail).not.toMatch(/viewer/i);
      expect(forbidden.detail).not.toMatch(/—/);
    }
  });

  it('lists the permissions a role holds, in matrix order', () => {
    expect(permissionsOf('viewer')).toEqual(['events:read', 'runs:read', 'ledger:read']);
    expect(permissionsOf('approver')).toEqual([
      'events:read',
      'runs:read',
      'ledger:read',
      'approvals:decide',
    ]);
    expect(permissionsOf('owner')).toEqual([...PERMISSIONS]);
    expect(permissionsOf('stranger')).toEqual([]);
  });
});
