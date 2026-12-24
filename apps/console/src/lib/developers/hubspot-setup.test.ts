import { describe, expect, it } from 'vitest';
import {
  confirmsAllInboxes,
  type HubspotSetupState,
  hubspotSetupBlocker,
  hubspotSetupReach,
  inboxCoverage,
  readsHeadline,
  setupSentence,
} from './hubspot-setup';

const inboxes = [
  { id: '1', name: 'Guest support' },
  { id: '2', name: 'Reservations' },
  { id: '3', name: 'Careers' },
];

const ready: HubspotSetupState = {
  connected: true,
  inboxIds: ['1'],
  allInboxes: false,
  allConfirm: '',
  name: 'HubSpot',
  replyAs: 'A-1',
};

describe('guided HubSpot set-up (D-356)', () => {
  it('never lets an empty choice mean every inbox', () => {
    expect(hubspotSetupBlocker('inboxes', { ...ready, inboxIds: [] })).toBe(
      'Choose at least one inbox, or choose to read every inbox.',
    );
    expect(hubspotSetupReach({ ...ready, inboxIds: [] })).toBe(1);
  });

  it('needs every inbox to be confirmed by typing, unless it was already on', () => {
    const all = { ...ready, inboxIds: [], allInboxes: true };
    expect(hubspotSetupBlocker('inboxes', all)).toMatch(/Type every inbox/);
    expect(hubspotSetupBlocker('inboxes', { ...all, allConfirm: '  Every Inbox ' })).toBeNull();
    expect(hubspotSetupBlocker('inboxes', { ...all, allAlreadyOn: true })).toBeNull();
    expect(confirmsAllInboxes('every inboxes')).toBe(false);
  });

  it('blocks on the first unfinished step', () => {
    expect(hubspotSetupReach({ ...ready, connected: false })).toBe(0);
    expect(hubspotSetupReach({ ...ready, replyAs: '' })).toBe(2);
    expect(hubspotSetupReach({ ...ready, name: 'H' })).toBe(2);
    expect(hubspotSetupReach(ready)).toBe(4);
  });

  it('says what the connection will read, inbox by inbox', () => {
    expect(inboxCoverage(inboxes, ['2']).map((i) => i.reads)).toEqual([false, true, false]);
    expect(inboxCoverage(inboxes, 'all').every((i) => i.reads)).toBe(true);
    expect(setupSentence(inboxes, ['1'])).toBe(
      'Weir reads Guest support. The other 2 inboxes are left alone.',
    );
    expect(setupSentence(inboxes, ['1', '2'])).toBe(
      'Weir reads Guest support and Reservations. The other inbox is left alone.',
    );
    expect(setupSentence(inboxes, [])).toBe('Weir reads no inbox yet.');
    expect(setupSentence(inboxes, 'all')).toMatch(/every inbox/);
    expect(readsHeadline(inboxes, ['1'])).toBe('Reads 1 of 3 inboxes');
    expect(readsHeadline(inboxes, 'all')).toBe('Reads every inbox');
  });
});
