import { describe, expect, it } from 'vitest';
import {
  connectSharepointSourceSchema,
  inspectSharepointSiteSchema,
  normaliseFolderPath,
  parseSharepointSiteUrl,
  SHAREPOINT_COPY,
  SHAREPOINT_LIMITS,
} from './sharepoint';

const TENANT_ID = '0d3f5c1e-1111-4222-8333-944455556666';
const CLIENT_ID = '7a1b2c3d-4e5f-4061-8728-394a5b6c7d8e';
const SECRET = 'Q~fake.client-secret_value-0001';

describe('parseSharepointSiteUrl (D-250)', () => {
  it('reads a site or team site, ignoring what follows the site name', () => {
    expect(
      parseSharepointSiteUrl(
        'https://Contoso.sharepoint.com/sites/Policies/Shared%20Documents/Forms/AllItems.aspx',
      ),
    ).toEqual({ host: 'contoso.sharepoint.com', path: '/sites/Policies' });
    expect(parseSharepointSiteUrl(' https://contoso.sharepoint.com/teams/front-desk ')).toEqual({
      host: 'contoso.sharepoint.com',
      path: '/teams/front-desk',
    });
    expect(parseSharepointSiteUrl('https://contoso.sharepoint.com/')).toEqual({
      host: 'contoso.sharepoint.com',
      path: null,
    });
  });

  it('refuses other hosts, plain http, credentials, ports and personal sites', () => {
    for (const url of [
      'http://contoso.sharepoint.com/sites/policies',
      'https://contoso.sharepoint.com.evil.example/sites/policies',
      'https://evil.example/sites/policies',
      'https://user:pass@contoso.sharepoint.com/sites/policies',
      'https://contoso.sharepoint.com:8443/sites/policies',
      'https://contoso-my.sharepoint.com/personal/someone',
      'https://contoso.sharepoint.com/sites/',
      'https://contoso.sharepoint.com/sites/%00',
      'not a url',
    ]) {
      expect(parseSharepointSiteUrl(url), url).toBeNull();
    }
  });
});

describe('normaliseFolderPath', () => {
  it('trims, collapses slashes and treats empty as the whole library', () => {
    expect(normaliseFolderPath(' /Policies//Guests/ ')).toBe('Policies/Guests');
    expect(normaliseFolderPath('Policies\\Guests')).toBe('Policies/Guests');
    expect(normaliseFolderPath('  ')).toBeNull();
  });

  it('refuses dot segments, control characters and over-long paths', () => {
    expect(normaliseFolderPath('Policies/../HR')).toBeUndefined();
    expect(normaliseFolderPath('./Policies')).toBeUndefined();
    expect(normaliseFolderPath('Poli\u0007cies')).toBeUndefined();
    expect(normaliseFolderPath('a'.repeat(SHAREPOINT_LIMITS.folderPathMax + 1))).toBeUndefined();
  });
});

describe('SharePoint inputs', () => {
  const site = {
    tenantId: TENANT_ID,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    siteUrl: 'https://contoso.sharepoint.com/sites/policies',
  };

  it('accepts the app and site, lower-casing the IDs', () => {
    expect(
      inspectSharepointSiteSchema.parse({ ...site, tenantId: TENANT_ID.toUpperCase() }).tenantId,
    ).toBe(TENANT_ID);
  });

  it('refuses IDs that are not GUIDs and secrets with spaces, with field copy', () => {
    const bad = inspectSharepointSiteSchema.safeParse({
      ...site,
      clientId: 'my-app',
      clientSecret: 'has a space in it ok',
    });
    expect(bad.success).toBe(false);
    const messages = bad.error?.issues.map((i) => i.message) ?? [];
    expect(messages).toContain(SHAREPOINT_COPY.clientId);
    expect(messages).toContain(SHAREPOINT_COPY.clientSecret);
  });

  it('takes 1 to 10 distinct libraries or folders, normalising folder paths', () => {
    const parsed = connectSharepointSourceSchema.parse({
      ...site,
      name: 'Policies',
      targets: [
        { libraryId: 'b!lib1', folder: null },
        { libraryId: 'b!lib2', folder: '/Guests/' },
      ],
    });
    expect(parsed.targets).toEqual([
      { libraryId: 'b!lib1', folder: null },
      { libraryId: 'b!lib2', folder: 'Guests' },
    ]);
    const none = connectSharepointSourceSchema.safeParse({ ...site, name: 'P', targets: [] });
    expect(none.error?.issues[0]?.message).toBe(SHAREPOINT_COPY.chooseLibrary);
    const twice = connectSharepointSourceSchema.safeParse({
      ...site,
      name: 'Policies',
      targets: [
        { libraryId: 'b!lib2', folder: 'Guests' },
        { libraryId: 'b!lib2', folder: '/guests' },
      ],
    });
    expect(twice.error?.issues[0]?.message).toBe(SHAREPOINT_COPY.duplicateTarget);
    const escaping = connectSharepointSourceSchema.safeParse({
      ...site,
      name: 'Policies',
      targets: [{ libraryId: 'b!lib2', folder: '../HR' }],
    });
    expect(escaping.error?.issues[0]?.message).toBe(SHAREPOINT_COPY.folderPath);
    const injected = connectSharepointSourceSchema.safeParse({
      ...site,
      name: 'Policies',
      targets: [{ libraryId: 'b!lib2/../../sites', folder: null }],
    });
    expect(injected.success).toBe(false);
  });
});
