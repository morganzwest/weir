// SAML single sign-on settings and sign-in (FR-12, D-03, D-38, D-158). Shared by the Settings card,
// the sign-in dialog and @weir/core. Certificate and metadata parsing need node:crypto and an
// XML parser, so they live in @weir/core; these schemas check shape and limits only.

import { z } from 'zod';

export const SSO_COPY = {
  // Settings > General, "Single sign-on" card.
  cardTitle: 'Single sign-on',
  cardDescription: 'Let members sign in with your SAML identity provider.',
  saved: 'Single sign-on saved',
  domainAdded: 'Domain added',
  domainVerified: 'Domain verified',
  domainRemoved: 'Domain removed',
  domainNotVerified:
    'We could not find the TXT record yet. DNS changes can take up to an hour to appear.',
  domainInvalid: 'Enter a domain such as example.com.',
  domainTaken: 'Another organisation has already verified this domain.',
  domainExists: 'This domain is already listed.',
  domainLimit: 'You can add up to 20 domains.',
  metadataUrlInvalid: 'Enter an https:// metadata URL.',
  metadataUrlFailed: 'We could not fetch metadata from this URL. Check it and try again.',
  metadataXmlInvalid: 'This is not valid SAML metadata. Paste the federation metadata XML.',
  metadataNoIdp: 'The metadata has no identity provider with a redirect sign-in URL.',
  entityIdRequired: 'Enter the identity provider entity ID.',
  ssoUrlInvalid: 'Enter the https:// sign-in URL of the identity provider.',
  certificateInvalid: 'Paste a PEM or base64 X.509 certificate.',
  certificateExpired: 'This certificate has expired. Download a current one from your provider.',
  certificateRequired: 'Add the identity provider signing certificate.',
  emailAttributeRequired: 'Enter the attribute that holds the email address.',
  configureFirst: 'Save the identity provider settings first.',
  enableNeedsDomain: 'Verify at least one domain before enabling single sign-on.',
  enforceNeedsEnabled: 'Enable single sign-on before enforcing it.',
  breakGlassRequired: 'Choose the owner who can still sign in without single sign-on.',
  breakGlassNotOwner: 'The break-glass account must be an active owner.',
  breakGlassNeedsTwoFactor:
    'This owner must first set up an authenticator app or a passkey in Profile and security.',
  enforceConfirmRequired: 'Confirm that members of these domains must use single sign-on.',
  // Sign-in (auth#5): the "Continue with SSO" step of the sign-in panel (D-206).
  dialogTitle: 'Single sign-on',
  dialogDescription: 'Enter your work email and we will send you to your identity provider.',
  notConfigured:
    'Single sign-on isn’t set up for this email domain. Sign in with your password, or ask your administrator.',
  required: 'Your organisation signs in with single sign-on. Choose Continue with SSO.',
  failed:
    'Single sign-on didn’t complete. Try again, or ask your administrator to check the configuration.',
  noAccess:
    'Your identity provider signed you in, but you don’t have access to this organisation. Ask your administrator to invite you.',
} as const;

/** D-38: the roles JIT provisioning may give; never Admin or Owner. */
export const SSO_JIT_ROLES = ['viewer', 'approver', 'builder'] as const;
export type SsoJitRole = (typeof SSO_JIT_ROLES)[number];

/** Most domains one organisation may list. */
export const SSO_DOMAIN_LIMIT = 20;
/** Most signing certificates kept at once (rotation). */
export const SSO_CERTIFICATE_LIMIT = 3;
/** Largest metadata document accepted, pasted or fetched. */
export const SSO_METADATA_MAX_BYTES = 1_000_000;

/** D-158: defaults are the Microsoft Entra ID claim URIs; Keycloak and Okta use plain names. */
export const DEFAULT_SSO_ATTRIBUTE_MAP = {
  email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
  firstName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
  lastName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname',
  displayName: 'http://schemas.microsoft.com/identity/claims/displayname',
} as const;

export const SSO_ATTRIBUTE_LABELS = {
  email: 'Email',
  firstName: 'First name',
  lastName: 'Last name',
  displayName: 'Display name',
} as const;

const DOMAIN_PATTERN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A bare email domain, lower case without a trailing dot (`Example.COM.` → `example.com`). */
export const ssoDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/\.$/, ''))
  .pipe(z.string().max(253, SSO_COPY.domainInvalid).regex(DOMAIN_PATTERN, SSO_COPY.domainInvalid));

/** Add, verify or remove one domain. */
export const ssoDomainInputSchema = z.object({ domain: ssoDomainSchema });

const attributeName = z.string().trim().max(200);

export const ssoAttributeMapSchema = z.object({
  email: attributeName.min(1, SSO_COPY.emailAttributeRequired),
  firstName: attributeName,
  lastName: attributeName,
  displayName: attributeName,
});
export type SsoAttributeMap = z.output<typeof ssoAttributeMapSchema>;

/**
 * An identity provider URL: https, or http on a loopback host (a local test IdP; harmless in
 * production, where nothing listens there for us).
 */
export function isIdpUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The identity provider form (D-158): metadata URL, pasted metadata XML, or manual entry. Only
 * the fields of the chosen source are read.
 */
export const ssoConnectionInputSchema = z
  .object({
    source: z.enum(['url', 'xml', 'manual']),
    metadataUrl: z.string().optional(),
    metadataXml: z.string().max(SSO_METADATA_MAX_BYTES, SSO_COPY.metadataXmlInvalid).optional(),
    idpEntityId: z.string().trim().max(1000).optional(),
    idpSsoUrl: z.string().optional(),
    certificate: z.string().max(20_000, SSO_COPY.certificateInvalid).optional(),
    attributeMap: ssoAttributeMapSchema,
    jitEnabled: z.boolean(),
    jitDefaultRole: z.enum(SSO_JIT_ROLES),
  })
  .superRefine((value, ctx) => {
    if (value.source === 'url' && !isIdpUrl(value.metadataUrl ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['metadataUrl'], message: SSO_COPY.metadataUrlInvalid });
    }
    if (value.source === 'xml' && !value.metadataXml?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['metadataXml'], message: SSO_COPY.metadataXmlInvalid });
    }
    if (value.source === 'manual') {
      if (!value.idpEntityId) {
        ctx.addIssue({ code: 'custom', path: ['idpEntityId'], message: SSO_COPY.entityIdRequired });
      }
      if (!isIdpUrl(value.idpSsoUrl ?? '')) {
        ctx.addIssue({ code: 'custom', path: ['idpSsoUrl'], message: SSO_COPY.ssoUrlInvalid });
      }
      // The certificate may be left empty to keep the stored one (checked by core).
    }
  });
export type SsoConnectionInput = z.input<typeof ssoConnectionInputSchema>;

/** "Enable single sign-on" and "Enforce SSO" (D-158). */
export const ssoAccessInputSchema = z.object({
  enabled: z.boolean(),
  enforced: z.boolean(),
  breakGlassUserId: z.string().max(64).nullable(),
  /** Needed when enforcement goes from off to on. */
  confirmEnforce: z.boolean().optional(),
});
export type SsoAccessInput = z.input<typeof ssoAccessInputSchema>;

export const ssoStartSchema = z.object({
  email: z
    .string()
    .trim()
    .max(254, 'Enter a valid work email address.')
    .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Enter a valid work email address.')
    .transform((value) => value.toLowerCase()),
});

/** The TXT record value that proves a domain (D-03). */
export const ssoVerificationRecord = (token: string): string => `weir-verification=${token}`;
