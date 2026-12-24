import { describe, expect, it } from 'vitest';
import {
  changeMemberRoleSchema,
  inviteMembersSchema,
  MAX_INVITES_PER_REQUEST,
  MEMBERS_COPY,
  nameFromEmail,
  parseEmailList,
  signUpExtrasSchema,
} from './members';

describe('parseEmailList', () => {
  it('splits on whitespace, commas and semicolons, lower-cases and removes duplicates', () => {
    expect(parseEmailList(' A@x.io, b@y.io\nc@z.io;a@X.io  ')).toEqual({
      emails: ['a@x.io', 'b@y.io', 'c@z.io'],
      invalid: [],
    });
  });

  it('reports tokens that are not addresses', () => {
    expect(parseEmailList('a@x.io nope b@').invalid).toEqual(['nope', 'b@']);
  });
});

describe('inviteMembersSchema', () => {
  it('defaults the role to Builder', () => {
    expect(inviteMembersSchema.parse({ emails: 'a@x.io' })).toEqual({
      emails: ['a@x.io'],
      role: 'builder',
    });
  });

  it('needs at least one email', () => {
    const result = inviteMembersSchema.safeParse({ emails: ' , ' });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(MEMBERS_COPY.emailsRequired);
  });

  it('names the bad addresses', () => {
    const result = inviteMembersSchema.safeParse({ emails: 'a@x.io, bob, carol@' });
    expect(result.error?.issues[0]?.message).toBe('Check bob, carol@');
  });

  it('refuses Owner and too many addresses', () => {
    expect(inviteMembersSchema.safeParse({ emails: 'a@x.io', role: 'owner' }).success).toBe(false);
    const many = Array.from({ length: MAX_INVITES_PER_REQUEST + 1 }, (_, i) => `p${i}@x.io`);
    const result = inviteMembersSchema.safeParse({ emails: many.join(',') });
    expect(result.error?.issues[0]?.message).toBe(MEMBERS_COPY.tooManyEmails);
  });
});

describe('changeMemberRoleSchema', () => {
  it('accepts a member ID and any role', () => {
    const memberId = 'mem_01h455vb4pex5vsknk084sn02q';
    expect(changeMemberRoleSchema.parse({ memberId, role: 'owner' })).toEqual({
      memberId,
      role: 'owner',
    });
    expect(changeMemberRoleSchema.safeParse({ memberId: 'usr_1', role: 'admin' }).success).toBe(
      false,
    );
  });
});

describe('signUpExtrasSchema', () => {
  it('defaults to no providers and no invites', () => {
    expect(signUpExtrasSchema.parse({})).toEqual({ providers: [], invites: [] });
  });

  it('accepts an empty invite list and refuses Azure', () => {
    expect(signUpExtrasSchema.parse({ invites: '' }).invites).toEqual([]);
    expect(signUpExtrasSchema.safeParse({ providers: [{ provider: 'azure' }] }).success).toBe(
      false,
    );
  });
});

describe('nameFromEmail', () => {
  it('title-cases the local part', () => {
    expect(nameFromEmail('daniel.brooks@nqg.example')).toBe('Daniel Brooks');
  });
});
