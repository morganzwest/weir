import { describe, expect, it } from 'vitest';
import {
  activeNavKey,
  breadcrumbsFor,
  DEVELOPER_NAV,
  DEVELOPER_TABS,
  filterRail,
  isProfileTab,
  MOVED_PAGES,
  NAV_ITEMS,
  NAV_SECTIONS,
  navSectionOf,
  PROFILE_TABS,
  parseConsolePath,
  railPage,
  SETTINGS_NAV,
  SETTINGS_TABS,
  sectionForPath,
  switchWorkspacePath,
  workspaceInitials,
} from './console-nav';

const WS = 'ws_01jzzzzzzzzzzzzzzzzzzzzzzz';
const OTHER = 'ws_01jyyyyyyyyyyyyyyyyyyyyyyy';
const base = `/acme/${WS}`;

describe('rail sections and side panel (D-354)', () => {
  it('has the four sections, with Needs you first in Operate', () => {
    expect(
      NAV_SECTIONS.map((section) => [
        section.label,
        section.groups.map((group) => [group.label, group.items.map((item) => item.label)]),
      ]),
    ).toEqual([
      [
        'Operate',
        [
          ['Needs you', ['Approvals', 'Hand-offs']],
          ['Operate', ['Overview', 'Runs', 'Events']],
        ],
      ],
      ['Build', [['Build', ['Flows', 'Agents', 'Contracts', 'Knowledge']]]],
      ['Govern', [['Govern', ['Audit ledger', 'Guardrails']]]],
      ['Platform', [['Platform', ['Developers', 'Settings']]]],
    ]);
  });

  it("opens the panel on the current page's section", () => {
    expect(navSectionOf('handoffs').key).toBe('operate');
    expect(sectionForPath(`${base}/flows/flw_1`)).toBe('build');
    expect(sectionForPath(`${base}/settings/billing`)).toBe('platform');
    expect(sectionForPath(`${base}/profile/notifications`)).toBe('operate');
  });

  it('routes every item to its CONVENTIONS §9 path', () => {
    expect(NAV_ITEMS.map((item) => item.key)).toEqual([
      'approvals',
      'handoffs',
      'overview',
      'runs',
      'events',
      'flows',
      'agents',
      'contracts',
      'knowledge',
      'ledger',
      'guardrails',
      'developers',
      'settings',
    ]);
  });

  it('keeps the six FR-120 settings pages, under Organisation, in order', () => {
    const organisation = SETTINGS_NAV.find((group) => group.scope === 'organisation');
    expect(organisation?.pages.map((page) => page.label).filter((l) => l !== 'Security')).toEqual([
      'General',
      'Workspaces',
      'Members',
      'Model providers',
      'Billing and usage',
      'Data and privacy',
    ]);
  });
});

