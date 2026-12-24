// SCIM filter, paging and PATCH parsing (T7.4, ADR 0003), with the request shapes Microsoft Entra
// ID and Okta send.

import { describe, expect, it } from 'vitest';
import {
  parseGroupPatch,
  parseScimFilter,
  parseScimGroup,
  parseScimPage,
  parseScimUser,
  parseUserPatch,
  ScimError,
} from './protocol';

function scimError(run: () => unknown): ScimError {
  try {
    run();
  } catch (error) {
    if (error instanceof ScimError) return error;
    throw error;
  }
  throw new Error('expected a ScimError');
}

describe('parseScimFilter', () => {
  it.each([
    ['userName eq "Amelia.Hart@NQG.example"', 'username', 'eq', 'Amelia.Hart@NQG.example'],
    ['externalId eq "0a1b-2c"', 'externalid', 'eq', '0a1b-2c'],
    ['displayName sw "Eng"', 'displayname', 'sw', 'Eng'],
    ['emails[type eq "work"].value eq "a@b.example"', 'emails', 'eq', 'a@b.example'],
    [
      'urn:ietf:params:scim:schemas:core:2.0:User:userName EQ "x@y.example"',
      'username',
      'eq',
      'x@y.example',
    ],
    ['id eq "mem_01"', 'id', 'eq', 'mem_01'],
    ['displayName eq "Say \\"hi\\""', 'displayname', 'eq', 'Say "hi"'],
  ])('reads %s', (filter, attribute, op, value) => {
    expect(parseScimFilter('User', filter)).toEqual({ attribute, op, value });
  });

  it('returns null without a filter', () => {
    expect(parseScimFilter('User', undefined)).toBeNull();
    expect(parseScimFilter('User', '  ')).toBeNull();
  });

  it.each([
    'userName co "a"',
    'userName eq "a" and active eq true',
    'title eq "x"',
    'userName eq unquoted',
  ])('refuses %s as invalidFilter', (filter) => {
    const error = scimError(() => parseScimFilter('User', filter));
    expect(error.status).toBe(400);
    expect(error.scimType).toBe('invalidFilter');
  });

  it('refuses user attributes on groups', () => {
    expect(scimError(() => parseScimFilter('Group', 'userName eq "a@b.example"')).scimType).toBe(
      'invalidFilter',
    );
  });
});

describe('parseScimPage', () => {
  it('defaults, clamps and keeps startIndex 1-based', () => {
    expect(parseScimPage({})).toEqual({ startIndex: 1, count: 100 });
    expect(parseScimPage({ startIndex: '0', count: '5000' })).toEqual({
      startIndex: 1,
      count: 200,
    });
    expect(parseScimPage({ startIndex: '3', count: '-1' })).toEqual({ startIndex: 3, count: 0 });
    expect(parseScimPage({ startIndex: 'x', count: '1e3' })).toEqual({ startIndex: 1, count: 100 });
  });
});

describe('parseScimUser', () => {
  it('reads the Entra create body', () => {
    const changes = parseScimUser(
      {
        schemas: [
          'urn:ietf:params:scim:schemas:core:2.0:User',
          'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
        ],
        externalId: '0a21f0f2-8d2a-4f8e-bf98-7363c4aed4ef',
        userName: 'Test_User_ab6490ee@NQG.example',
        active: true,
        emails: [{ primary: true, type: 'work', value: 'Test_User_ab6490ee@nqg.example' }],
        meta: { resourceType: 'User' },
        name: {
          formatted: 'givenName familyName',
          familyName: 'familyName',
          givenName: 'givenName',
        },
        roles: [],
        'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': { department: 'Ops' },
      },
      'create',
    );
    expect(changes).toEqual({
      userName: 'test_user_ab6490ee@nqg.example',
      externalId: '0a21f0f2-8d2a-4f8e-bf98-7363c4aed4ef',
      displayName: null,
      givenName: 'givenName',
      familyName: 'familyName',
      active: true,
      email: 'test_user_ab6490ee@nqg.example',
    });
  });

  it('defaults active to true on create and requires an email userName', () => {
    expect(parseScimUser({ userName: 'a@b.example' }, 'create').active).toBe(true);
    expect(parseScimUser({ userName: 'a@b.example' }, 'replace').active).toBeUndefined();
    expect(scimError(() => parseScimUser({ userName: 'jdoe' }, 'create')).scimType).toBe(
      'invalidValue',
    );
  });
});

