import { describe, expect, it } from 'vitest';
import { syncGeneralForm } from './general-sync';

const loaded = { name: 'Acme', timeZone: 'Europe/London', updatedAt: '2026-12-06T10:00:00.000Z' };

describe('syncGeneralForm', () => {
  it('keeps the state when the version did not move', () => {
    const state = { general: loaded, name: 'Acme Ltd', timeZone: loaded.timeZone };
    expect(syncGeneralForm(state, { ...loaded })).toBe(state);
  });

  it('adopts a new version from another card and keeps unsaved edits', () => {
    const fresh = { ...loaded, updatedAt: '2026-12-06T10:05:00.000Z' };
    const state = { general: loaded, name: 'Acme Ltd', timeZone: loaded.timeZone };
    expect(syncGeneralForm(state, fresh)).toEqual({
      general: fresh,
      name: 'Acme Ltd',
      timeZone: loaded.timeZone,
    });
  });

  it('shows someone else’s change when there are no edits', () => {
    const fresh = { name: 'Acme Group', timeZone: 'UTC', updatedAt: '2026-12-06T10:05:00.000Z' };
    const state = { general: loaded, name: loaded.name, timeZone: loaded.timeZone };
    expect(syncGeneralForm(state, fresh)).toEqual({
      general: fresh,
      name: 'Acme Group',
      timeZone: 'UTC',
    });
  });

  it('keeps the old version over unsaved edits when the name changed elsewhere, so Save reports it', () => {
    const fresh = { ...loaded, name: 'Acme Group', updatedAt: '2026-12-06T10:05:00.000Z' };
    const state = { general: loaded, name: 'Acme Ltd', timeZone: loaded.timeZone };
    expect(syncGeneralForm(state, fresh)).toBe(state);
  });
});
