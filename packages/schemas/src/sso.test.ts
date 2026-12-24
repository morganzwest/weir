import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SSO_ATTRIBUTE_MAP,
  isIdpUrl,
  SSO_COPY,
  ssoAccessInputSchema,
  ssoConnectionInputSchema,
  ssoDomainSchema,
  ssoStartSchema,
  ssoVerificationRecord,
} from './sso';

const base = {
  attributeMap: { ...DEFAULT_SSO_ATTRIBUTE_MAP },
  jitEnabled: true,
  jitDefaultRole: 'viewer' as const,
};

const messages = (input: unknown) => {
  const result = ssoConnectionInputSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('ssoConnectionInputSchema', () => {
  it('accepts each source with its own fields', () => {
    expect(messages({ ...base, source: 'url', metadataUrl: 'https://idp.example/md' })).toEqual([]);
    expect(messages({ ...base, source: 'xml', metadataXml: '<x/>' })).toEqual([]);
    expect(
      messages({
        ...base,
        source: 'manual',
        idpEntityId: 'https://idp.example',
        idpSsoUrl: 'https://idp.example/sso',
        certificate: 'MIIB',
      }),
    ).toEqual([]);
  });

  it('names the missing or unsafe field for each source', () => {
    expect(messages({ ...base, source: 'url', metadataUrl: 'http://idp.example/md' })).toEqual([
      `metadataUrl: ${SSO_COPY.metadataUrlInvalid}`,
    ]);
    expect(messages({ ...base, source: 'xml', metadataXml: '  ' })).toEqual([
      `metadataXml: ${SSO_COPY.metadataXmlInvalid}`,
    ]);
    expect(messages({ ...base, source: 'manual', idpSsoUrl: 'ftp://x' })).toEqual([
      `idpEntityId: ${SSO_COPY.entityIdRequired}`,
      `idpSsoUrl: ${SSO_COPY.ssoUrlInvalid}`,
    ]);
  });

  it('needs an email attribute and refuses admin or owner as the JIT role (D-38)', () => {
    expect(
      messages({
        ...base,
        source: 'xml',
        metadataXml: '<x/>',
        attributeMap: { ...base.attributeMap, email: ' ' },
      }),
    ).toEqual([`attributeMap.email: ${SSO_COPY.emailAttributeRequired}`]);
    for (const role of ['admin', 'owner']) {
      expect(
        messages({ ...base, source: 'xml', metadataXml: '<x/>', jitDefaultRole: role }),
      ).toHaveLength(1);
    }
  });
});

describe('domains and URLs', () => {
  it('normalises domains and refuses anything else', () => {
    expect(ssoDomainSchema.parse(' Example.COM. ')).toBe('example.com');
    expect(ssoDomainSchema.parse('mail.nqg.example')).toBe('mail.nqg.example');
    for (const bad of ['example', 'exa mple.com', '-x.com', 'x.c', 'https://x.com', '@x.com']) {
      expect(ssoDomainSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('allows https IdP URLs, and http only on loopback (local test IdP)', () => {
    expect(isIdpUrl('https://login.microsoftonline.com/x/saml2')).toBe(true);
    expect(isIdpUrl('http://localhost:8080/realms/acme/protocol/saml')).toBe(true);
    expect(isIdpUrl('http://idp.example/sso')).toBe(false);
    expect(isIdpUrl('javascript:alert(1)')).toBe(false);
  });

  it('builds the TXT record and lower-cases the sign-in email', () => {
    expect(ssoVerificationRecord('abc')).toBe('weir-verification=abc');
    expect(ssoStartSchema.parse({ email: ' Ada@Acme.Test ' })).toEqual({ email: 'ada@acme.test' });
    expect(ssoStartSchema.safeParse({ email: 'acme.test' }).success).toBe(false);
  });

  it('parses the access form', () => {
    expect(
      ssoAccessInputSchema.parse({ enabled: true, enforced: false, breakGlassUserId: null }),
    ).toEqual({ enabled: true, enforced: false, breakGlassUserId: null });
  });
});