describe('parseUserPatch', () => {
  it('reads Entra operations, with string booleans and the work email path', () => {
    expect(
      parseUserPatch({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          { op: 'Replace', path: 'active', value: 'False' },
          { op: 'Add', path: 'emails[type eq "work"].value', value: 'New@NQG.example' },
          { op: 'Replace', path: 'name.givenName', value: 'Amelia' },
          { op: 'Replace', path: 'name.familyName', value: 'Hart' },
          { op: 'Add', path: 'externalId', value: 'ext-1' },
          { op: 'Add', path: 'title', value: 'Manager' },
          {
            op: 'Add',
            path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department',
            value: 'Ops',
          },
        ],
      }),
    ).toEqual({
      active: false,
      email: 'new@nqg.example',
      givenName: 'Amelia',
      familyName: 'Hart',
      externalId: 'ext-1',
    });
  });

  it('reads the Okta path-less replace', () => {
    expect(
      parseUserPatch({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', value: { active: false, 'name.givenName': 'A' } }],
      }),
    ).toEqual({ active: false, givenName: 'A' });
  });

  it('removes optional attributes and refuses removing active', () => {
    expect(parseUserPatch({ Operations: [{ op: 'remove', path: 'externalId' }] })).toEqual({
      externalId: null,
    });
    expect(
      scimError(() => parseUserPatch({ Operations: [{ op: 'remove', path: 'active' }] })).scimType,
    ).toBe('mutability');
  });

  it('refuses malformed messages', () => {
    expect(scimError(() => parseUserPatch({ Operations: [] })).scimType).toBe('invalidSyntax');
    expect(scimError(() => parseUserPatch({ Operations: [{ op: 'move' }] })).scimType).toBe(
      'invalidSyntax',
    );
    expect(
      scimError(() =>
        parseUserPatch({ Operations: [{ op: 'replace', path: 'active', value: 'yes' }] }),
      ).scimType,
    ).toBe('invalidValue');
  });
});

describe('groups', () => {
  it('reads a group body', () => {
    expect(
      parseScimGroup({
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
        displayName: 'Ops leads',
        externalId: 'g-1',
        members: [{ value: 'mem_1', display: 'x' }],
      }),
    ).toEqual({ displayName: 'Ops leads', externalId: 'g-1', members: ['mem_1'] });
  });

  it('reads Entra member add and remove', () => {
    expect(
      parseGroupPatch({
        Operations: [
          { op: 'Add', path: 'members', value: [{ value: 'mem_1' }, { value: 'mem_2' }] },
          { op: 'Remove', path: 'members', value: [{ value: 'mem_3' }] },
          { op: 'Replace', path: 'displayName', value: 'Renamed' },
        ],
      }),
    ).toEqual({
      addMembers: ['mem_1', 'mem_2'],
      removeMembers: ['mem_3'],
      removeAllMembers: false,
      displayName: 'Renamed',
    });
  });

  it('reads Okta filtered removes and path-less replace', () => {
    expect(
      parseGroupPatch({
        Operations: [
          { op: 'remove', path: 'members[value eq "mem_9"]' },
          { op: 'replace', value: { id: 'grp_x', displayName: 'Okta name' } },
        ],
      }),
    ).toEqual({
      addMembers: [],
      removeMembers: ['mem_9'],
      removeAllMembers: false,
      displayName: 'Okta name',
    });
  });

  it('replaces or clears the whole member list', () => {
    expect(
      parseGroupPatch({ Operations: [{ op: 'replace', path: 'members', value: [{ value: 'm' }] }] })
        .setMembers,
    ).toEqual(['m']);
    expect(
      parseGroupPatch({ Operations: [{ op: 'remove', path: 'members' }] }).removeAllMembers,
    ).toBe(true);
  });

  it('refuses unknown paths', () => {
    expect(
      scimError(() => parseGroupPatch({ Operations: [{ op: 'add', path: 'owners', value: 1 }] }))
        .scimType,
    ).toBe('invalidPath');
  });
});
