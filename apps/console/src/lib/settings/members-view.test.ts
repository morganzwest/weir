import type { MemberRow } from '@weir/core';
import { describe, expect, it } from 'vitest';
import { inviteToast, linksText, sortMembers } from './members-view';

const row = (name: string, role: MemberRow['role']) => ({ name, role }) as MemberRow;

describe('sortMembers', () => {
  it('puts owners first, then by role rank, then by name', () => {
    const sorted = sortMembers([
      row('Lena Madsen', 'approver'),
      row('Tom Hughes', 'builder'),
      row('Morgan West', 'owner'),
      row('Sam Okafor', 'viewer'),
      row('Priya Shah', 'admin'),
      row('Alex Brown', 'builder'),
    ]);
    expect(sorted.map((m) => m.name)).toEqual([
      'Morgan West',
      'Priya Shah',
      'Alex Brown',
      'Tom Hughes',
      'Lena Madsen',
      'Sam Okafor',
    ]);
  });
});

describe('linksText', () => {
  it('puts each person on their own line with their link', () => {
    expect(
      linksText([
        { email: 'a@x.test', roleLabel: 'Admin', url: 'https://w.test/invite/1' },
        { email: 'b@x.test', roleLabel: 'Viewer', url: 'https://w.test/invite/2' },
      ]),
    ).toBe('a@x.test: https://w.test/invite/1\nb@x.test: https://w.test/invite/2');
  });
});

describe('inviteToast', () => {
  it('is neutral when nobody new was invited', () => {
    expect(inviteToast(0, 1)).toEqual({
      tone: 'neutral',
      title: 'No invites sent',
      description: '1 already a member.',
    });
    expect(inviteToast(0, 2).description).toBe('2 already members.');
  });

  it('counts the invites sent and pluralises the duplicates', () => {
    expect(inviteToast(1, 0)).toEqual({
      tone: 'success',
      title: '1 invite sent',
      description: 'They will receive an email to join.',
    });
    expect(inviteToast(3, 2)).toEqual({
      tone: 'success',
      title: '3 invites sent',
      description: '2 already members.',
    });
  });
});
