// SAML 2.0 protocol for SSO sign-in (FR-12, ADR 0003, D-158): IdP metadata parsing, certificate
// checks, the service provider identity, AuthnRequest URLs and response validation, on
// @node-saml/node-saml. Pure apart from the request-ID cache, which the caller supplies (Better
// Auth's verifications table in the console, so every web process shares it).

import { createHash, X509Certificate } from 'node:crypto';
import {
  type CacheProvider,
  generateServiceProviderMetadata,
  type Profile,
  SAML,
  ValidateInResponseTo,
} from '@node-saml/node-saml';
import { SSO_CERTIFICATE_LIMIT, SSO_COPY, type SsoAttributeMap } from '@weir/schemas';
import { DOMParser, type Document, type Element, onWarningStopParsing } from '@xmldom/xmldom';
import { readSamlAnswer } from './saml-answer';

const MD_NS = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const EMAIL_NAME_ID = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';

/** Clock skew accepted between us and the IdP. */
const SAML_CLOCK_SKEW_MS = 120_000;
/** How long an AuthnRequest may wait for its response. */
export const SAML_REQUEST_TTL_MS = 10 * 60 * 1000;
/** Oldest assertion accepted (its IssueInstant). */
const SAML_MAX_ASSERTION_AGE_MS = 5 * 60 * 1000;

/** Request-ID store; node-saml's CacheProvider with the atomic operations required. */
export type SamlRequestCache = Required<
  Pick<
    CacheProvider,
    'saveAsync' | 'getAsync' | 'removeAsync' | 'consumeAsync' | 'saveIfAbsentAsync'
  >
>;

/** A metadata, certificate or response problem whose message is fixed copy. */
export class SamlConfigError extends Error {
  constructor(
    readonly field: 'metadataUrl' | 'metadataXml' | 'certificate' | 'idpSsoUrl',
    message: string,
  ) {
    super(message);
    this.name = 'SamlConfigError';
  }
}

export interface IdpDescriptor {
  entityId: string;
  ssoUrl: string;
  certificates: string[];
}

/** Our service provider identity for one organisation (ADR 0003: per connection). */
export interface ServiceProvider {
  entityId: string;
  acsUrl: string;
  metadataUrl: string;
}

export function serviceProvider(baseUrl: string, orgId: string): ServiceProvider {
  const root = `${baseUrl.replace(/\/+$/, '')}/sso/saml/${orgId}`;
  return { entityId: root, acsUrl: `${root}/acs`, metadataUrl: `${root}/metadata` };
}

function wrapPem(base64: string): string {
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

/**
 * A pasted PEM or bare base64 certificate as normalised PEM, refusing anything that is not an
 * X.509 certificate or has expired.
 */
export function normaliseCertificate(text: string, now: Date = new Date()): string {
  const body = text.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    throw new SamlConfigError('certificate', SSO_COPY.certificateInvalid);
  }
  const pem = wrapPem(body);
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new SamlConfigError('certificate', SSO_COPY.certificateInvalid);
  }
  if (Date.parse(cert.validTo) < now.getTime()) {
    throw new SamlConfigError('certificate', SSO_COPY.certificateExpired);
  }
  return pem;
}

/** SHA-256 fingerprint (colon-separated hex), for the ledger and the settings card. */
export function certificateFingerprint(pem: string): string {
  const body = pem.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  const hex = createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex').toUpperCase();
  return hex.match(/.{2}/g)?.join(':') ?? hex;
}

/** Expiry of a PEM certificate as ISO 8601. */
export function certificateExpiry(pem: string): string {
  return new Date(new X509Certificate(pem).validTo).toISOString();
}

function elements(parent: Document | Element, ns: string, name: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS(ns, name));
}

/**
 * The document in `xml`, or null unless it is well formed and has no DTD. Nodes must stay in this
 * file: node-saml and xml-crypto bring their own, older xmldom.
 */
function parseXml(xml: string): Document | null {
  // Refuse DTDs outright (no entity expansion of any kind).
  if (/<!DOCTYPE/i.test(xml)) return null;
  let doc: Document;
  try {
    // Every report stops the parser, warnings too: xmldom uses them for errors it can repair, such
    // as a missing quote. trim() drops a byte order mark or blank lines before the XML declaration.
    doc = new DOMParser({ onError: onWarningStopParsing }).parseFromString(xml.trim(), 'text/xml');
  } catch {
    return null;
  }
  // The one thing outside the root element that xmldom 0.9 accepts without a report.
  const strayCdata = Array.from(doc.childNodes).some(
    (node) => node.nodeType === node.CDATA_SECTION_NODE,
  );
  return doc.documentElement && !strayCdata ? doc : null;
}

/**
 * The IdP entity ID, HTTP-Redirect sign-in URL and signing certificates from SAML metadata (an
 * EntityDescriptor, or the first one with an IDPSSODescriptor inside an EntitiesDescriptor).
 */