describe('settings and developers rail (D-338)', () => {
  it('groups settings by what they change', () => {
    expect(
      SETTINGS_NAV.map((group) => [group.label, group.scope, group.pages.map((p) => p.key)]),
    ).toEqual([
      ['This workspace', 'workspace', ['integrations', 'handoffs']],
      [
        'Organisation',
        'organisation',
        ['general', 'workspaces', 'members', 'security', 'providers', 'billing', 'privacy'],
      ],
    ]);
  });

  it('groups developers pages by direction, all per workspace', () => {
    expect(DEVELOPER_NAV.map((group) => [group.label, group.pages.map((p) => p.label)])).toEqual([
      ['Access', ['API keys', 'OAuth clients']],
      ['Into Weir', ['Webhooks', 'MCP server']],
      ['Out of Weir', ['Connections']],
      ['Build', ['API and SDK']],
    ]);
    expect(DEVELOPER_NAV.every((group) => group.scope === 'workspace')).toBe(true);
  });

  it('gives every page a description and unique key', () => {
    for (const pages of [SETTINGS_TABS, DEVELOPER_TABS]) {
      const keys = pages.map((page) => page.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const page of pages) expect(page.description.length).toBeGreaterThan(10);
    }
  });

  it('finds a page and its group', () => {
    expect(railPage(SETTINGS_NAV, 'security')).toMatchObject({
      page: { label: 'Security' },
      group: { scope: 'organisation' },
    });
  });

  it('filters by label, description or keyword, dropping empty groups', () => {
    expect(filterRail(SETTINGS_NAV, 'sso').map((g) => g.pages.map((p) => p.key))).toEqual([
      ['security'],
    ]);
    expect(filterRail(SETTINGS_NAV, ' HubSpot ').map((g) => g.label)).toEqual(['This workspace']);
    expect(filterRail(SETTINGS_NAV, '')).toHaveLength(SETTINGS_NAV.length);
    expect(filterRail(DEVELOPER_NAV, 'zzz')).toEqual([]);
  });

  it('sends moved pages to their new home', () => {
    expect(MOVED_PAGES).toEqual({
      'developers/integrations': 'settings/integrations',
      'developers/http-api': 'developers/api',
      'developers/sdk': 'developers/api?view=sdk',
    });
    expect(switchWorkspacePath(`${base}/developers/integrations`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/settings/integrations`,
    );
    expect(switchWorkspacePath(`${base}/developers/sdk`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/developers/api`,
    );
  });
});

describe('parseConsolePath', () => {
  it('splits a console path into organisation, workspace, section and the rest', () => {
    expect(parseConsolePath(`${base}/runs/run_123`)).toEqual({
      org: 'acme',
      ws: WS,
      section: 'runs',
      rest: ['run_123'],
    });
    expect(parseConsolePath(`${base}`)).toEqual({ org: 'acme', ws: WS, section: '', rest: [] });
    expect(parseConsolePath(`${base}/events/`)).toMatchObject({ section: 'events', rest: [] });
  });

  it('returns null outside the console', () => {
    expect(parseConsolePath('/sign-in')).toBeNull();
    expect(parseConsolePath('/')).toBeNull();
  });

  it('decodes encoded segments', () => {
    expect(parseConsolePath(`${base}/runs/a%20b`)?.rest).toEqual(['a b']);
  });
});

describe('activeNavKey', () => {
  it('highlights the item of the current section', () => {
    expect(activeNavKey(`${base}/overview`)).toBe('overview');
    expect(activeNavKey(`${base}/ledger`)).toBe('ledger');
    expect(activeNavKey(`${base}/settings/members`)).toBe('settings');
  });

  it('highlights the parent of a detail route', () => {
    expect(activeNavKey(`${base}/runs/run_1`)).toBe('runs');
    expect(activeNavKey(`${base}/flows/flw_1`)).toBe('flows');
    expect(activeNavKey(`${base}/agents/agt_1`)).toBe('agents');
    expect(activeNavKey(`${base}/contracts/ctr_1`)).toBe('contracts');
  });

  it('highlights nothing for unknown pages', () => {
    expect(activeNavKey(`${base}/nope`)).toBeNull();
    expect(activeNavKey('/sign-in')).toBeNull();
  });
});

describe('breadcrumbsFor (D-354)', () => {
  it('shows the section and the page title on list pages', () => {
    expect(breadcrumbsFor(`${base}/ledger`)).toEqual([
      { label: 'Govern' },
      { label: 'Audit ledger' },
    ]);
  });

  it('links the list page and ends with the detail label on detail pages', () => {
    expect(breadcrumbsFor(`${base}/runs/run_7`)).toEqual([
      { label: 'Operate' },
      { label: 'Runs', href: `${base}/runs` },
      { label: 'run_7' },
    ]);
    expect(breadcrumbsFor(`${base}/agents/agt_1`, 'Guest Experience')).toEqual([
      { label: 'Build' },
      { label: 'Agents', href: `${base}/agents` },
      { label: 'Guest Experience' },
    ]);
  });

  it('falls back to the prototype labels while a detail name is unknown', () => {
    expect(breadcrumbsFor(`${base}/flows/flw_1`).at(-1)).toEqual({ label: 'Flow' });
    expect(breadcrumbsFor(`${base}/contracts/ctr_1`).at(-1)).toEqual({ label: 'Contract' });
    expect(breadcrumbsFor(`${base}/agents/agt_1`).at(-1)).toEqual({ label: 'Agent' });
  });

  it('shows Settings and the page for every settings page (D-338)', () => {
    expect(breadcrumbsFor(`${base}/settings/billing`)).toEqual([
      { label: 'Platform' },
      { label: 'Settings', href: `${base}/settings` },
      { label: 'Billing and usage' },
    ]);
    expect(breadcrumbsFor(`${base}/settings`)).toEqual([
      { label: 'Platform' },
      { label: 'Settings' },
    ]);
  });

  it('names the setup guide rather than Not found', () => {
    expect(breadcrumbsFor(`${base}/setup`)).toEqual([
      { label: 'Account' },
      { label: 'Setup guide' },
    ]);
  });

  it('shows Not found for an unknown page', () => {
    expect(breadcrumbsFor(`${base}/nope/deeper`)).toEqual([{ label: 'Not found' }]);
  });
});

describe('switchWorkspacePath', () => {
  it('keeps the current page', () => {
    expect(switchWorkspacePath(`${base}/events`, 'acme', OTHER)).toBe(`/acme/${OTHER}/events`);
    expect(switchWorkspacePath(`${base}/settings/members`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/settings/members`,
    );
  });

  it('sends detail routes to their list', () => {
    expect(switchWorkspacePath(`${base}/runs/run_1`, 'acme', OTHER)).toBe(`/acme/${OTHER}/runs`);
    expect(switchWorkspacePath(`${base}/flows/flw_1`, 'acme', OTHER)).toBe(`/acme/${OTHER}/flows`);
  });

  it('opens the overview from unknown pages and outside the console', () => {
    expect(switchWorkspacePath(`${base}/nope`, 'acme', OTHER)).toBe(`/acme/${OTHER}/overview`);
    expect(switchWorkspacePath('/sign-in', 'acme', OTHER)).toBe(`/acme/${OTHER}/overview`);
  });

  it('drops an unknown settings tab', () => {
    expect(switchWorkspacePath(`${base}/settings/nope`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/settings/general`,
    );
  });
});

describe('developers tabs (D-161)', () => {
  it('treats /developers/[tab] as the Developers page, not a detail', () => {
    expect(activeNavKey(`${base}/developers/api-keys`)).toBe('developers');
    expect(activeNavKey(`${base}/developers/nope`)).toBeNull();
    expect(breadcrumbsFor(`${base}/developers/api`)).toEqual([
      { label: 'Platform' },
      { label: 'Developers', href: `${base}/developers` },
      { label: 'API and SDK' },
    ]);
    expect(switchWorkspacePath(`${base}/developers/webhooks`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/developers/webhooks`,
    );
    expect(switchWorkspacePath(`${base}/developers/nope`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/developers`,
    );
  });

  it('lists Connections in its own group', () => {
    expect(activeNavKey(`${base}/developers/connections`)).toBe('developers');
    expect(DEVELOPER_TABS.map((tab) => tab.key)).toContain('connections');
  });
});

describe('workspaceInitials (prototype shell §8)', () => {
  it('takes the first letter of up to two words, upper case', () => {
    expect(workspaceInitials('Arvel Apartments')).toBe('AA');
    expect(workspaceInitials('production')).toBe('P');
    expect(workspaceInitials('  Q  Global Network ')).toBe('QG');
  });

  it('never returns an empty string', () => {
    expect(workspaceInitials('   ')).toBe('?');
  });
});

describe('profile (D-281)', () => {
  it('has the notifications and out-of-office tabs', () => {
    expect(PROFILE_TABS.map((tab) => tab.label)).toEqual(['Notifications', 'Out of office']);
    expect(isProfileTab('out-of-office')).toBe(true);
    expect(isProfileTab('security')).toBe(false);
  });

  it('is a known page outside the sidebar, kept when switching workspace', () => {
    expect(breadcrumbsFor(`${base}/profile/notifications`)).toEqual([
      { label: 'Account' },
      { label: 'Profile' },
    ]);
    expect(breadcrumbsFor(`${base}/profile/unknown`)).toEqual([{ label: 'Not found' }]);
    expect(activeNavKey(`${base}/profile/notifications`)).toBeNull();
    expect(switchWorkspacePath(`${base}/profile/out-of-office`, 'acme', OTHER)).toBe(
      `/acme/${OTHER}/profile/out-of-office`,
    );
  });
});
