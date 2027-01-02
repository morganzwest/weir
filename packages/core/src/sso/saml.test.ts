// SAML configuration validation (T7.3, D-158): metadata parsing, certificate checks, the SP
// identity and attribute mapping, and the audience and expiry of a response. The rest of the protocol
// is covered against Keycloak in sso.int.test.ts.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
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
  type SamlRequestCache,
  SamlResponseError,
  serviceProvider,
  spMetadataXml,
  validateResponse,
} from './saml';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const VALID = fixture('idp-signing.pem');
const EXPIRED = fixture('idp-expired.pem');
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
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

  it('accepts a byte order mark, blank lines around the document, comments and CDATA', () => {
    const expected = parseIdpMetadata(metadata([VALID]));
    const variants = [
      `\uFEFF${metadata([VALID])}`,
      `\n  ${metadata([VALID])}\n`,
      metadata([VALID]).replaceAll('\n', '\r\n'),
      `${metadata([VALID], '<!-- before -->')}<!-- after --><?after x?>`,
      metadata([VALID]).replace(body(VALID), `<![CDATA[${body(VALID)}]]>`),
    ];
    for (const xml of variants) expect(parseIdpMetadata(xml)).toEqual(expected);
  });

  // Each one is otherwise complete metadata, so only the fault can be the reason to refuse it.
  const good = metadata([VALID]);
  const inside = (xml: string) =>
    good.replace('<md:IDPSSODescriptor', `${xml}<md:IDPSSODescriptor`);
  it.each([
    ['nothing', ''],
    ['only blank space', ' \n '],
    ['no root element', '<?xml version="1.0"?><!-- empty -->'],
    ['a DOCTYPE', metadata([VALID], '<!DOCTYPE md>')],
    ['a DOCTYPE in lower case', metadata([VALID], '<!doctype md>')],
    ['an external entity', metadata([VALID], '<!DOCTYPE x [<!ENTITY a SYSTEM "file:///a">]>')],
    ['a DOCTYPE inside the root element', inside('<!DOCTYPE md>')],
    ['an undeclared entity', inside('<md:Extensions>&a;</md:Extensions>')],
    ['an HTML entity', inside('<md:Extensions>&nbsp;</md:Extensions>')],
    ['an undeclared entity in an attribute', good.replace('/tenant/', '/&a;/')],
    ['a second root element', `${good}<a/>`],
    ['a second metadata document', `${good}${good.replace('<?xml version="1.0"?>', '')}`],
    ['another root element first', metadata([VALID], '<a/>')],
    ['text after the root element', `${good}text`],
    ['CDATA after the root element', `${good}<![CDATA[text]]>`],
    ['CDATA and a comment after the root element', `${good}\n<![CDATA[ ]]><!-- end -->`],
    ['CDATA before the root element', metadata([VALID], '<![CDATA[text]]>')],
    ['a missing end tag', good.replace('</md:EntityDescriptor>', '')],
    ['a wrong end tag', good.replace('</ds:KeyInfo>', '</ds:KeyInf>')],
    ['text in an end tag', good.replace('</ds:KeyInfo>', '</ds:KeyInfo x>')],
    ['an unclosed comment', `${good}<!-- end`],
    ['a repeated attribute', good.replace('use="signing"', 'use="signing" use="encryption"')],
    ['an attribute without quotes (a parser warning)', good.replace('"signing"', 'signing')],
    ['an attribute without a value (a parser warning)', good.replace('use="signing"', 'use')],
    ['an undeclared namespace prefix', inside('<other:Extensions/>')],
  ])('refuses %s', (_, xml) => {
    expect(() => parseIdpMetadata(xml)).toThrow(
      new SamlConfigError('metadataXml', SSO_COPY.metadataXmlInvalid),
    );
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

describe('validateResponse', () => {
  const MINUTE = 60_000;
  const IDP = 'https://idp.example/';
  const REQUEST_ID = '_request';
  const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  const sp = serviceProvider('https://app.example.com', 'org_01');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

  /**
   * `start` and `end` with a signature of the element they make up between them. The XML has to be
   * in its canonical form (no self-closing tags, attributes in order), so that it can be hashed and
   * signed as it stands.
   */
  function signed(id: string, start: string, end: string): string {
    const digest = createHash('sha256')
      .update(start + end)
      .digest('base64');
    const signedInfo =
      `<ds:SignedInfo xmlns:ds="${DS_NS}"><ds:CanonicalizationMethod Algorithm="${EXC_C14N}"></ds:CanonicalizationMethod>` +
      '<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>' +
      `<ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="${DS_NS}enveloped-signature"></ds:Transform>` +
      `<ds:Transform Algorithm="${EXC_C14N}"></ds:Transform></ds:Transforms>` +
      '<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>' +
      `<ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const signature = sign('sha256', Buffer.from(signedInfo), privateKey).toString('base64');
    // Inside ds:Signature the namespace is already declared, so the canonical ds:SignedInfo (which
    // declares it again) is the same.
    return `${start}<ds:Signature xmlns:ds="${DS_NS}">${signedInfo}<ds:SignatureValue>${signature}</ds:SignatureValue></ds:Signature>${end}`;
  }

  /** A response. `change` edits the whole document after signing. */
  function response({
    audience = sp.entityId,
    expiresInMs = 5 * MINUTE,
    signedParts = ['assertion'] as ('assertion' | 'response')[],
    attributes = '',
    change = (xml: string) => xml,
  } = {}) {
    const issued = at(-4 * MINUTE);
    const expires = at(expiresInMs);
    const start = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_assertion" IssueInstant="${issued}" Version="2.0"><saml:Issuer>${IDP}</saml:Issuer>`;
    const end =
      '<saml:Subject><saml:NameID>ada@acme.test</saml:NameID>' +
      '<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">' +
      `<saml:SubjectConfirmationData InResponseTo="${REQUEST_ID}" NotOnOrAfter="${expires}" Recipient="${sp.acsUrl}"></saml:SubjectConfirmationData>` +
      '</saml:SubjectConfirmation></saml:Subject>' +
      `<saml:Conditions NotBefore="${issued}" NotOnOrAfter="${expires}"><saml:AudienceRestriction>` +
      `<saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>${attributes}</saml:Assertion>`;
    const assertion = signedParts.includes('assertion')
      ? signed('_assertion', start, end)
      : start + end;
    const open = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_response" InResponseTo="${REQUEST_ID}" IssueInstant="${issued}" Version="2.0">`;
    const rest =
      '<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>' +
      `${assertion}</samlp:Response>`;
    const xml = signedParts.includes('response') ? signed('_response', open, rest) : open + rest;
    return { SAMLResponse: Buffer.from(change(xml)).toString('base64') };
  }

  /** A cache in which our request is still waiting for its response. */
  function requestCache(): SamlRequestCache {
    const values = new Map([[REQUEST_ID, at(-4 * MINUTE)]]);
    const take = (key: string) => {
      const value = values.get(key) ?? null;
      values.delete(key);
      return value;
    };
    return {
      saveAsync: async (key, value) => {
        values.set(key, value);
        return { value, createdAt: Date.now() };
      },
      getAsync: async (key) => values.get(key) ?? null,
      removeAsync: async (key) => (key === null ? null : take(key)),
      consumeAsync: async (key) => take(key),
      saveIfAbsentAsync: async (key, value) => {
        if (values.has(key)) return false;
        values.set(key, value);
        return true;
      },
    };
  }

  const validateAnswer = (SAMLResponse: string) =>
    validateResponse(
      {
        orgId: 'org_01',
        idpEntityId: IDP,
        idpSsoUrl: 'https://idp.example/saml2',
        idpCertificates: [publicKey.export({ type: 'spki', format: 'pem' }).toString()],
      },
      sp,
      requestCache(),
      { SAMLResponse },
    );
  const validate = (fields?: Parameters<typeof response>[0]) =>
    validateAnswer(response(fields).SAMLResponse);

  it('accepts a signed response for this organisation that is still valid', async () => {
    await expect(validate()).resolves.toMatchObject({ nameID: 'ada@acme.test' });
  });

  it('accepts a response that is signed as well as its assertion', async () => {
    await expect(validate({ signedParts: ['assertion', 'response'] })).resolves.toMatchObject({
      nameID: 'ada@acme.test',
    });
  });

  it('refuses a signed response whose assertion is not signed', async () => {
    await expect(validate({ signedParts: ['response'] })).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  const groups = Array.from({ length: 500 }, (_, n) => `CN=Group ${n},OU=Groups,DC=acme,DC=test`);
  it.each([
    [
      'the values of one attribute',
      `<saml:Attribute Name="groups">${groups
        .map(
          (name) =>
            `<saml:AttributeValue xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${name}</saml:AttributeValue>`,
        )
        .join('')}</saml:Attribute>`,
      { groups },
    ],
    [
      'an attribute each',
      groups
        .map(
          (name) =>
            `<saml:Attribute Name="${name}"><saml:AttributeValue>yes</saml:AttributeValue></saml:Attribute>`,
        )
        .join(''),
      { [groups[499] as string]: 'yes' },
    ],
  ])('accepts 500 groups as %s', async (_, attributes, expected) => {
    await expect(
      validate({
        signedParts: ['assertion', 'response'],
        attributes: `<saml:AttributeStatement>${attributes}</saml:AttributeStatement>`,
      }),
    ).resolves.toMatchObject(expected);
  });

  it('accepts an XML declaration and line breaks in the base64', async () => {
    const plain = response({ change: (xml) => `<?xml version="1.0" encoding="UTF-8"?>\n${xml}` });
    const wrapped = plain.SAMLResponse.replace(/.{76}/g, '$&\r\n');
    await expect(validateAnswer(wrapped)).resolves.toMatchObject({ nameID: 'ada@acme.test' });
  });

  it('refuses an encrypted assertion, which needs a key that we do not have', async () => {
    const change = (xml: string) =>
      xml
        .replace('<saml:Assertion ', '<saml:EncryptedAssertion ')
        .replace('</saml:Assertion>', '</saml:EncryptedAssertion>');
    await expect(validate({ change })).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('refuses a response for another audience', async () => {
    const audience = serviceProvider('https://app.example.com', 'org_02').entityId;
    await expect(validate({ audience })).rejects.toMatchObject({ reason: 'invalid_response' });
  });

  it('refuses an expired response, allowing two minutes for clock differences', async () => {
    await expect(validate({ expiresInMs: -MINUTE })).resolves.toMatchObject({
      nameID: 'ada@acme.test',
    });
    await expect(validate({ expiresInMs: -3 * MINUTE })).rejects.toMatchObject({
      reason: 'invalid_response',
    });
  });

  // The signed assertion stays intact, so only the XML around it can be the reason to refuse.
  it.each([
    ['nothing', () => ''],
    ['text that is not XML', () => 'not xml <'],
    ['an undeclared entity', (xml: string) => xml.replace('<samlp:Status>', '&a;<samlp:Status>')],
    ['a second root element', (xml: string) => `${xml}<a/>`],
    ['a second response', (xml: string) => `${xml}${xml}`],
    ['CDATA after the root element', (xml: string) => `${xml}<![CDATA[text]]>`],
    ['text in an end tag', (xml: string) => xml.replace('</samlp:Status>', '</samlp:Status x>')],
    ['a wrong end tag', (xml: string) => xml.replace('</samlp:Status>', '</samlp:Statu>')],
    ['an attribute without quotes', (xml: string) => xml.replace('ID="_response"', 'ID=_response')],
    ['a comment', (xml: string) => xml.replace('<samlp:Status>', '<!-- a --><samlp:Status>')],
    ['a comment in the signed part', (xml: string) => xml.replace('ada@', 'ada<!-- a -->@')],
  ])('refuses a response with %s', async (_, change) => {
    await expect(validate({ change })).rejects.toMatchObject({ reason: 'invalid_response' });
  });
});
