// SAML configuration validation (T7.3, D-158): metadata parsing, certificate checks, the SP
// identity and attribute mapping. The protocol itself is covered against Keycloak in
// sso.int.test.ts.

import { readFileSync } from 'node:fs';
import type { Profile } from '@node-saml/node-saml';
import { DEFAULT_SSO_ATTRIBUTE_MAP, SSO_COPY } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  certificateFingerprint,
  identityFromProfile,
  normaliseCertificate,
  parseIdpMetadata,
  SamlConfigError,
  SamlResponseError,
  serviceProvider,
  spMetadataXml,
} from './saml';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const VALID = fixture('idp-signing.pem');
const EXPIRED = fixture('idp-expired.pem');
const body = (pem: string) => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');

function metadata(certs: string[], extra = ''): string {
  const keys = certs
    .map(
      (pem) => `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data>
        <ds:X509Certificate>${body(pem)}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
    )
    .join('');
  return `<?xml version="1.0"?>${extra}
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://sts.windows.net/tenant/">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    ${keys}
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://login.example/post"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://login.example/saml2"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;
}

describe('parseIdpMetadata', () => {
  it('reads the entity ID, the redirect sign-in URL and current signing certificates', () => {
    const idp = parseIdpMetadata(metadata([VALID, EXPIRED]));
    expect(idp.entityId).toBe('https://sts.windows.net/tenant/');
    expect(idp.ssoUrl).toBe('https://login.example/saml2');
    // The expired certificate is skipped (rotation), the current one kept as PEM.
    expect(idp.certificates).toEqual([normaliseCertificate(VALID)]);
  });

  it('refuses documents that are not metadata, have no IdP, or only expired certificates', () => {
    expect(() => parseIdpMetadata('not xml <')).toThrow(SSO_COPY.metadataXmlInvalid);
    expect(() => parseIdpMetadata(metadata([VALID], '<!DOCTYPE x [<!ENTITY a "b">]>'))).toThrow(
      SSO_COPY.metadataXmlInvalid,
    );
    expect(() =>
      parseIdpMetadata(
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="x"/>',
      ),
    ).toThrow(SSO_COPY.metadataNoIdp);
    expect(() => parseIdpMetadata(metadata([EXPIRED]))).toThrow(SSO_COPY.certificateRequired);
  });
});

describe('normaliseCertificate', () => {
  it('accepts PEM or bare base64 and gives the same PEM', () => {
    expect(normaliseCertificate(body(VALID))).toBe(normaliseCertificate(VALID));
    expect(normaliseCertificate(VALID)).toMatch(/^-----BEGIN CERTIFICATE-----\n/);
  });

  it('refuses garbage and expired certificates with fixed copy', () => {
    expect(() => normaliseCertificate('hello world')).toThrow(SamlConfigError);
    expect(() => normaliseCertificate('QUJD')).toThrow(SSO_COPY.certificateInvalid);
    expect(() => normaliseCertificate(EXPIRED)).toThrow(SSO_COPY.certificateExpired);
  });

  it('fingerprints with SHA-256', () => {
    expect(certificateFingerprint(normaliseCertificate(VALID))).toMatch(
      /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/,
    );
  });
});

describe('service provider', () => {
  it('is per organisation, under the console origin', () => {
    const sp = serviceProvider('https://app.example.com/', 'org_01');
    expect(sp).toEqual({
      entityId: 'https://app.example.com/sso/saml/org_01',
      acsUrl: 'https://app.example.com/sso/saml/org_01/acs',
      metadataUrl: 'https://app.example.com/sso/saml/org_01/metadata',
    });
    const xml = spMetadataXml(sp);
    expect(xml).toContain('entityID="https://app.example.com/sso/saml/org_01"');
    expect(xml).toContain('Location="https://app.example.com/sso/saml/org_01/acs"');
    expect(xml).toContain('WantAssertionsSigned="true"');
  });
});

describe('identityFromProfile', () => {
  const profile = (fields: Record<string, unknown>): Profile =>
    ({ issuer: 'x', nameID: 'abc', nameIDFormat: 'x', ...fields }) as Profile;

  it('uses the mapped attributes', () => {
    expect(
      identityFromProfile(
        profile({
          [DEFAULT_SSO_ATTRIBUTE_MAP.email]: 'Ada@Acme.Test',
          [DEFAULT_SSO_ATTRIBUTE_MAP.firstName]: 'Ada',
          [DEFAULT_SSO_ATTRIBUTE_MAP.lastName]: 'Lovelace',
        }),
        { ...DEFAULT_SSO_ATTRIBUTE_MAP },
      ),
    ).toEqual({ email: 'ada@acme.test', name: 'Ada Lovelace' });
  });

  it('prefers the display name, falls back to an email NameID, and refuses no email', () => {
    const map = { email: 'mail', firstName: '', lastName: '', displayName: 'name' };
    expect(identityFromProfile(profile({ nameID: 'bo@x.test', name: ['Bo'] }), map)).toEqual({
      email: 'bo@x.test',
      name: 'Bo',
    });
    expect(identityFromProfile(profile({ nameID: 'cy@x.test' }), map).name).toBe('cy');
    expect(() => identityFromProfile(profile({}), map)).toThrow(SamlResponseError);
  });
});