export function parseIdpMetadata(xml: string, now: Date = new Date()): IdpDescriptor {
  const doc = parseXml(xml);
  if (!doc) throw new SamlConfigError('metadataXml', SSO_COPY.metadataXmlInvalid);
  const entity = elements(doc, MD_NS, 'EntityDescriptor').find(
    (node) => elements(node, MD_NS, 'IDPSSODescriptor').length > 0,
  );
  if (!entity) throw new SamlConfigError('metadataXml', SSO_COPY.metadataNoIdp);
  const idp = elements(entity, MD_NS, 'IDPSSODescriptor')[0] as Element;
  const entityId = entity.getAttribute('entityID')?.trim() ?? '';
  const sso = elements(idp, MD_NS, 'SingleSignOnService').find(
    (node) => node.getAttribute('Binding') === REDIRECT_BINDING,
  );
  const ssoUrl = sso?.getAttribute('Location')?.trim() ?? '';
  if (!entityId || !ssoUrl) throw new SamlConfigError('metadataXml', SSO_COPY.metadataNoIdp);

  const certificates: string[] = [];
  for (const key of elements(idp, MD_NS, 'KeyDescriptor')) {
    const use = key.getAttribute('use');
    if (use && use !== 'signing') continue;
    for (const node of elements(key, DS_NS, 'X509Certificate')) {
      const text = node.textContent ?? '';
      try {
        const pem = normaliseCertificate(text, now);
        if (!certificates.includes(pem)) certificates.push(pem);
      } catch (error) {
        // An expired certificate next to a current one is normal during rotation.
        if (!(error instanceof SamlConfigError)) throw error;
      }
    }
  }
  if (certificates.length === 0) {
    throw new SamlConfigError('certificate', SSO_COPY.certificateRequired);
  }
  return { entityId, ssoUrl, certificates: certificates.slice(0, SSO_CERTIFICATE_LIMIT) };
}

/** What a connection needs to talk SAML. */
export interface SamlConnection {
  orgId: string;
  idpEntityId: string;
  idpSsoUrl: string;
  idpCertificates: string[];
}

function samlFor(connection: SamlConnection, sp: ServiceProvider, cache: SamlRequestCache): SAML {
  return new SAML({
    entryPoint: connection.idpSsoUrl,
    issuer: sp.entityId,
    callbackUrl: sp.acsUrl,
    audience: sp.entityId,
    idpIssuer: connection.idpEntityId,
    idpCert: connection.idpCertificates,
    identifierFormat: EMAIL_NAME_ID,
    // ADR 0003: the assertion must be signed; IdP-initiated responses are refused.
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    acceptedClockSkewMs: SAML_CLOCK_SKEW_MS,
    maxAssertionAgeMs: SAML_MAX_ASSERTION_AGE_MS,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: SAML_REQUEST_TTL_MS,
    rejectReplayedAssertions: true,
    cacheProvider: cache,
    disableRequestedAuthnContext: true,
  });
}

/** The IdP URL (HTTP-Redirect binding) that starts a sign-in; `relayState` comes back unchanged. */
export function authorizeUrl(
  connection: SamlConnection,
  sp: ServiceProvider,
  cache: SamlRequestCache,
  relayState: string,
): Promise<string> {
  return samlFor(connection, sp, cache).getAuthorizeUrlAsync(relayState, {});
}

/** Why a response was refused, for logs and metrics (never the assertion itself). */
export type SamlFailure = 'invalid_response' | 'idp_error' | 'missing_email';

export class SamlResponseError extends Error {
  constructor(readonly reason: SamlFailure) {
    super(`SAML response refused: ${reason}`);
    this.name = 'SamlResponseError';
  }
}

export interface SamlIdentity {
  email: string;
  name: string;
}

function attribute(profile: Profile, name: string): string {
  if (!name) return '';
  const value = profile[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first.trim() : '';
}

/** The email and display name an assertion carries, using the connection's attribute mapping. */
export function identityFromProfile(profile: Profile, map: SsoAttributeMap): SamlIdentity {
  const fromAttribute = attribute(profile, map.email);
  const fromNameId = profile.nameID?.includes('@') ? profile.nameID.trim() : '';
  const email = (fromAttribute || fromNameId).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    throw new SamlResponseError('missing_email');
  }
  const display = attribute(profile, map.displayName);
  const full = [attribute(profile, map.firstName), attribute(profile, map.lastName)]
    .filter(Boolean)
    .join(' ');
  const name = (display || full || (email.split('@')[0] as string)).slice(0, 120);
  return { email, name };
}

/**
 * Validates a posted SAMLResponse (signature, issuer, audience, time, InResponseTo). Only a
 * well-formed document with the shape of an answer reaches node-saml.
 */
export async function validateResponse(
  connection: SamlConnection,
  sp: ServiceProvider,
  cache: SamlRequestCache,
  body: { SAMLResponse: string },
): Promise<Profile> {
  const xml = readSamlAnswer(body.SAMLResponse);
  if (!xml || !parseXml(xml)) throw new SamlResponseError('invalid_response');
  let result: Awaited<ReturnType<SAML['validatePostResponseAsync']>>;
  try {
    result = await samlFor(connection, sp, cache).validatePostResponseAsync({
      SAMLResponse: body.SAMLResponse,
    });
  } catch (error) {
    const status = (error as { name?: string }).name === 'SamlStatusError';
    throw new SamlResponseError(status ? 'idp_error' : 'invalid_response');
  }
  if (result.loggedOut || !result.profile) throw new SamlResponseError('invalid_response');
  return result.profile;
}

/** Our SP metadata XML, for administrators to upload to their IdP. */
export function spMetadataXml(sp: ServiceProvider): string {
  return generateServiceProviderMetadata({
    issuer: sp.entityId,
    callbackUrl: sp.acsUrl,
    identifierFormat: EMAIL_NAME_ID,
    wantAssertionsSigned: true,
  });
}
